// Google Antigravity CLI ACP v1 transport. This child is never a network listener.
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { agyAcpArgs, buildBwrapArgs, isValidPermissionPreset, resolveBwrap } from './agy-sandbox.mjs';
import { readConversationRows } from './conversation-store.mjs';
import { one } from './protobuf.mjs';

export class AgyError extends Error {
	constructor(status, code) {
		super(code);
		this.status = status;
		this.code = code;
	}
}

const failure = (status, code) => new AgyError(status, code);
const MAX_FRAME = 24 * 1024 * 1024;

// 1.5.28 emits an executor warning as an assistant chunk, then reports a
// successful end_turn. Only a matching native type-17 error can authorize a
// recovery. A model quoting a diagnostic must never cause a second dispatch.
function budgetWarning(update) {
	if (update?.sessionUpdate !== 'agent_message_chunk' || update.content?.type !== 'text') return;
	const text = update.content.text?.trim();
	if (!/^⚠ agent executor error: generating and executing: serializing trajectory: (?:agent max token limit error: truncation without checkpoint|no messages fit the executor budget)$/.test(text)) return;
	const step = /^step-(\d+)$/.exec(update.messageId)?.[1];
	return { step: Number(step), detail: text.slice(2) };
}

function verifyBudgetWarning(context, { step, detail }) {
	try {
		if (Number.isSafeInteger(step)) return readConversationRows(context, db => {
			const row = db.prepare('SELECT step_type, step_payload FROM steps WHERE idx=?').get(step);
			if (row?.step_type === 15) return false;
			if (row?.step_type === 17 && one(one(one(row.step_payload, 24), 3), 2).toString() === detail) return true;
		});
	} catch { /* no evidence to retry */ }
}

// Do not pass DSH/Git/RCM/API-token environment variables into the agent or its tools.
// HOME and standard XDG locations let AGY handle its own preconfigured local login.
// Windows process creation needs its OS baseline too; on Windows the environment is
// case-insensitive, so compare normalized names and keep the original spelling.
// Preserve an explicit owner-set AGY_CLI_AUTO_COMPACT_OVERRIDE when present.
const WINDOWS_ENV = new Set([
	'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USERDOMAIN',
	'PATHEXT', 'COMSPEC', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR',
	'TMP', 'TEMP', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
	'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES',
	'COMMONPROGRAMFILES(X86)',
]);
const BASE_ENV = /^(HOME|USER|LOGNAME|PATH|SHELL|TMPDIR|LANG|LANGUAGE|LC_[A-Z_]+|XDG_(CONFIG|DATA|CACHE|STATE|RUNTIME)_DIR|DBUS_SESSION_BUS_ADDRESS|AGY_CLI_AUTO_COMPACT_OVERRIDE)$/;

export function agyEnv(env = process.env, platform = process.platform) {
	return Object.fromEntries(Object.entries(env).filter(([key]) => {
		const name = platform === 'win32' ? key.toUpperCase() : key;
		return BASE_ENV.test(name) || (platform === 'win32' && WINDOWS_ENV.has(name));
	}));
}

export function openAgyAcp({ executable, cwd, geminiDir, appDataDir, logFile, agent, ideMcpPort, extraEnv, guardPrefix = false, permissionPreset = 'workspace-write', sandbox = {}, spawnChild = spawn, onUpdate, onRequest, onClose }) {
	if (!isValidPermissionPreset(permissionPreset)) throw failure(400, 'agy-permission-preset-unknown');
	// Preserve the existing native ACP launch for the default preset. External
	// filesystem confinement is optional for workspace-write, mandatory for read-only.
	const useBwrap = permissionPreset === 'read-only' || (permissionPreset === 'workspace-write' && sandbox?.enabled === true);
	const acpArgs = agyAcpArgs({ geminiDir, appDataDir, logFile, permissionPreset, agent, ideMcpPort });
	let command = executable;
	let commandArgs = acpArgs;
	let bwrap;
	if (useBwrap) {
		bwrap = resolveBwrap(sandbox?.executable);
		if (!bwrap) throw failure(503, 'agy-sandbox-unavailable');
		commandArgs = buildBwrapArgs({ executable, acpArgs, cwd, geminiDir, permissionPreset, extraWritable: sandbox?.extraWritable ?? [] });
		command = bwrap;
	}
	const launchInfo = { permissionPreset, sandbox: useBwrap ? 'bwrap' : 'off', bwrap };
	const env = extraEnv && typeof extraEnv === 'object' ? { ...agyEnv(), ...extraEnv } : agyEnv();
	const child = spawnChild(command, commandArgs, {
		cwd, env, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
	});
	const stderrLines = [];
	if (child.stderr) {
		const errDecoder = new StringDecoder('utf8');
		let errBuf = '';
		child.stderr.on('data', (bytes) => {
			errBuf += errDecoder.write(bytes);
			let nl;
			while ((nl = errBuf.indexOf('\n')) !== -1) {
				const line = errBuf.slice(0, nl).trim();
				errBuf = errBuf.slice(nl + 1);
				if (line) {
					stderrLines.push(line.slice(0, 300));
					if (stderrLines.length > 32) stderrLines.shift();
				}
			}
			if (errBuf.length > 4096) errBuf = errBuf.slice(-1024);
		});
		child.stderr.on('error', () => {});
	}
	const decoder = new StringDecoder('utf8');
	const pending = new Map();
	let buffer = '';
	let nextId = 1;
	let closed;
	let stopping;
	let exited = false;
	const finished = new Promise((resolve) => child.once('close', (code, signal) => {
		exited = true;
		resolve({ code, signal });
	}));
	const close = (err = failure(502, 'agy-disconnected')) => {
		if (closed) return;
		closed = err;
		for (const job of pending.values()) {
			clearTimeout(job.timer);
			job.reject(err);
		}
		pending.clear();
		if (!exited && child.exitCode === null && child.signalCode === null) {
			child.stdin.destroy();
			child.kill();
			const kill = setTimeout(() => child.kill('SIGKILL'), 2000);
			kill.unref();
			finished.then(() => clearTimeout(kill));
		}
		onClose?.(err);
	};
	const shutdown = () => {
		if (stopping) return stopping;
		if (closed) return finished;
		// ACP stdio has no process shutdown RPC. EOF permits native cleanup/flush.
		const deadline = setTimeout(() => close(failure(504, 'agy-shutdown-timeout')), 4000);
		deadline.unref();
		stopping = finished.finally(() => clearTimeout(deadline));
		child.stdin.end();
		return stopping;
	};
	const write = (value) => {
		if (closed || stopping) throw closed ?? failure(502, 'agy-disconnected');
		child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
	};
	const notify = (method, params) => write({ method, params });
	const respond = (id, result) => write({ id, result });
	const hasFiniteTimeout = (ms) => typeof ms === 'number' && Number.isFinite(ms) && ms > 0;
	const armTimer = (job) => {
		if (!hasFiniteTimeout(job.timeout)) return;
		job.timer = setTimeout(() => close(failure(504, 'agy-acp-timeout')), job.timeout);
		job.timer.unref();
	};
	const touchActivity = () => {
		for (const job of pending.values()) {
			if (!job.resetOnActivity || !hasFiniteTimeout(job.timeout)) continue;
			clearTimeout(job.timer);
			armTimer(job);
		}
	};
	const request = (method, params, timeout = 60_000, { resetOnActivity = false } = {}) => new Promise((resolve, reject) => {
		if (closed) return reject(closed);
		const id = nextId++;
		const normalizedTimeout = hasFiniteTimeout(timeout) ? timeout : null;
		const job = { timer: null, timeout: normalizedTimeout, resetOnActivity: resetOnActivity && normalizedTimeout !== null, resolve, reject,
			promptSession: method === 'session/prompt' ? params.sessionId : undefined };
		armTimer(job);
		pending.set(id, job);
		try { write({ id, method, params }); } catch { close(); }
	});
	const dispatch = (msg) => {
		if (msg?.jsonrpc !== '2.0') throw failure(502, 'agy-acp-invalid-frame');
		if (typeof msg.method === 'string') {
			touchActivity();
			if (Object.hasOwn(msg, 'id')) {
				if (onRequest?.(msg)) return;
				write({ id: msg.id, error: { code: -32601, message: 'Method not supported by DSH Remote' } });
			} else if (msg.method === 'session/update') {
				const warning = guardPrefix && budgetWarning(msg.params?.update);
				if (warning && msg.params?.sessionId) {
					const job = [...pending.values()].find(j => j.promptSession === msg.params.sessionId);
					if (job) { job.warning = { ...warning, params: msg.params }; return; }
				}
				onUpdate?.(msg.params);
			}
			return;
		}
		const job = pending.get(msg.id);
		if (!job) return;
		pending.delete(msg.id);
		clearTimeout(job.timer);
		if (job.warning) {
			const confirmed = verifyBudgetWarning({ geminiDir, appDataDir, nativeId: job.promptSession }, job.warning);
			if (confirmed !== false) {
				const error = failure(413, confirmed ? 'AGY_PREFIX_TRIM' : 'AGY_UNVERIFIED_SERIALIZATION');
				error.stopReason = msg.result?.stopReason;
				return job.reject(error);
			}
			onUpdate?.(job.warning.params);
		}
		if (!msg.error && Object.hasOwn(msg, 'result')) return job.resolve(msg.result);
		// Never relay raw upstream errors, logs, auth URLs or upstream request payloads.
		const code = msg.error?.code;
		job.reject(code === -32000 ? failure(503, 'agy-auth-required') :
			code === -32002 ? failure(404, 'agy-native-session-not-found') :
			code === -32601 ? failure(501, 'agy-acp-method-unavailable') :
			code === -32602 ? failure(400, 'agy-acp-invalid-params') :
			/\b(?:RESOURCE_EXHAUSTED|quota|rate.limit)\b/i.test(msg.error?.message ?? '') ? failure(429, 'agy-quota-or-rate-limit') :
				failure(502, 'agy-acp-request-failed'));
	};
	child.stdout.on('data', (bytes) => {
		if (closed) return;
		buffer += decoder.write(bytes);
		try {
			let newline;
			while ((newline = buffer.indexOf('\n')) !== -1 && !closed) {
				if (newline > MAX_FRAME) throw failure(502, 'agy-acp-frame-too-large');
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line) dispatch(JSON.parse(line));
			}
			if (buffer.length > MAX_FRAME) throw failure(502, 'agy-acp-frame-too-large');
		} catch (err) {
			close(err instanceof AgyError ? err : failure(502, 'agy-acp-invalid-frame'));
		}
	});
	child.once('error', () => close(failure(503, useBwrap ? 'agy-sandbox-unavailable' : 'agy-executable-unavailable')));
	child.once('exit', () => close());
	child.stdout.on('error', () => close());
	child.stdin.on('error', () => close());
	return { pid: child.pid, request, notify, respond, close, shutdown, finished, launchInfo, stderrTail: () => [...stderrLines] };
}
