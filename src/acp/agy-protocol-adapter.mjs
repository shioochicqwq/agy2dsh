// Pure protocol adapter & state projection helpers for official Antigravity ACP v1.
// Keeps transport, tool lifecycle, diffs, native elicitation, config options, usage,
// and read-only background task inspection decoupled and directly replay-testable.
//
// Quota/503 soft-error line filtering is adapted from patlux/pi-antigravity-thin-client
// (MIT, commit 5b5df0287d5e592c3e766bc4ece4efdd98dedaeb, src/stream/event-mapper.ts).
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const clip = (value, length = 4000) => (typeof value === 'string' ? value.slice(0, length) : '');

export function isCompatibleAgyAgent(hello) {
	if (hello?.protocolVersion !== 1 || hello.agentInfo?.name !== 'Antigravity ACP Server') return false;
	const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(hello.agentInfo?.version ?? ''));
	if (!match) return false;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	const patch = Number(match[3]);
	if (major !== 1) return false;
	return minor > 5 || (minor === 5 && patch >= 20);
}

// AGY can report a failed generation as a last-line warning followed by a
// successful ACP end_turn. A chunk boundary alone does not start a new line.
export function trailingWarningIndex(text, previous) {
	const index = /(?<=^|\n)[^\S\n]*⚠[^\n]*\s*$/.exec(text)?.index;
	if (index === undefined || (index === 0 && previous && !previous.endsWith('\n'))) return text.length;
	return text.slice(0, index).trim() ? index : 0;
}

// Only canonical RPC status names in AGY's HTTP error format qualify. Ordinary
// warnings and intermediate "API error (attempt N)" lines remain model output.
const RPC_ERRORS = new Set([
	'CANCELLED', 'UNKNOWN', 'INVALID_ARGUMENT', 'DEADLINE_EXCEEDED', 'NOT_FOUND', 'ALREADY_EXISTS',
	'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED', 'FAILED_PRECONDITION', 'ABORTED', 'OUT_OF_RANGE',
	'UNIMPLEMENTED', 'INTERNAL', 'UNAVAILABLE', 'DATA_LOSS', 'UNAUTHENTICATED',
]);
const API_NOTICE = /^⚠\uFE0F?[ \t]*([A-Z_]+) \(code ([45]\d{2})\):[ \t]*\S[^\r\n]*$/;

export class AgyApiError extends Error {
	constructor(message, code, status) {
		super(message);
		this.code = code;
		this.status = status;
	}
}

export function finalApiError(text) {
	const line = text?.trim();
	const match = line && API_NOTICE.exec(line);
	if (!match || !RPC_ERRORS.has(match[1])) return undefined;
	const status = Number(match[2]);
	let code = `HTTP_${status}`;
	if (status === 429) code = /quota reached|insufficient quota|quota exhausted/i.test(line) ? 'QUOTA' : 'RATE_LIMIT';
	else if (status === 401) code = 'AUTH';
	else if (status === 408 || status === 504) code = 'TIMEOUT';
	else if (status >= 500) code = 'SERVER';
	else if (status === 400 && /context.{0,20}(window|length).{0,20}(exceed|overflow)/i.test(line)) code = 'CONTEXT_WINDOW_EXCEEDED';
	const prefix = status === 429 ? 'Antigravity CLI rate limited' : 'Antigravity CLI';
	return new AgyApiError(`${prefix}: ${line.replace(/^⚠\uFE0F?\s*/, '')}`, code, status);
}

// ── Quota / 503 soft-error banner filter (adapted from pi-antigravity-thin-client, MIT) ──
const QUOTA_ERROR_PATTERNS = [
	/^Attempt\s+\d+\s+failed\s+with\s+status\s+(?:429|500|502|503|504)\b/i,
	/^Retrying\s+with\s+backoff\b/i,
	/RESOURCE_EXHAUSTED/i,
	/MODEL_CAPACITY_EXHAUSTED/i,
	/No\s+capacity\s+available\s+for\s+model/i,
	/High\s+demand\s+for\s+this\s+model/i,
];

export function createQuotaErrorFilter() {
	let pendingLine = '';
	const notices = [];
	const isBanner = (line) => {
		const trimmed = line.trim();
		return trimmed.length > 0 && QUOTA_ERROR_PATTERNS.some((re) => re.test(trimmed));
	};
	return {
		push(chunk) {
			if (typeof chunk !== 'string' || chunk.length === 0) return '';
			pendingLine += chunk;
			const lastNl = pendingLine.lastIndexOf('\n');
			if (lastNl === -1) {
				// Hold short prefixes that could still turn into a banner line; flush ordinary text immediately.
				if (pendingLine.length < 48 && /^(?:Attempt|Retrying|Error|RESOURCE|MODEL_CAPACITY|No capacity|High demand)/i.test(pendingLine.trimStart())) {
					return '';
				}
				const out = pendingLine;
				pendingLine = '';
				return out;
			}
			const complete = pendingLine.slice(0, lastNl + 1);
			pendingLine = pendingLine.slice(lastNl + 1);
			const kept = [];
			for (const line of complete.split('\n')) {
				if (isBanner(line)) notices.push(clip(line.trim(), 300));
				else kept.push(line);
			}
			// split('\n') produces a trailing empty string because complete ends with '\n'.
			return kept.join('\n');
		},
		flush() {
			if (!pendingLine) return '';
			const tail = pendingLine;
			pendingLine = '';
			if (isBanner(tail)) {
				notices.push(clip(tail.trim(), 300));
				return '';
			}
			return tail;
		},
		notices: () => [...notices],
	};
}

// ── Config options, native modes & per-model effort derivation ──
const KNOWN_EFFORT_NAMES = {
	minimal: 'Minimal',
	low: 'Low',
	medium: 'Medium',
	high: 'High',
	xhigh: 'Extra High',
	max: 'Max',
};


const EFFORT_ORDER = new Map(['off', ...Object.keys(KNOWN_EFFORT_NAMES)].map((id, rank) => [id, rank]));

function orderEffortsForDisplay(efforts) {
	// Keep provider-specific levels in their original slots; only order known levels.
	const known = efforts.filter(({ id }) => EFFORT_ORDER.has(id))
		.sort((a, b) => EFFORT_ORDER.get(a.id) - EFFORT_ORDER.get(b.id));
	let i = 0;
	return efforts.map((entry) => EFFORT_ORDER.has(entry.id) ? known[i++] : entry);
}

/** The active AGY model acknowledgement; absent when an older reply omits
 * config options. Do not treat a different reported value as successful. */
export function currentAgyModel(configOptions) {
	const option = Array.isArray(configOptions)
		? configOptions.find((entry) => entry?.category === 'model' || entry?.id === 'model')
		: undefined;
	return typeof option?.currentValue === 'string' ? option.currentValue : undefined;
}

export function normalizeConfigOptions(rawOptions, rawModes) {
	const result = [];
	if (Array.isArray(rawOptions)) {
		for (const option of rawOptions) {
			if (option?.type !== 'select' || typeof option.id !== 'string') continue;
			if (!['model', 'thought_level', 'mode'].includes(option.category)) continue;
			if (!Array.isArray(option.options)) continue;
			result.push({
				id: option.id,
				category: option.category,
				name: clip(option.name, 200),
				...(typeof option.description === 'string' ? { description: clip(option.description, 500) } : {}),
				currentValue: option.currentValue,
				options: option.options
					.flatMap((entry) => (Array.isArray(entry?.options) ? entry.options : [entry]))
					.filter((entry) => typeof entry?.value === 'string')
					.map((entry) => ({
						value: entry.value,
						name: clip(entry.name, 200) || entry.value,
						...(typeof entry.description === 'string' ? { description: clip(entry.description, 400) } : {}),
					})),
			});
		}
	}
	if (!result.some((o) => o.category === 'mode') && Array.isArray(rawModes?.availableModes) && rawModes.availableModes.length) {
		result.push({
			id: 'mode',
			category: 'mode',
			name: 'Mode',
			currentValue: typeof rawModes.currentModeId === 'string' ? rawModes.currentModeId : rawModes.availableModes[0].id,
			options: rawModes.availableModes
				.filter((m) => typeof m?.id === 'string')
				.map((m) => ({
					value: m.id,
					name: clip(m.name, 200) || m.id,
					...(typeof m.description === 'string' ? { description: clip(m.description, 400) } : {}),
				})),
		});
	}
	return result;
}

export function deriveModelEfforts({ baseModelId, availableModels, currentModelId, effortOption }) {
	const effortChoices = Array.isArray(effortOption?.options) ? effortOption.options : [];
	const effortNameById = new Map(effortChoices.map((c) => [c.value, c.name]));
	if (Array.isArray(availableModels) && availableModels.length > 0) {
		const prefix = `${baseModelId}-`;
		const matched = [];
		const seen = new Set();
		for (const item of availableModels) {
			const id = item?.modelId ?? item?.id;
			if (typeof id !== 'string' || !id.startsWith(prefix)) continue;
			const suffix = id.slice(prefix.length);
			if (!suffix || seen.has(suffix)) continue;
			if (!effortNameById.has(suffix) && !Object.hasOwn(KNOWN_EFFORT_NAMES, suffix)) continue;
			seen.add(suffix);
			matched.push({ id: suffix, name: effortNameById.get(suffix) ?? KNOWN_EFFORT_NAMES[suffix] ?? suffix });
		}
		if (matched.length > 0) {
			return {
				efforts: orderEffortsForDisplay(matched),
				...(baseModelId === currentModelId && effortOption?.currentValue && seen.has(effortOption.currentValue)
					? { defaultEffort: effortOption.currentValue }
					: { defaultEffort: matched[0].id }),
			};
		}
		// Model exists as a standalone ID in availableModels without effort variants -> explicitly no efforts.
		if (availableModels.some((item) => (item?.modelId ?? item?.id) === baseModelId)) {
			return null;
		}
	}
	if (baseModelId === currentModelId && effortChoices.length > 0) {
		return {
			efforts: orderEffortsForDisplay(effortChoices.map((c) => ({ id: c.value, name: c.name }))),
			...(effortOption?.currentValue ? { defaultEffort: effortOption.currentValue } : {}),
		};
	}
	return null;
}

export function buildCapabilities({ prompt = {}, session = {}, hasNativeModes = false, hasCompactor = false } = {}) {
	return {
		textFileAttachments: prompt.embeddedContext === true ? 1 : 0,
		fileAttachments: prompt.embeddedContext === true ? 1 : 0,
		imageAttachments: prompt.image === true ? 1 : 0,
		steer: 1,
		queue: 0,
		fork: session.fork ? 1 : 0,
		nativeModes: hasNativeModes ? 1 : 0,
		elicitation: 1,
		usage: 1,
		workspaces: 1,
		...(hasCompactor ? { externalCompactor: 1 } : {}),
	};
}

export function buildSessionCatalogView({
	options = [],
	modelsResult,
	promptCapabilities = {},
	sessionCapabilities = {},
	permissionPresets = [],
	permissionPreset = 'workspace-write',
	hasCompactor = false,
}) {
	const model = options.find((o) => o.category === 'model');
	const effort = options.find((o) => o.category === 'thought_level');
	const mode = options.find((o) => o.category === 'mode');
	const currentEffort = effort?.options.some((o) => o.value === effort.currentValue) ? effort.currentValue : undefined;
	const currentMode = mode?.options.some((o) => o.value === mode.currentValue) ? mode.currentValue : undefined;
	const availableModels = Array.isArray(modelsResult?.availableModels) ? modelsResult.availableModels : undefined;
	const allEfforts = new Set();
	const models = (model?.options ?? []).map((o) => {
		const reasoning = deriveModelEfforts({
			baseModelId: o.value,
			availableModels,
			currentModelId: model.currentValue,
			effortOption: effort,
		});
		for (const e of reasoning?.efforts ?? []) allEfforts.add(e.id);
		return {
			provider: 'agy',
			id: o.value,
			name: o.name,
			...(o.description ? { description: o.description } : {}),
			imageSupported: promptCapabilities.image === true,
			reasoning,
		};
	});
	const agentPresets = (mode?.options ?? []).map((o) => ({
		id: o.value,
		name: o.name,
		description: o.description ?? '',
	}));
	const capabilities = {
		sessionModelCatalog: true,
		...buildCapabilities({
			prompt: promptCapabilities,
			session: sessionCapabilities,
			hasNativeModes: agentPresets.length > 0,
			hasCompactor,
		}),
	};
	const config = {
		provider: 'agy',
		model: model?.currentValue,
		reasoningEffort: currentEffort,
		permissionPreset,
		...(currentMode ? { agentPreset: currentMode, mode: currentMode } : {}),
	};
	return {
		config,
		catalog: {
			capabilities,
			permissionPresets,
			agentPresets,
			reasoningEfforts: [...allEfforts],
			defaults: { ...config },
			providers: [{ id: 'agy', name: 'Antigravity', dormant: false }],
			models,
		},
	};
}

// ── Tool Call Lifecycle & Diff Projection ──
const AGY_TOOL_MAP = {
	read_file: 'read',
	view_file: 'read',
	view_file_outline: 'read',
	view_code_item: 'read',
	edit_file: 'edit',
	replace_file_content: 'edit',
	multi_replace_file_content: 'edit',
	write_file: 'write',
	write_to_file: 'write',
	run_command: 'bash',
	execute: 'bash',
	grep_search: 'grep',
	find_by_name: 'glob',
	list_dir: 'glob',
	search_web: 'web_search',
	read_url_content: 'web_fetch',
	ask_question: 'ask_user_question',
	update_steps: 'todo_write',
	invoke_subagent: 'subagent',
	manage_task: 'job_list',
};

const KIND_TOOL_MAP = {
	read: 'read',
	edit: 'edit',
	execute: 'bash',
	search: 'grep',
	fetch: 'web_fetch',
};

// Known synchronous result producers. Task launchers, interaction tools and
// opaque third-party calls stay with their original prompt.
const nativeResultTools = new Set(['read_file', 'write_file', 'edit_file', 'search_web']);

export function supportsNativeResult(name) {
	return nativeResultTools.has(name);
}

function parseInputObject(raw) {
	if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
	if (typeof raw === 'string' && raw.trim().startsWith('{')) {
		try {
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
		} catch { /* ignore */ }
	}
	return undefined;
}

function firstLocationPath(locations) {
	if (!Array.isArray(locations)) return undefined;
	for (const loc of locations) {
		if (typeof loc?.path === 'string' && loc.path.trim()) return loc.path.trim();
	}
	return undefined;
}

export function extractDiffsFromContent(content) {
	if (!Array.isArray(content)) return [];
	const diffs = [];
	for (const item of content) {
		if (item?.type !== 'diff') continue;
		if (typeof item.path !== 'string' || typeof item.newText !== 'string') continue;
		diffs.push({
			path: item.path,
			oldText: typeof item.oldText === 'string' ? item.oldText : null,
			newText: item.newText,
		});
	}
	return diffs;
}

export function extractTextFromContent(content, rawOutput) {
	const parts = [];
	if (Array.isArray(content)) {
		for (const item of content) {
			if (item?.type === 'content' && item.content?.type === 'text' && typeof item.content.text === 'string') {
				parts.push(item.content.text);
			} else if (item?.type === 'text' && typeof item.text === 'string') {
				parts.push(item.text);
			}
		}
	}
	if (parts.length > 0) return parts.join('\n');
	if (typeof rawOutput === 'string') return rawOutput;
	if (rawOutput && typeof rawOutput === 'object') {
		for (const key of ['output', 'stdout', 'text', 'content', 'error', 'message']) {
			if (typeof rawOutput[key] === 'string' && rawOutput[key].length > 0) return rawOutput[key];
		}
		const keys = Object.keys(rawOutput);
		if (keys.length > 0) {
			try { return JSON.stringify(rawOutput, null, 2); } catch { /* ignore */ }
		}
	}
	return '';
}

function normalizeToolName(u) {
	const rawName = typeof u?.name === 'string' ? u.name.trim() : '';
	if (rawName && Object.hasOwn(AGY_TOOL_MAP, rawName)) return AGY_TOOL_MAP[rawName];
	if (rawName) return rawName;
	const kind = typeof u?.kind === 'string' ? u.kind.trim() : '';
	if (kind && Object.hasOwn(KIND_TOOL_MAP, kind)) return KIND_TOOL_MAP[kind];
	return clip(u?.title, 300) || clip(kind, 100) || 'AGY tool';
}

function normalizeToolArguments(canonicalName, u) {
	const raw = parseInputObject(u?.rawInput) ?? parseInputObject(u?.args);
	const locPath = firstLocationPath(u?.locations);
	const out = raw ? { ...raw } : {};
	const pick = (...keys) => {
		for (const k of keys) {
			if (typeof out[k] === 'string' && out[k].length > 0) return out[k];
		}
		return undefined;
	};
	if (canonicalName === 'read' || canonicalName === 'edit' || canonicalName === 'write') {
		const path = pick('file_path', 'path', 'Path', 'TargetFile', 'AbsolutePath') ?? locPath;
		if (path) out.file_path = path;
	}
	if (canonicalName === 'edit') {
		const oldStr = pick('old_string', 'Target', 'TargetContent', 'oldText');
		const newStr = pick('new_string', 'Replacement', 'ReplacementContent', 'newText');
		if (oldStr !== undefined) out.old_string = oldStr;
		if (newStr !== undefined) out.new_string = newStr;
	}
	if (canonicalName === 'write') {
		const content = pick('content', 'Content', 'CodeContent', 'text');
		if (content !== undefined) out.content = content;
	}
	if (canonicalName === 'bash') {
		const cmd = pick('command', 'CommandLine', 'cmd');
		if (cmd) out.command = cmd;
		const desc = pick('description', 'toolSummary') ?? (typeof u?.title === 'string' && u.title !== cmd ? u.title : undefined);
		if (desc) out.description = clip(desc, 300);
	}
	if (canonicalName === 'grep') {
		const pattern = pick('pattern', 'query', 'Query');
		if (pattern) out.pattern = pattern;
		const path = pick('path', 'SearchPath') ?? locPath;
		if (path) out.path = path;
	}
	if (canonicalName === 'glob') {
		const pattern = pick('pattern', 'Pattern');
		if (pattern) out.pattern = pattern;
		const path = pick('path', 'SearchDirectory', 'DirectoryPath') ?? locPath;
		if (path) out.path = path;
	}
	if (canonicalName === 'web_search') {
		const query = pick('query', 'Query');
		if (query) out.query = query;
	}
	if (canonicalName === 'web_fetch') {
		const url = pick('url', 'Url', 'URL');
		if (url) out.url = url;
	}
	if (canonicalName === 'todo_write' && Array.isArray(out.steps) && !Array.isArray(out.todos)) {
		out.todos = out.steps
			.filter((s) => s && typeof s === 'object')
			.map((s) => ({
				content: String(s.title ?? s.content ?? ''),
				status: s.status === 'done' ? 'completed' : (s.status ?? 'pending'),
			}));
	}
	if (Object.keys(out).length === 0) {
		if (locPath) out.path = locPath;
		else if (typeof u?.title === 'string' && u.title.trim() && u.title.trim() !== canonicalName) {
			out.summary = clip(u.title.trim(), 300);
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function matchKeyOf(kind, args, locations) {
	const path = args?.file_path ?? args?.path ?? firstLocationPath(locations);
	const cmd = args?.command;
	return { kind: kind || '', target: path || cmd || '' };
}

function unwrapResult(item) {
	return item?.type === 'content' ? item.content : item;
}

function resultBlocks(content) {
	const blocks = [];
	for (const item of Array.isArray(content) ? content : []) {
		const part = unwrapResult(item);
		if (!part) continue;
		if (part.type === 'text' && typeof part.text === 'string') {
			blocks.push({ type: 'text', text: part.text });
		} else if (part.type === 'image') {
			// Even malformed image blocks must reach batch admission. Serializing
			// them as text would expose their bytes and admit only part of a result.
			const mediaType = part.mimeType ?? part.mediaType;
			blocks.push({ type: 'image', ...(part.data !== undefined ? { data: part.data } : {}),
				...(mediaType !== undefined ? { mediaType } : {}) });
		} else {
			blocks.push({ type: 'text', text: JSON.stringify(part) });
		}
	}
	return blocks;
}

/** ACP tool result content is canonical data, not a display preview. */
export function nativeToolResultParts(content, rawOutput, structured = false) {
	let blocks = resultBlocks(content);
	// An MCP result can arrive in rawOutput alone, or alongside the same ACP
	// content. Preserve the original in meta.agy, never JSON-encode its images
	// into model text. Distinct occurrences within one source remain distinct.
	const rawParts = Array.isArray(rawOutput?.content) ? rawOutput.content : Array.isArray(rawOutput) ? rawOutput : [rawOutput];
	if (rawParts.some(item => unwrapResult(item)?.type === 'image')) {
		const original = blocks.slice();
		let missing = [];
		for (const part of resultBlocks(rawParts)) {
			const match = original.findIndex(block => block.type === part.type && (part.type === 'image'
				? block.mediaType === part.mediaType && block.data === part.data : block.text === part.text));
			if (match === -1) { missing.push(part); continue; }
			const [anchor] = original.splice(match, 1);
			// A text-only ACP mirror can omit images between two text blocks.
			if (missing.length) {
				const index = blocks.indexOf(anchor);
				blocks = blocks.slice(0, index).concat(missing, blocks.slice(index));
				missing = [];
			}
		}
		blocks = blocks.concat(missing);
		const rest = rawOutput.content === rawParts ? { ...rawOutput } : {};
		delete rest.content;
		rawOutput = Object.keys(rest).length ? rest : undefined;
	}
	if (structured && rawOutput != null) {
		// Preserve all structured fields, including ones absent from the display label.
		const text = typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput);
		if (text && !blocks.some(part => part.type === 'text' && part.text === text)) blocks.push({ type: 'text', text });
	} else if (blocks.length === 0) {
		const text = extractTextFromContent(undefined, rawOutput);
		if (text) blocks.push({ type: 'text', text });
	}
	return blocks;
}

export function createToolTracker() {
	const calls = new Map(); // callId -> record
	let stableIds = true;
	const permissionHints = []; // OMP #17950 fallback when permission toolCallId != execution toolCallId
	const findMatchingHint = (kind, args, locations) => {
		const key = matchKeyOf(kind, args, locations);
		if (!key.target) return undefined;
		const idx = permissionHints.findIndex((h) => h.target === key.target && (!h.kind || !key.kind || h.kind === key.kind));
		if (idx === -1) return undefined;
		return permissionHints.splice(idx, 1)[0];
	};
	return {
		size: () => calls.size,
		hasStableIds: () => stableIds,
		allSettled: () => [...calls.values()].every((c) => c.settled),
		get: (callId) => calls.get(callId),
		recordPermission(toolCall) {
			if (!toolCall || typeof toolCall !== 'object') return;
			const callId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : '';
			const diffs = extractDiffsFromContent(toolCall.content);
			const name = normalizeToolName(toolCall);
			const args = normalizeToolArguments(name, toolCall);
			const existing = callId ? calls.get(callId) : undefined;
			if (existing) {
				existing.state = 'waiting_approval';
				if (diffs.length > 0) existing.diffs = diffs;
				if (!existing.args && args) existing.args = args;
				return existing;
			}
			const key = matchKeyOf(toolCall.kind, args, toolCall.locations);
			permissionHints.push({
				callId,
				name,
				kind: key.kind,
				target: key.target,
				diffs,
				args,
				rejected: false,
			});
			if (permissionHints.length > 16) permissionHints.shift();
			return undefined;
		},
		markPermissionOutcome(callId, rejected) {
			if (!rejected) return;
			const existing = callId ? calls.get(callId) : undefined;
			if (existing) existing.rejected = true;
			const hint = permissionHints.find((h) => h.callId === callId);
			if (hint) hint.rejected = true;
		},
		accept(u, now = Date.now()) {
			const callId = typeof u?.toolCallId === 'string' ? u.toolCallId : '';
			if (!callId.trim()) stableIds = false;
			if (!callId) return {};
			let record = calls.get(callId);
			// Preserve the ordinary display path for incomplete or ambiguous streams,
			// but never transfer ownership based on an orphan, alias or repeated id.
			if (record) {
				if (record.settled || u.sessionUpdate !== 'tool_call_update' || (u.name != null && u.name !== record.rawName)) stableIds = false;
			} else if (u.sessionUpdate !== 'tool_call' || !u.name) stableIds = false;
			if (u.content != null && !Array.isArray(u.content)) stableIds = false;
			let emitCall;
			let emitResult;
			const incomingDiffs = extractDiffsFromContent(u.content);
			if (!record) {
				const name = normalizeToolName(u);
				const args = normalizeToolArguments(name, u);
				const hint = findMatchingHint(u.kind, args, u.locations);
				const mergedArgs = args ?? hint?.args;
				const argsRaw = mergedArgs ? JSON.stringify(mergedArgs) : undefined;
				record = {
					callId,
					name,
					rawName: typeof u.name === 'string' ? u.name : undefined,
					title: typeof u.title === 'string' ? u.title : undefined,
					kind: typeof u.kind === 'string' ? u.kind : undefined,
					args: mergedArgs,
					argsRaw,
					emittedArgsRaw: argsRaw,
					diffs: incomingDiffs.length > 0 ? incomingDiffs : (hint?.diffs ?? []),
					state: u.status ?? 'in_progress',
					startedAt: now,
					settled: false,
					rejected: hint?.rejected === true,
				};
				calls.set(callId, record);
				emitCall = {
					callId,
					name: record.name,
					...(argsRaw ? { arguments: argsRaw, fullArguments: argsRaw } : {}),
					...(record.title ? { title: record.title } : {}),
				};
			} else {
				if (incomingDiffs.length > 0) record.diffs = incomingDiffs;
				if (u.rawInput !== undefined || !record.args) {
					const args = normalizeToolArguments(record.name, u);
					if (args) {
						record.args = args;
						record.argsRaw = JSON.stringify(args);
					}
				}
				if (typeof u.status === 'string') record.state = u.status;
			}
			if (Array.isArray(u.content)) record.content = u.content;
			if (u.rawOutput != null) record.rawOutput = u.rawOutput;
			const terminal = ['completed', 'failed', 'cancelled'].includes(u.status);
			if (terminal && !record.settled) {
				record.settled = true;
				record.finishedAt = now;
				const structured = supportsNativeResult(record.rawName);
				const parts = nativeToolResultParts(record.content, record.rawOutput, structured);
				// ACP can leave a progress label in content and put the actual
				// command output only in rawOutput. DSH replays message parts, not meta.
				const output = record.rawOutput?.output;
				if (record.rawName === 'run_command' && Number.isSafeInteger(record.rawOutput?.exit_code) &&
					typeof output === 'string' && output && !parts.some(part => part.type === 'text' && part.text.includes(output))) {
					parts.push({ type: 'text', text: output });
				}
				if (record.argsRaw && record.argsRaw !== record.emittedArgsRaw) {
					parts.unshift({ type: 'text', text: 'Final ACP tool arguments: ' + record.argsRaw });
				}
				if (!parts.length && u.status === 'failed' && record.rejected) {
					parts.push({ type: 'text', text: 'Permission rejected by user' });
				}
				const fullText = parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
				const diffs = record.diffs;
				const primaryPath = record.args?.file_path ?? record.args?.path ?? diffs[0]?.path;
				const meta = {
					...(diffs.length ? { diffs } : {}),
					...(primaryPath ? { path: primaryPath } : {}),
					agy: {
						status: u.status,
						...(record.rawName ? { name: record.rawName } : {}),
						...(record.argsRaw ? { arguments: record.argsRaw } : {}),
						...(record.rawOutput !== undefined ? { rawOutput: record.rawOutput } : {}),
					},
				};
				emitResult = {
					callId,
					name: record.name,
					text: fullText,
					parts,
					isError: u.status === 'failed' || u.status === 'cancelled',
					...(u.status === 'cancelled' ? { errorCode: 'interrupted' } : {}),
					...(u.status === 'failed' && record.rejected ? { errorCode: 'rejected' } : {}),
					...(meta ? { meta } : {}),
					durationMs: Math.max(0, now - record.startedAt),
				};
			}
			return { emitCall, emitResult, record };
		},
		settleOpen(reason = 'interrupted', now = Date.now()) {
			const emitted = [];
			for (const record of calls.values()) {
				if (record.settled) continue;
				record.settled = true;
				record.finishedAt = now;
				emitted.push({
					callId: record.callId,
					name: record.name,
					text: record.rejected ? 'Permission rejected by user' : '',
					isError: true,
					errorCode: record.rejected ? 'rejected' : reason,
					durationMs: Math.max(0, now - record.startedAt),
				});
			}
			return emitted;
		},
	};
}

// ── Native Elicitation (elicitation/create) & Legacy interaction_* Translator ──
function extractSchemaOptions(schema) {
	if (!schema || typeof schema !== 'object') return [];
	const variants = Array.isArray(schema.oneOf) ? schema.oneOf
		: Array.isArray(schema.anyOf) ? schema.anyOf
		: null;
	if (variants) {
		return variants
			.filter((v) => v && typeof v === 'object' && (v.const !== undefined || typeof v.title === 'string'))
			.map((v) => {
				const value = v.const !== undefined ? v.const : v.title;
				const label = clip(String(v.title ?? v.const ?? ''), 300);
				return {
					value,
					label: label || String(value),
					...(typeof v.description === 'string' && v.description.trim() ? { description: clip(v.description.trim(), 600) } : {}),
				};
			});
	}
	if (Array.isArray(schema.enum)) {
		const names = Array.isArray(schema.enumNames) ? schema.enumNames : [];
		return schema.enum.map((value, idx) => ({
			value,
			label: clip(String(names[idx] ?? value), 300),
		}));
	}
	return [];
}

export function parseElicitationRequest(params) {
	if (!params || typeof params !== 'object') return undefined;
	if (params.mode && params.mode !== 'form') return undefined;
	const schema = params.requestedSchema;
	const props = schema?.properties;
	if (!props || typeof props !== 'object') return undefined;
	const required = new Set(Array.isArray(schema.required) ? schema.required : []);
	const keys = Object.keys(props);
	if (keys.length === 0 || keys.length > 32) return undefined;

	// Detect AGY companion `*_other` free-text fields so they fold into the primary question's custom input.
	const otherTargets = new Set();
	for (const key of keys) {
		if (!key.endsWith('_other')) continue;
		const base = key.slice(0, -'_other'.length);
		const otherProp = props[key];
		if (base && Object.hasOwn(props, base) && otherProp?.type === 'string' && extractSchemaOptions(otherProp).length === 0) {
			otherTargets.add(key);
		}
	}

	const fields = [];
	const questions = [];
	for (const key of keys) {
		if (otherTargets.has(key)) continue;
		const prop = props[key];
		if (!prop || typeof prop !== 'object') continue;
		const otherKey = otherTargets.has(`${key}_other`) ? `${key}_other` : undefined;
		const isArray = prop.type === 'array';
		const isBool = prop.type === 'boolean';
		const isNum = prop.type === 'number' || prop.type === 'integer';
		let optionEntries = isArray
			? extractSchemaOptions(prop.items)
			: isBool
				? [{ value: true, label: 'Yes' }, { value: false, label: 'No' }]
				: extractSchemaOptions(prop);
		const valueByLabel = new Map();
		const options = [];
		for (const entry of optionEntries) {
			let label = entry.label;
			if (valueByLabel.has(label)) label = `${label} (${entry.value})`;
			valueByLabel.set(label, entry.value);
			options.push({ label, ...(entry.description ? { description: entry.description } : {}) });
		}
		const title = clip(prop.title, 500) || clip(params.message, 500) || key;
		const detail = typeof prop.description === 'string' && prop.description.trim()
			? clip(prop.description.trim(), 1000)
			: (keys.length === 1 || (keys.length === 2 && otherKey)) && typeof params.message === 'string' && params.message.trim() && params.message.trim() !== title
				? clip(params.message.trim(), 1000)
				: undefined;
		fields.push({
			id: key,
			otherKey,
			type: prop.type ?? 'string',
			multiSelect: isArray,
			required: required.has(key),
			valueByLabel,
		});
		questions.push({
			id: key,
			question: title,
			...(detail ? { detail } : {}),
			options,
			multiSelect: isArray,
		});
	}
	if (questions.length === 0) return undefined;
	return { fields, questions };
}

export function buildElicitationResponse(spec, answers) {
	if (!Array.isArray(answers)) return undefined;
	const byId = new Map();
	for (const row of answers) {
		if (row && typeof row.id === 'string') byId.set(row.id, row);
	}
	const content = {};
	for (const field of spec.fields) {
		const row = byId.get(field.id);
		const selectedLabels = Array.isArray(row?.selected) ? row.selected.filter((x) => typeof x === 'string') : [];
		const custom = typeof row?.custom === 'string' ? row.custom.trim() : '';
		if (field.multiSelect) {
			const mapped = selectedLabels.map((lbl) => field.valueByLabel.has(lbl) ? field.valueByLabel.get(lbl) : lbl);
			if (custom) {
				if (field.otherKey) content[field.otherKey] = custom;
				else mapped.push(custom);
			}
			if (mapped.length > 0 || field.required) content[field.id] = mapped;
		} else if (field.type === 'boolean') {
			const first = selectedLabels[0];
			if (first !== undefined && field.valueByLabel.has(first)) content[field.id] = field.valueByLabel.get(first);
			else if (custom) content[field.id] = /^(y|yes|true|1|是)$/i.test(custom);
		} else if (field.type === 'number' || field.type === 'integer') {
			const raw = custom || (selectedLabels[0] !== undefined ? String(field.valueByLabel.get(selectedLabels[0]) ?? selectedLabels[0]) : '');
			if (raw !== '') {
				const parsed = Number(raw);
				if (!Number.isFinite(parsed)) return undefined;
				content[field.id] = field.type === 'integer' ? Math.trunc(parsed) : parsed;
			}
		} else {
			if (custom) {
				if (field.otherKey) content[field.otherKey] = custom;
				else content[field.id] = custom;
			}
			if (selectedLabels.length > 0) {
				const first = selectedLabels[0];
				content[field.id] = field.valueByLabel.has(first) ? field.valueByLabel.get(first) : first;
			}
		}
	}
	return { action: 'accept', content };
}

export function isLegacyInteractionPermission(params) {
	const id = params?.toolCall?.toolCallId;
	return typeof id === 'string' && id.startsWith('interaction_');
}

export function parseInteractionPermissionAsQuestion(params) {
	const rawOptions = Array.isArray(params?.options) ? params.options : [];
	const usable = rawOptions.filter((o) => typeof o?.optionId === 'string' && o.optionId.length <= 500);
	if (usable.length === 0) return undefined;
	const optionIdByLabel = new Map();
	const options = [];
	for (const o of usable) {
		let label = clip(o.name, 200) || o.optionId;
		if (optionIdByLabel.has(label)) label = `${label} (${o.optionId})`;
		optionIdByLabel.set(label, o.optionId);
		options.push({ label });
	}
	const title = clip(params.toolCall?.title, 500) || 'Antigravity';
	const detail = extractTextFromContent(params.toolCall?.content) || undefined;
	return {
		optionIdByLabel,
		questions: [{
			id: 'interaction',
			question: title,
			...(detail ? { detail: clip(detail, 1000) } : {}),
			options,
			multiSelect: false,
		}],
	};
}

// ── Usage & Session Stats Accounting ──
export function emptyUsageState() {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
		messages: 0,
	};
}

export function emptyStatsState() {
	return {
		turns: 0,
		steps: 0,
		llmMs: 0,
		toolMs: 0,
		ttftMs: 0,
		ttftSteps: 0,
		decodeMs: 0,
		decodeTokens: 0,
	};
}

export function normalizeAcpUsage(raw) {
	if (!raw || typeof raw !== 'object') return undefined;
	const count = (value) => {
		const n = Number(value);
		return Number.isFinite(n) && n >= 0 ? n : 0;
	};
	let inputTokens = count(raw.inputTokens ?? raw.input_tokens);
	let outputTokens = count(raw.outputTokens ?? raw.output_tokens);
	const cacheReadTokens = count(raw.cachedReadTokens ?? raw.cacheReadTokens ?? raw.cached_read_tokens ?? raw.cache_read_tokens);
	const cacheWriteTokens = count(raw.cachedWriteTokens ?? raw.cacheWriteTokens ?? raw.cached_write_tokens ?? raw.cache_write_tokens);
	const reasoningTokens = count(raw.thoughtTokens ?? raw.reasoningTokens ?? raw.thought_tokens ?? raw.reasoning_tokens);
	const reported = count(raw.totalTokens ?? raw.total_tokens);
	const cache = cacheReadTokens + cacheWriteTokens;

	// DSH pressure sums uncached input, cache and output. AGY 1.6.1 already
	// splits cache and includes thoughts in output. Prefer that exact match,
	// even when the cache and thought counts happen to coincide.
	if (!raw.preSplit && reported > 0 && reported !== inputTokens + cache + outputTokens) {
		// Older responses may include cache in input or report thoughts separately.
		// Only convert when the counters reconcile exactly with the provider total.
		const combined = inputTokens + outputTokens;
		if (inputTokens >= cache && (reported === combined || reported === combined + reasoningTokens)) {
			inputTokens -= cache;
		}
		if (reported === inputTokens + cache + outputTokens + reasoningTokens) outputTokens += reasoningTokens;
	}
	const totalTokens = inputTokens + cache + outputTokens;
	if (!totalTokens) return undefined;
	return {
		inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens,
		...(!reported || reported === totalTokens ? { totalTokens } : {}),
	};
}

export function formatUsageResponse(s) {
	const u = s.usage ?? emptyUsageState();
	const billed = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
	const usage = {
		inputTokens: u.inputTokens ?? 0,
		outputTokens: u.outputTokens ?? 0,
		cacheReadTokens: u.cacheReadTokens ?? 0,
		cacheWriteTokens: u.cacheWriteTokens ?? 0,
		reasoningTokens: u.reasoningTokens ?? 0,
		messages: u.messages ?? 0,
		cacheHitRate: billed > 0 ? (u.cacheReadTokens ?? 0) / billed : 0,
		...(Number.isFinite(s.pressureTokens) && s.pressureTokens > 0 ? { pressureTokens: s.pressureTokens } : {}),
	};
	return {
		usage,
		...(Number.isInteger(s.contextWindow) && s.contextWindow > 0 ? { contextWindow: s.contextWindow } : {}),
	};
}

export function formatSessionStatsResponse(s) {
	const st = { ...emptyStatsState(), ...(s.stats ?? {}) };
	const stats = {
		...st,
		tokensPerSecond: st.decodeMs > 0 ? st.decodeTokens / (st.decodeMs / 1e3) : null,
		ttftAverageMs: st.ttftSteps > 0 ? st.ttftMs / st.ttftSteps : null,
	};
	const u = s.usage ?? emptyUsageState();
	const totalTokens = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0) + (u.outputTokens ?? 0) + (u.reasoningTokens ?? 0);
	return {
		stats,
		tokenUsage: {
			totals: {
				uncachedInputTokens: u.inputTokens ?? 0,
				cacheReadTokens: u.cacheReadTokens ?? 0,
				cacheWriteTokens: u.cacheWriteTokens ?? 0,
				outputTokens: u.outputTokens ?? 0,
				reasoningTokens: u.reasoningTokens ?? 0,
				totalTokens,
			},
		},
	};
}

// ── Read-only Native Background Task Inspector (graceful empty fallback) ──
const NATIVE_ID_PATTERN = /^[A-Za-z0-9._-]{1,200}$/;

export function inspectNativeBackgroundTasks(nativeId, { geminiDir, appDataDir = 'antigravity-cli', strict = false } = {}) {
	const incomplete = () => {
		if (strict) throw new Error('AGY background task state is unreadable; cannot safely move this session');
		return [];
	};
	if (typeof nativeId !== 'string' || !NATIVE_ID_PATTERN.test(nativeId)) return incomplete();
	const root = geminiDir || join(homedir(), '.gemini');
	if (!isAbsolute(root)) return incomplete();
  const tasksDir = isAbsolute(appDataDir)
    ? join(appDataDir, 'brain', nativeId, '.system_generated', 'tasks')
    : join(root, appDataDir, 'brain', nativeId, '.system_generated', 'tasks');
	const jobs = [];
	let entries;
	try {
		entries = readdirSync(tasksDir, { withFileTypes: true });
	} catch (error) {
		return error?.code === 'ENOENT' ? [] : incomplete();
	}
	for (const entry of entries) {
		if (strict && entry.isSymbolicLink() && entry.name.endsWith('.json')) return incomplete();
		if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
		try {
			const doc = JSON.parse(readFileSync(join(tasksDir, entry.name), 'utf8'));
			if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
				if (strict) return incomplete();
				continue;
			}
			const id = clip(String(doc.id ?? doc.taskId ?? entry.name.replace(/\.json$/, '')), 120);
			const rawStatus = String(doc.status ?? doc.state ?? 'running').toLowerCase();
			const status = rawStatus === 'done' || rawStatus === 'finished' ? 'completed'
				: ['running', 'stopping', 'completed', 'failed', 'killed'].includes(rawStatus) ? rawStatus
				: rawStatus === 'cancelled' || rawStatus === 'canceled' ? 'killed'
				: 'running';
			jobs.push({
				id,
				kind: clip(String(doc.kind ?? doc.type ?? 'task'), 60),
				label: clip(String(doc.label ?? doc.description ?? doc.command ?? id), 200),
				status,
				...(typeof doc.progress === 'string' ? { progress: clip(doc.progress, 200) } : {}),
				...(typeof doc.detail === 'string' ? { detail: clip(doc.detail, 200) } : {}),
				...(Number.isFinite(doc.startedAt) ? { startedAt: doc.startedAt } : {}),
				...(Number.isFinite(doc.finishedAt) ? { finishedAt: doc.finishedAt } : {}),
			});
		} catch { if (strict) return incomplete(); }
	}
	return jobs;
}
