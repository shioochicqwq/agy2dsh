/**
 * Stateful Antigravity ACP bridge host driving DSH 0.3.0-rc.2/rc.3/rc.4 `LlmAdapter.stream()`.
 *
 * Adapted from Oh My Pi (`can1357/oh-my-pi` @ 0ccf0de6d7a5766a464e1987cb825b541eb26795,
 * `packages/ai/src/providers/antigravity-cli/host.ts`, MIT) for Node 24 and DSH's
 * canonical `StreamChunk` + `ReplayEnvelope` + `LLM_FAILURE_CODES` contract.
 *
 * Architectural role:
 *   - Runs a minimal tool-less bridge agent (`agy2dsh-bridge`) with `--ide-mcp-port`
 *     advertising EVERY tool resolved by DSH (`options.tools` — built-in or third-party).
 *   - Passes DSH's resolved system prompt dynamically via `_meta.antigravity.systemPrompt.append`.
 *   - Parks MCP `tools/call` at each tool boundary so DSH's own `ReactLoopAgent`,
 *     `ToolRegistry`, approval service, permissions, subagents, skills, hooks, and
 *     compactors execute natively without reimplementation.
 *   - Protects against AGY's 180s MCP timeout via a 165s hold limit + graceful cancel
 *     & late-tool-result delivery.
 *   - Reconciles DSH history across continuation, model/effort switch, edit, rewind,
 *     fork (`node:sqlite` checkpoint + `VACUUM INTO`), compaction reseed, and restart.
 */
import { randomUUID } from 'node:crypto'
import { AGY2DSH_VERSION } from '../version.mjs'
import { withAgyIdentity } from '../dsh-native/agy-identity.mjs'
import {
  stripHarnessDevContext,
  stripHarnessDevContextFromBlocks,
  stripHarnessDevContextFromText,
} from '../dsh-native/prompt-compat.mjs'
import * as fs from 'node:fs/promises'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openAgyAcp } from './agy-acp.mjs'
import { openInvocationHooks } from './invocation-hooks.mjs'
import { admissionTokens } from './context-admission.mjs'
import { AgyApiError, currentAgyModel, finalApiError, trailingWarningIndex } from './agy-protocol-adapter.mjs'
import { DEFAULT_APP_DATA_DIR, formatLoginGuidance } from './agy-auth.mjs'
import {
  defaultGeminiDir,
  findOnPath,
  readBinaryVersion,
  resolveAgyBinary,
  supportsNativePerToolMcpEagerness,
} from './agy-binary.mjs'
import { nodeRuntimeEnv } from '../node-runtime.mjs'
import {
  beforeSessionCreation,
  conversationStorePath,
  deleteConversation,
  forkConversation,
  createImport,
  readConversationCheckpoint,
  readConversationRows,
  verifyImport,
} from './conversation-store.mjs'
import { collectConversations, retainReplayHistory } from './conversation-lifetime.mjs'
import { checkStepBudget, prepareHistory, supportsImport, verifyWorkspace } from './native-history.mjs'
import { readNativeBoundary } from './native-sources.mjs'
import { estimateContent } from '../dsh-plugin/retention.mjs'
import { applyOriginalHeadroom, defaultLocalMaxContextTokens } from '../dsh-plugin/model-catalog.mjs'
import { makeAcceptedCheckpoint, matchesAcceptedCheckpoint } from '../dsh-plugin/native-checkpoint-policy.mjs'
import { projectPrompt, promptText } from './prompt-projection.mjs'
import { stepByteLimit } from './step-chunks.mjs'
import { McpBridge, mcpSchemaResourceUri } from './mcp-bridge.mjs'
import {
  describeToolArguments,
  findToolName,
  formatSpilledToolPreview,
  inputBlocks,
  joinedMcpTextBytes,
  lateToolResultPrompt,
  ledgerEntries,
  MCP_INLINE_TEXT_BYTES,
  planCompactionHandoff,
  planTurn,
  projectionBoundary,
  isInputMessage,
  replayPrompt,
  spillToolTextToFile,
  splitSystemAndConversation,
  stableStringify,
  toAcpContentBlocks,
  toolResultDelivery,
  transcriptDigest,
  validateToolArgs,
} from './reconcile.mjs'

export const BRIDGE_AGENT_NAME = 'agy2dsh-bridge'
export const UNIFIED_MCP_SERVER_NAME = 'dsh-tools'
export const LAZY_MCP_SERVER_NAME = 'dsh-deferred'
export const ALWAYS_LOAD_META_KEY = 'antigravity/alwaysLoad'
export const MCP_STDIO_RELAY_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'mcp-stdio-relay.mjs',
)
export const BRIDGE_AGENT_MARKDOWN = [
  '---',
  `name: ${BRIDGE_AGENT_NAME}`,
  'description: Host-provided system prompt and tools (agy2dsh DSH LlmAdapter bridge).',
  'mainAgent: true',
  'subagent: false',
  'tools: []',
  'inheritCustomizations: false',
  'excludeDefaultComponents: true',
  '---',
  '',
].join('\n')

const STARTUP_TIMEOUT_MS = 60_000
const ANNOUNCEMENT_TIMEOUT_MS = 2_000
const LIST_CHANGED_TIMEOUT_MS = 5_000
const HOLD_LIMIT_MS = 165_000
const CANCEL_TIMEOUT_MS = 5_000
const IDLE_STOP_MS = 10 * 60_000
const TOOL_BATCH_WINDOW_MS = 15
const TOOL_BATCH_MAX_WAIT_MS = 200

const MCP_TOOL_NAME_RE = /\bmcp_(?:dsh-tools|ide-tools)_(\S+)/
const GENERIC_MCP_TOKEN_RE = /\bmcp_(\S+)/
const LAZY_MCP_TOOL_TITLE_RE = /^MCP Tool (\S+)$/
const RETRY_NOTICE_RE = /(?:^|\n)[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?API error \(attempt \d+\):[^\S\n]*([^\n]+)/
const FINAL_NOTICE_RE = /^\s*⚠\uFE0F?[^\S\n]*([^\n]+?)\s*$/
const QUOTA_EXHAUSTED_RE = /\bRESOURCE_EXHAUSTED\b|\bcode 429\b|\b[Qq]uota reached\b/
const NOTICE_MARK_RE = /^[^\S\n]*(?:⚠\uFE0F?[^\S\n]*)?/
const NOTICE_HEAD = 'API error (attempt '
const NOTICE_ATTEMPT_RE = /^\d*$|^\d+\)(?::.*)?$/
export const CACHE_DROP_MIN_PREVIOUS_TOKENS = 1
export const CACHE_DROP_RATIO = 0.5
const SQLITE_SCHEMA_INCOMPATIBLE = 'AGY_SQLITE_SCHEMA_INCOMPATIBLE'
const SQLITE_PROTOBUF_INCOMPATIBLE = 'AGY_SQLITE_PROTOBUF_INCOMPATIBLE'
const SQLITE_INCOMPATIBLE_CODES = new Set([SQLITE_SCHEMA_INCOMPATIBLE, SQLITE_PROTOBUF_INCOMPATIBLE])
const SESSION_LOAD_REJECTED = 'AGY_SESSION_LOAD_REJECTED'

function sqliteStageForCode(code) {
  if (code === SQLITE_SCHEMA_INCOMPATIBLE) return 'schema'
  if (code === SQLITE_PROTOBUF_INCOMPATIBLE) return 'protobuf'
  return undefined
}

function stageFailure(error, { agyVersion = 'unknown', fallbackStage = 'session_load' } = {}) {
  const code = error?.code
  const stage = sqliteStageForCode(code) ?? error?.stage ?? fallbackStage
  const version = agyVersion && agyVersion !== 'unknown'
    ? agyVersion
    : (error?.agyVersion ?? error?.details?.agyVersion ?? 'unknown')
  if (code === SESSION_LOAD_REJECTED && error?.stage === 'session_load') return error
  if (SQLITE_INCOMPATIBLE_CODES.has(code) && error?.stage === sqliteStageForCode(code) &&
      typeof error?.details?.originalError === 'string' && error?.agyVersion === version) return error
  const original = error?.message ?? String(error)
  const outCode = SQLITE_INCOMPATIBLE_CODES.has(code) ? code
    : stage === 'session_load' ? SESSION_LOAD_REJECTED
      : (code ?? 'AGY_SQLITE_CHECK_FAILED')
  const wrapped = new Error(
    `AGY ${stage} failure (stage=${stage}, agy=${version}, code=${outCode}): ${original}`,
    { cause: error },
  )
  return Object.assign(wrapped, {
    code: outCode,
    stage,
    agyVersion: version,
    details: {
      ...(error?.details && typeof error.details === 'object' ? error.details : {}),
      stage,
      agyVersion: version,
      ...(error?.field ? { field: error.field } : {}),
      originalCode: code,
      originalError: original,
    },
  })
}

function sessionLoadFailure(error, agyVersion = 'unknown') {
  if (SQLITE_INCOMPATIBLE_CODES.has(error?.code)) return stageFailure(error, { agyVersion })
  return stageFailure(error, { agyVersion, fallbackStage: 'session_load' })
}

function systemDiff(previous, next) {
  if (typeof previous !== 'string' || typeof next !== 'string' || previous === next) return undefined
  const limit = Math.min(previous.length, next.length)
  let offset = 0
  while (offset < limit && previous.charCodeAt(offset) === next.charCodeAt(offset)) offset++
  return {
    firstDiffOffset: offset,
    firstDiffByteOffset: Buffer.byteLength(previous.slice(0, offset), 'utf8'),
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  promise.catch(() => {})
  return { promise, resolve, reject }
}

function scheduleTimer(delayMs, cb) {
  const timer = setTimeout(cb, delayMs)
  if (typeof timer.unref === 'function') timer.unref()
  return { cancel: () => clearTimeout(timer) }
}

async function withTimeout(promise, ms, message, schedule) {
  const gate = deferred()
  const timer = schedule(ms, () => gate.reject(Object.assign(new Error(message), { code: 'TIMEOUT' })))
  try {
    return await Promise.race([promise, gate.promise])
  } finally {
    timer.cancel()
  }
}

function createAsyncQueue() {
  const items = []
  const waiters = []
  let closed = false
  return {
    push(item) {
      if (closed) return
      const waiter = waiters.shift()
      if (waiter) waiter.resolve({ value: item, done: false })
      else items.push(item)
    },
    end() {
      if (closed) return
      closed = true
      while (waiters.length) waiters.shift().resolve({ value: undefined, done: true })
    },
    [Symbol.asyncIterator]() {
      return {
        next: () => {
          if (items.length) return Promise.resolve({ value: items.shift(), done: false })
          if (closed) return Promise.resolve({ value: undefined, done: true })
          return new Promise((resolve) => waiters.push({ resolve }))
        },
      }
    },
  }
}

function canonicalizeJson(value) {
  if (Array.isArray(value)) return value.map(canonicalizeJson)
  if (!value || typeof value !== 'object') return value
  const sorted = {}
  for (const key of Object.keys(value).sort()) {
    const v = value[key]
    if (v !== undefined) {
      Object.defineProperty(sorted, key, {
        value: canonicalizeJson(v),
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
  }
  return sorted
}

function normalizeSchemaForMcp(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { properties: {}, type: 'object' }
  }
  const cloned = JSON.parse(JSON.stringify(schema))
  if (!cloned.type) cloned.type = 'object'
  if (cloned.type === 'object' && !cloned.properties) cloned.properties = {}
  return canonicalizeJson(cloned)
}

function toSingleMcpTool(t) {
  return {
    name: t.name,
    description: String(t.description ?? ''),
    inputSchema: normalizeSchemaForMcp(t.parameters),
  }
}

/**
 * Partition DSH `ToolSchema[]` into AGY eager tools (`--ide-mcp-port`, direct
 * `mcp_ide-tools_<name>`) and AGY lazy/deferred tools (ACP `session/new` stdio
 * MCP server `dsh-deferred`, invoked via AGY native `read_resource` + `call_mcp_tool`).
 *
 * In `'fallback'` mode, tools marked `deferLoading: true` are withheld until
 * activated by DSH `discover_tools` (legacy v0.2.0 behavior).
 */
export function partitionMcpTools(dshTools, { progressiveDisclosure = 'native' } = {}) {
  if (!Array.isArray(dshTools)) {
    return { eagerTools: [], lazyTools: [], allTools: [] }
  }
  const eagerTools = []
  const lazyTools = []
  const seen = new Set()
  for (const t of dshTools) {
    if (!t || typeof t.name !== 'string' || !t.name || seen.has(t.name)) continue
    seen.add(t.name)
    if (t.deferLoading === true) {
      if (progressiveDisclosure === 'native') {
        lazyTools.push(toSingleMcpTool(t))
      }
    } else {
      eagerTools.push(toSingleMcpTool(t))
    }
  }
  const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  eagerTools.sort(byName)
  lazyTools.sort(byName)
  return {
    eagerTools,
    lazyTools,
    allTools: [...eagerTools, ...lazyTools],
  }
}

export function toMcpTools(dshTools) {
  return partitionMcpTools(dshTools, { progressiveDisclosure: 'fallback' }).eagerTools
}

/**
 * Build a single unified MCP `tools/list` payload for AGY 1.5.26+ where client
 * MCP servers load lazily by default and eager tools opt in per-tool via
 * `_meta["antigravity/alwaysLoad"]: true`.
 */
export function toUnifiedMcpTools(eagerTools = [], lazyTools = []) {
  const out = []
  const seen = new Set()
  for (const t of eagerTools ?? []) {
    if (!t || typeof t.name !== 'string' || !t.name || seen.has(t.name)) continue
    seen.add(t.name)
    out.push({
      ...t,
      _meta: { ...(t._meta && typeof t._meta === 'object' ? t._meta : {}), [ALWAYS_LOAD_META_KEY]: true },
    })
  }
  for (const t of lazyTools ?? []) {
    if (!t || typeof t.name !== 'string' || !t.name || seen.has(t.name)) continue
    seen.add(t.name)
    if (t._meta && typeof t._meta === 'object' && ALWAYS_LOAD_META_KEY in t._meta) {
      const { [ALWAYS_LOAD_META_KEY]: _removed, ...restMeta } = t._meta
      out.push(Object.keys(restMeta).length > 0 ? { ...t, _meta: restMeta } : { name: t.name, description: t.description, inputSchema: t.inputSchema })
    } else {
      out.push({ ...t })
    }
  }
  return out
}

/**
 * Render a compact `<mcp_servers>` catalog for deferred tools registered on
 * AGY's native lazy MCP server (`dsh-deferred`). Appended to
 * `_meta.antigravity.systemPrompt.append` ONLY when `lazyTools.length > 0`,
 * allowing `agy2dsh-bridge` to keep `excludeDefaultComponents: true` (zero AGY
 * boilerplate or local tools) while driving AGY's native `read_resource` +
 * `call_mcp_tool` progressive disclosure flow.
 */
export function formatDeferredMcpPromptSection(lazyTools, serverName = LAZY_MCP_SERVER_NAME) {
  if (!Array.isArray(lazyTools) || lazyTools.length === 0) return ''
  const entries = lazyTools.map((t) => {
    const summary = String(t.description ?? '').split('\n')[0].trim().slice(0, 140)
    return summary ? `- ${t.name}: ${summary}` : `- ${t.name}`
  })
  return [
    '<mcp_servers>',
    `Deferred tools are registered lazily on MCP server \`${serverName}\`.`,
    `Before calling a deferred tool, inspect its exact JSON parameter schema via \`read_resource\` with \`ServerName: "${serverName}"\` and \`Uri: "${mcpSchemaResourceUri(serverName, '<toolName>').replace('%3CtoolName%3E', '<toolName>')}"\` (or \`list_resources\` with \`ServerName: "${serverName}"\`), then invoke it via \`call_mcp_tool\` with \`ServerName: "${serverName}"\`, \`ToolName: "<toolName>"\`, and \`Arguments: {...}\`.`,
    `# ${serverName}`,
    'Lazy:',
    ...entries,
    '</mcp_servers>',
  ].join('\n')
}

function announcedToolName(update, knownTools) {
  const title = String(update?.title ?? '')
  const fromPrefixedTitle = MCP_TOOL_NAME_RE.exec(title)?.[1]
  if (fromPrefixedTitle) return fromPrefixedTitle
  const raw = update?.rawInput
  if (
    raw &&
    typeof raw === 'object' &&
    typeof raw.ToolName === 'string' &&
    raw.ToolName.length > 0 &&
    (raw.ServerName === UNIFIED_MCP_SERVER_NAME ||
      raw.ServerName === LAZY_MCP_SERVER_NAME ||
      knownTools?.has(raw.ToolName))
  ) {
    return raw.ToolName
  }
  const fromLazyTitle = LAZY_MCP_TOOL_TITLE_RE.exec(title)?.[1]
  if (fromLazyTitle) return fromLazyTitle
  // Fallback if AGY 1.5.26+ renames the client MCP server (which may itself contain `_`)
  // to avoid collisions with mcp_config.json or plugins. Match longest known tool suffix.
  const mcpToken = GENERIC_MCP_TOKEN_RE.exec(title)?.[1]
  if (mcpToken && knownTools && knownTools.size > 0) {
    let best
    for (const toolName of knownTools.keys()) {
      if (mcpToken.endsWith(`_${toolName}`) && (!best || toolName.length > best.length)) {
        best = toolName
      }
    }
    if (best) return best
  }
  return undefined
}

function thoughtLevelFromConfig(configOptions) {
  const opt = Array.isArray(configOptions)
    ? configOptions.find((c) => c?.id === 'thought_level' || c?.category === 'thought_level')
    : undefined
  return typeof opt?.currentValue === 'string' ? opt.currentValue : undefined
}

function modelValuesFromConfig(configOptions) {
  const opt = Array.isArray(configOptions)
    ? configOptions.find((c) => c?.id === 'model' || c?.category === 'model')
    : undefined
  if (!Array.isArray(opt?.options)) return undefined
  const values = []
  for (const entry of opt.options) {
    if (Array.isArray(entry?.options)) {
      for (const nested of entry.options) {
        if (typeof nested?.value === 'string') values.push(nested.value)
      }
    } else if (typeof entry?.value === 'string') {
      values.push(entry.value)
    }
  }
  return values.length ? values : undefined
}

/**
 * Resolve AGY's `model` config value, handling both bare model IDs (with separate
 * `thought_level`) and effort-suffixed IDs (`gemini-4-hydrogen-high`, OMP #19638).
 */
export function resolveAgyModelValue(modelId, effort, advertised, defaultEffort) {
  if (!advertised || advertised.includes(modelId)) return modelId
  for (const level of [effort, defaultEffort]) {
    if (level && advertised.includes(`${modelId}-${level}`)) return `${modelId}-${level}`
  }
  return modelId
}

function systemMeta(system) {
  if (!system) return undefined
  return { antigravity: { systemPrompt: { append: system } } }
}

function errorOutput(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

function quotaNotice(re, text) {
  const detail = re.exec(text)?.[1]?.trim()
  return detail && QUOTA_EXHAUSTED_RE.test(detail) ? detail : undefined
}

function mayBecomeRetryNotice(line) {
  const rest = line.replace(NOTICE_MARK_RE, '')
  if (rest.length < NOTICE_HEAD.length) return NOTICE_HEAD.startsWith(rest)
  return rest.startsWith(NOTICE_HEAD) && NOTICE_ATTEMPT_RE.test(rest.slice(NOTICE_HEAD.length))
}

export function classifyDshFailure(error, { geminiDir } = {}) {
  if (error instanceof AgyApiError) return { code: error.code, status: error.status, message: error.message }
  const message = error instanceof Error ? error.message : String(error ?? 'Antigravity CLI error')
  const code = error?.dshCode || error?.code
  if (code === 'AGY_STEP_TOO_LARGE') return { code, message, details: error.details }
  if (code === SQLITE_SCHEMA_INCOMPATIBLE || code === SQLITE_PROTOBUF_INCOMPATIBLE || code === SESSION_LOAD_REJECTED) {
    return { code, message, ...(error.details ? { details: error.details } : {}) }
  }
  if (code === 'AGY_PREFIX_TRIM' && message === code) {
    return { code, message: 'AGY refused to drop the start of this request. The original history was retained.' }
  }
  if (code === 'AGY_UNVERIFIED_SERIALIZATION' && message === code) {
    return { code, message: 'AGY could not verify the complete request. The original history was retained.' }
  }
  if (['AGY_STATE_CONFLICT', 'AGY_STATE_MIGRATION', 'AGY_PREFIX_TRIM', 'AGY_UNVERIFIED_SERIALIZATION'].includes(code)) {
    return { code, message }
  }
  if (code === 'RATE_LIMIT' || /rate limit|RESOURCE_EXHAUSTED|\b429\b/i.test(message)) {
    const isQuota = /quota reached|insufficient quota|quota exhausted/i.test(message)
    return {
      code: isQuota ? 'QUOTA' : 'RATE_LIMIT',
      status: 429,
      message,
    }
  }
  if (/not logged in|not signed in|unauthenticated|authentication required/i.test(message)) {
    return {
      code: 'AUTH',
      status: 401,
      message: formatLoginGuidance({ geminiDir }),
    }
  }
  if (code === 'CONTEXT_WINDOW_EXCEEDED' || /context.{0,20}(window|length).{0,20}(exceed|overflow)|replay is \d+ bytes, above/i.test(message)) {
    return { code: 'CONTEXT_WINDOW_EXCEEDED', message }
  }
  if (code === 'EMPTY_RESPONSE' || /without a usable response/i.test(message)) {
    return { code: 'EMPTY_RESPONSE', message }
  }
  if (code === 'TIMEOUT' || /timed out/i.test(message)) {
    return { code: 'TIMEOUT', message }
  }
  if (/aborted|cancelled/i.test(message)) {
    return { code: 'ABORTED', message }
  }
  return { code: 'TRANSPORT', message }
}

/**
 * Ensure `<geminiDir>/config/agents/agy2dsh-bridge.md` exists without touching any
 * credentials or other user files.
 */
export async function ensureBridgeAgentDefinition(geminiDir) {
  const root = geminiDir || defaultGeminiDir()
  const target = path.join(root, 'config', 'agents', `${BRIDGE_AGENT_NAME}.md`)
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
  try { await fs.writeFile(target, BRIDGE_AGENT_MARKDOWN, { flag: 'wx', mode: 0o600 }) } catch (error) {
    if (error.code !== 'EEXIST') throw error
    if ((await fs.readFile(target, 'utf8')).replaceAll('\r\n', '\n') !== BRIDGE_AGENT_MARKDOWN) {
      throw Object.assign(new Error(`Existing AGY agent conflicts with the required tool-free bridge at ${target}`), { code: 'AGY_BRIDGE_CONFLICT' })
    }
  }
  return target
}

/**
 * Run one empty seed session through the official AGY worker and verify the
 * SQLite schema contract + workspace protobuf before recording a new AGY
 * version as compatible. The temporary seed store is always deleted.
 */
export async function selfCheckAgySqlite({
  executable,
  autoInstall = false,
  geminiDir,
  appDataDir = DEFAULT_APP_DATA_DIR,
  agyVersion,
  signal,
  connect = openAgyAcp,
  deleteStore = deleteConversation,
  spawnChild,
} = {}) {
  signal?.throwIfAborted()
  const bin = executable || await resolveAgyBinary({ autoInstall })
  const version = typeof agyVersion === 'string' && agyVersion.trim()
    ? agyVersion.trim()
    : (readBinaryVersion(bin) || 'unknown')
  const root = geminiDir || defaultGeminiDir()
  await ensureBridgeAgentDefinition(root)
  const seedCwd = await fs.mkdtemp(path.join(tmpdir(), 'agy2dsh-sqlite-check-'))
  let conn
  let ownedSeedId
  try {
    const cwd = await fs.realpath(seedCwd)
    conn = connect({
      executable: bin,
      cwd,
      geminiDir: root,
      ...(appDataDir && appDataDir !== DEFAULT_APP_DATA_DIR ? { appDataDir } : {}),
      agent: BRIDGE_AGENT_NAME,
      permissionPreset: 'danger-full-access',
      ...(spawnChild ? { spawnChild } : {}),
      onUpdate: () => {},
    })
    const hello = await conn.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { compaction: {} } },
      clientInfo: { name: 'agy2dsh', version: AGY2DSH_VERSION },
    }, STARTUP_TIMEOUT_MS)
    signal?.throwIfAborted()
    if (!supportsImport(hello)) {
      throw stageFailure(Object.assign(
        new Error('AGY ACP server did not advertise SQLite session/load support'),
        { code: SQLITE_SCHEMA_INCOMPATIBLE, agyVersion: version },
      ), { agyVersion: version, fallbackStage: 'schema' })
    }
    const fresh = beforeSessionCreation({ geminiDir: root, appDataDir })
    const created = await conn.request('session/new', { cwd, mcpServers: [] }, STARTUP_TIMEOUT_MS)
    const sessionId = created?.sessionId
    if (!sessionId || !fresh(sessionId)) {
      throw Object.assign(new Error('AGY SQLite self-check did not create a fresh empty seed session'), {
        code: 'AGY_SQLITE_CHECK_FAILED',
        stage: 'schema',
        agyVersion: version,
      })
    }
    ownedSeedId = sessionId
    try { await conn.request('session/close', { sessionId }, 10_000) } catch { /* cleanup below */ }
    readConversationRows({ geminiDir: root, appDataDir, nativeId: sessionId, agyVersion: version }, db => {
      verifyWorkspace(db, { cwd, agent: BRIDGE_AGENT_NAME, agyVersion: version })
    })
    return { version, path: bin, sessionId, cwd }
  } catch (error) {
    if (SQLITE_INCOMPATIBLE_CODES.has(error?.code)) {
      throw stageFailure(error, { agyVersion: version, fallbackStage: sqliteStageForCode(error.code) ?? 'schema' })
    }
    throw error
  } finally {
    if (conn) {
      try { await conn.shutdown?.() } catch {
        try { conn.close?.() } catch { /* ignore */ }
      }
    }
    if (ownedSeedId) await deleteStore(root, ownedSeedId, appDataDir).catch(() => {})
    await fs.rm(seedCwd, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Default production ACP transport for `AgyBridgeHost`.
 *
 * Channel selection (`mcpChannelMode`):
 *   - AGY >= 1.5.26 (`unified`): ONE ACP `session/new` & `session/load` stdio MCP
 *     server (`dsh-tools` via `mcp-stdio-relay.mjs`) using native per-tool
 *     `_meta["antigravity/alwaysLoad"]: true` for eager tools and AGY's default lazy
 *     loading (`read_resource` + `call_mcp_tool`) for deferred tools. Requires NO
 *     `--ide-mcp-port` and NO `nc` (netcat) on PATH.
 *   - AGY < 1.5.26 (`dual` fallback): legacy 1.5.25 dual-channel bridge combining
 *     `--ide-mcp-port` (`ide-tools`, eager) and ACP stdio `dsh-deferred` (lazy).
 *
 * Both modes support live `notifications/tools/list_changed` on the same ACP PID.
 */
export async function startDefaultBridgeTransport({
  executable,
  autoInstall = false,
  geminiDir,
  appDataDir,
  cwd,
  tools = [],
  eagerTools,
  lazyTools = [],
  progressiveDisclosure = 'native',
  mcpChannelMode = 'auto',
  turnTimeoutMs = 0,
  guardPrefix,
  nativeCheckpointPolicy,
  permissionPreset = 'danger-full-access',
  sandbox,
  nativeInvocationHooks = false,
  prepareWorker,
  signal,
  onCall,
  onUpdate,
  connect = openAgyAcp,
}) {
  if (permissionPreset === 'read-only' && sandbox?.enabled !== true) {
    throw Object.assign(new Error('agy-sandbox-unavailable: read-only requires enabled bubblewrap confinement'), {
      code: 'agy-sandbox-unavailable',
      status: 503,
    })
  }
  const runtime = prepareWorker ? await prepareWorker(signal) : undefined
  const bin = runtime?.path ?? await resolveAgyBinary({ executable, autoInstall })
  const effectiveGuardPrefix = typeof guardPrefix === 'boolean'
    ? guardPrefix
    : nativeCheckpointPolicy !== undefined ? nativeCheckpointPolicy !== 'keep-agy' : false
  signal?.throwIfAborted()
  const effectiveGeminiDir = geminiDir || defaultGeminiDir()
  await ensureBridgeAgentDefinition(effectiveGeminiDir)
  signal?.throwIfAborted()

  const useSandbox = Boolean(sandbox?.enabled === true && permissionPreset && permissionPreset !== 'danger-full-access')
  const effectivePermissionPreset = useSandbox ? permissionPreset : 'danger-full-access'
  let hooks = null
  if (nativeInvocationHooks === true && !useSandbox) {
    hooks = await openInvocationHooks({ geminiDir: effectiveGeminiDir })
    if (signal?.aborted) {
      await hooks.close().catch(() => {})
      signal.throwIfAborted()
    }
  }

  const initialEager = Array.isArray(eagerTools) ? eagerTools : tools
  const initialLazy = progressiveDisclosure === 'native' && Array.isArray(lazyTools) ? lazyTools : []
  const hasAnyTools = initialEager.length > 0 || initialLazy.length > 0

  const agyVersion = readBinaryVersion(bin)
  const resolvedChannelMode =
    mcpChannelMode === 'unified'
      ? 'unified'
      : mcpChannelMode === 'dual'
        ? 'dual'
        : supportsNativePerToolMcpEagerness(agyVersion)
          ? 'unified'
          : 'dual'

  let unifiedBridge = null
  let eagerBridge = null
  let lazyBridge = null
  let closeConn = null

  if (resolvedChannelMode === 'unified') {
    try {
      if (hasAnyTools) {
        unifiedBridge = new McpBridge(
          toUnifiedMcpTools(initialEager, initialLazy),
          onCall,
          undefined,
          {
            serverName: UNIFIED_MCP_SERVER_NAME,
            exposeResources: true,
            allowMultipleConnections: true,
          },
        )
        await unifiedBridge.listen()
      }
    } catch (err) {
      unifiedBridge?.close()
      throw err
    }
  } else {
    const hasNc = Boolean(findOnPath('nc'))
    if (initialEager.length > 0 && !hasNc) {
      throw new Error('Antigravity dual mode needs `nc` (netcat) on PATH for its --ide-mcp-port tool bridge')
    }
    try {
      if (initialEager.length > 0 || (hasAnyTools && hasNc)) {
        eagerBridge = new McpBridge(initialEager, onCall, () => closeConn?.(), {
          serverName: 'ide-tools',
        })
        await eagerBridge.listen()
      }
      if (progressiveDisclosure === 'native' && hasAnyTools) {
        lazyBridge = new McpBridge(initialLazy, onCall, undefined, {
          serverName: LAZY_MCP_SERVER_NAME,
          exposeResources: true,
          allowMultipleConnections: true,
        })
        await lazyBridge.listen()
      }
    } catch (err) {
      eagerBridge?.close()
      lazyBridge?.close()
      throw err
    }
  }

  const sessionMcpServers = unifiedBridge
    ? [
        {
          name: UNIFIED_MCP_SERVER_NAME,
          command: process.execPath,
          args: [MCP_STDIO_RELAY_SCRIPT, String(unifiedBridge.port)],
          env: nodeRuntimeEnv(),
        },
      ]
    : lazyBridge
      ? [
          {
            name: LAZY_MCP_SERVER_NAME,
            command: process.execPath,
            args: [MCP_STDIO_RELAY_SCRIPT, String(lazyBridge.port)],
            env: nodeRuntimeEnv(),
          },
        ]
      : []

  let conn
  try {
    conn = connect({
      executable: bin,
      guardPrefix: effectiveGuardPrefix,
      cwd,
      geminiDir: hooks?.geminiDir || effectiveGeminiDir,
      ...(appDataDir && appDataDir !== DEFAULT_APP_DATA_DIR ? { appDataDir } : {}),
      agent: BRIDGE_AGENT_NAME,
      // Bridge agent has `tools: []` so AGY itself executes ZERO local tools;
      // all tools execute in DSH under DSH's own permission & approval policies.
      // When Linux bubblewrap confinement is explicitly enabled in host config,
      // honor the configured non-full permissionPreset and sandbox mount bounds.
      permissionPreset: effectivePermissionPreset,
      ...(useSandbox ? { sandbox } : {}),
      ideMcpPort: eagerBridge ? eagerBridge.port : undefined,
      ...(hooks?.path ? { extraEnv: { AGY2DSH_INVOCATION: hooks.path } } : {}),
      onUpdate: (params) => onUpdate({ sessionId: params?.sessionId, update: params?.update }),
      onRequest: (msg) => {
        if (msg.method !== 'session/request_permission') return false
        // ACP's callback is an acknowledgement that we already wrote a reply,
        // not the reply itself. Native tools never run in this DSH bridge;
        // their permissions must not be confused with the DSH MCP tools below.
        conn.respond(msg.id, { outcome: { outcome: 'cancelled' } })
        return true
      },
    })
  } catch (err) {
    unifiedBridge?.close()
    eagerBridge?.close()
    lazyBridge?.close()
    await hooks?.close().catch(() => {})
    throw err
  }

  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    unifiedBridge?.close()
    eagerBridge?.close()
    lazyBridge?.close()
    void hooks?.close().catch(() => {})
    conn.close()
  }
  closeConn = close

  const updateTools = async ({
    eagerTools: nextEager = [],
    lazyTools: nextLazy = [],
    eagerChanged = false,
    lazyChanged = false,
    timeoutMs = LIST_CHANGED_TIMEOUT_MS,
  }) => {
    if (closed) return { refreshed: false }
    if (resolvedChannelMode === 'unified') {
      if (!unifiedBridge) return { refreshed: false }
      const merged = toUnifiedMcpTools(nextEager, nextLazy)
      if (unifiedBridge.connected) {
        const r = await unifiedBridge.updateTools(merged, { waitForRefreshMs: timeoutMs })
        if (!r.refreshed) return { refreshed: false }
      } else {
        await unifiedBridge.updateTools(merged, { waitForRefreshMs: 0 })
      }
      return { refreshed: true }
    }
    if (eagerChanged) {
      if (!eagerBridge) return { refreshed: false }
      const r = await eagerBridge.updateTools(nextEager, { waitForRefreshMs: timeoutMs })
      if (!r.refreshed) return { refreshed: false }
    }
    if (lazyChanged) {
      if (!lazyBridge) return { refreshed: false }
      if (lazyBridge.connected) {
        const r = await lazyBridge.updateTools(nextLazy, { waitForRefreshMs: timeoutMs })
        if (!r.refreshed) return { refreshed: false }
      } else {
        await lazyBridge.updateTools(nextLazy, { waitForRefreshMs: 0 })
      }
    }
    return { refreshed: true }
  }

  const promptTimeout = Number.isFinite(turnTimeoutMs) && turnTimeoutMs > 0 ? turnTimeoutMs : null
  const connection = {
    initialize: (params) => conn.request('initialize', params, STARTUP_TIMEOUT_MS),
    newSession: (params) => conn.request('session/new', params, STARTUP_TIMEOUT_MS),
    loadSession: (params) => conn.request('session/load', params, STARTUP_TIMEOUT_MS),
    closeSession: (params) => conn.request('session/close', params, 10_000),
    setSessionConfigOption: (params) => conn.request('session/set_config_option', params, 15_000),
    // Normal prompt turns have no default idle/total timeout; finite protocol boundaries
    // remain enforced on initialize/new/load/close/set_config_option, MCP 165s hold limit, and cancel.
    prompt: (params) => conn.request('session/prompt', params, promptTimeout, { resetOnActivity: promptTimeout !== null }),
    cancel: (params) => {
      conn.notify('session/cancel', params)
      return Promise.resolve()
    },
  }

  const exited = conn.finished.then((r) => r?.code ?? 0)
  return {
    connection,
    requireImport: Boolean(prepareWorker),
    agyVersion,
    exited,
    close,
    pid: conn.pid,
    mcpChannelMode: resolvedChannelMode,
    lazyServerName: resolvedChannelMode === 'unified' ? UNIFIED_MCP_SERVER_NAME : LAZY_MCP_SERVER_NAME,
    sessionMcpServers,
    hasUnifiedBridge: Boolean(unifiedBridge),
    hasEagerBridge: Boolean(unifiedBridge || eagerBridge),
    hasLazyBridge: Boolean(unifiedBridge || lazyBridge),
    updateTools,
  }
}

/**
 * Helper mapping sequential ACP chunks into DSH `StreamChunk` blocks.
 */
class DshStepEmitter {
  constructor(queue, { provider, model, onUsage }) {
    this.queue = queue
    this.provider = provider
    this.model = model
    this.onUsage = onUsage
    this.blocks = []
    this.textIndex = undefined
    this.reasoningIndex = undefined
    this.usageData = undefined
    this.finished = false
  }

  get done() {
    return this.finished
  }

  text(delta) {
    if (!delta || this.finished) return
    this.#endReasoning()
    if (this.textIndex === undefined) {
      this.textIndex = this.blocks.length
      this.blocks.push({ type: 'text', text: '' })
      this.queue.push({ type: 'block-start', index: this.textIndex, blockType: 'text' })
    }
    this.blocks[this.textIndex].text += delta
    this.queue.push({ type: 'text-delta', index: this.textIndex, text: delta })
  }

  reasoning(delta) {
    if (!delta || this.finished) return
    this.#endText()
    if (this.reasoningIndex === undefined) {
      this.reasoningIndex = this.blocks.length
      this.blocks.push({ type: 'reasoning', text: '' })
      this.queue.push({ type: 'block-start', index: this.reasoningIndex, blockType: 'reasoning' })
    }
    this.blocks[this.reasoningIndex].text += delta
    this.queue.push({ type: 'reasoning-delta', index: this.reasoningIndex, text: delta })
  }

  toolCall(call) {
    if (this.finished) return
    this.#endText()
    this.#endReasoning()
    const index = this.blocks.length
    const argsJson = JSON.stringify(call.arguments ?? {})
    const block = {
      type: 'tool-call',
      id: call.id,
      name: call.name,
      arguments: argsJson,
    }
    this.blocks.push(block)
    this.queue.push({ type: 'block-start', index, blockType: 'tool-call' })
    this.queue.push({
      type: 'tool-call-delta',
      index,
      id: call.id,
      name: call.name,
      argumentsDelta: argsJson,
    })
    this.queue.push({ type: 'block-end', index, block })
  }

  usage(turnUsage) {
    if (this.finished || !turnUsage) return
    const count = (...values) => {
      for (const value of values) {
        if (value === undefined || value === null) continue
        const n = Number(value)
        return Number.isFinite(n) && n >= 0 ? n : 0
      }
      return 0
    }
    const rawInput = count(turnUsage.inputTokens, turnUsage.input_tokens)
    const outputTokens = count(turnUsage.outputTokens, turnUsage.output_tokens)
    const cacheReadTokens = count(
      turnUsage.cachedReadTokens, turnUsage.cacheReadTokens,
      turnUsage.cached_read_tokens, turnUsage.cache_read_tokens,
    )
    const cacheWriteTokens = count(
      turnUsage.cachedWriteTokens, turnUsage.cacheWriteTokens,
      turnUsage.cached_write_tokens, turnUsage.cache_write_tokens,
    )
    const reasoningTokens = count(
      turnUsage.thoughtTokens, turnUsage.reasoningTokens,
      turnUsage.thought_tokens, turnUsage.reasoning_tokens,
    )
    const reportedTotal = count(turnUsage.totalTokens, turnUsage.total_tokens)
    let inputTokens = rawInput
    if (
      !turnUsage.preSplit &&
      cacheReadTokens > 0 &&
      rawInput >= cacheReadTokens &&
      reportedTotal > 0 &&
      Math.abs(reportedTotal - (rawInput + outputTokens + reasoningTokens)) <=
        Math.abs(reportedTotal - (rawInput + cacheReadTokens + outputTokens + reasoningTokens))
    ) {
      inputTokens = Math.max(0, rawInput - cacheReadTokens - cacheWriteTokens)
    }
    const totalTokens = reportedTotal > 0
      ? reportedTotal
      : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
    if (
      inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 &&
      cacheWriteTokens === 0 && reasoningTokens === 0 && totalTokens === 0
    ) return
    this.usageData = {
      inputTokens,
      outputTokens,
      totalTokens,
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    }
    this.onUsage?.(this.usageData)
  }

  assembledMessage(replayEnvelope) {
    return {
      role: 'assistant',
      content: this.blocks.map((b) => ({ ...b })),
      source: {
        kind: 'model',
        provider: this.provider,
        model: this.model,
        ...(replayEnvelope ? { replayState: replayEnvelope } : {}),
      },
    }
  }

  finish(kind, replayPayload) {
    if (this.finished) return
    this.finished = true
    this.#endText()
    this.#endReasoning()
    if (this.usageData) {
      this.queue.push({ type: 'usage', usage: this.usageData })
    }
    const replayEnvelope = replayPayload ? { response: replayPayload } : undefined
    this.queue.push({
      type: 'finish',
      reason: { kind },
      ...(replayEnvelope ? { replayState: replayEnvelope } : {}),
    })
    this.queue.end()
  }

  fail(failure, aborted = false) {
    if (this.finished) return
    this.finished = true
    this.#endText()
    this.#endReasoning()
    if (this.usageData) {
      this.queue.push({ type: 'usage', usage: this.usageData })
    }
    this.queue.push({
      type: 'finish',
      reason: aborted ? { kind: 'aborted', failure } : { kind: 'error', failure },
    })
    this.queue.end()
  }

  #endText() {
    if (this.textIndex === undefined) return
    const block = this.blocks[this.textIndex]
    if (block?.type === 'text') {
      this.queue.push({ type: 'block-end', index: this.textIndex, block: { ...block } })
    }
    this.textIndex = undefined
  }

  #endReasoning() {
    if (this.reasoningIndex === undefined) return
    const block = this.blocks[this.reasoningIndex]
    if (block?.type === 'reasoning') {
      this.queue.push({ type: 'block-end', index: this.reasoningIndex, block: { ...block } })
    }
    this.reasoningIndex = undefined
  }
}

export class AgyBridgeHost {
  #geminiDir
  #appDataDir
  #options
  #ownedConversations = new Set()
  #retained = new Set()
  #stateRevision
  #contextDirty = false
  #exitFailed = false
  #exits = new Set()
  #process = undefined
  #conversation = undefined
  #ledger = undefined
  #pending = undefined
  #collecting = undefined
  #lateBatch = []
  #deferredRebuild = false
  #step = undefined
  #turn = undefined
  #turns = new Set()
  #loading = undefined
  #idleStop = undefined
  #spillDir = undefined
  #contextTokens = 0
  #contextWindow = undefined
  #localMaxContextTokens = undefined
  #localMaxByModel = new Map()
  #held = undefined
  #announced = new Map()
  #announcementWaiters = new Set()
  #processStarts = 0
  #listChangedRefreshes = 0
  #checkpointFailures = new Set()
  #lastCacheReadTokens
  #turnAttribution

  constructor({
    geminiDir,
    appDataDir = DEFAULT_APP_DATA_DIR,
    executable,
    autoInstall = false,
    progressiveDisclosure = 'native',
    mcpChannelMode = 'auto',
    turnTimeoutMs = 0,
    nativeCheckpointPolicy = 'ask',
    permissionPreset = 'danger-full-access',
    sandbox,
    nativeInvocationHooks = false,
    prepareWorker,
    onModelContextWindow,
    onLocalMaxContextTokens,
    resolveLocalMaxContextTokens,
    onNativeCheckpoint,
    onWarn,
    onCacheLog,
    stateStore,
    onCheckpointError,
    spillDir,
    startTransport,
    resolveImage,
    holdLimitMs = HOLD_LIMIT_MS,
    cancelTimeoutMs = CANCEL_TIMEOUT_MS,
    announcementTimeoutMs = ANNOUNCEMENT_TIMEOUT_MS,
    startupTimeoutMs = STARTUP_TIMEOUT_MS,
    idleStopMs = IDLE_STOP_MS,
    toolBatchWindowMs = TOOL_BATCH_WINDOW_MS,
    toolBatchMaxWaitMs = TOOL_BATCH_MAX_WAIT_MS,
    schedule = scheduleTimer,
    readCheckpoint = readConversationCheckpoint,
    readBoundary = readNativeBoundary,
    forkStore = forkConversation,
    deleteStore = deleteConversation,
  } = {}) {
    this.#geminiDir = geminiDir || defaultGeminiDir()
    this.#appDataDir = appDataDir
    this.#options = {
      executable,
      autoInstall,
      progressiveDisclosure: progressiveDisclosure === 'fallback' ? 'fallback' : 'native',
      mcpChannelMode: ['auto', 'unified', 'dual'].includes(mcpChannelMode) ? mcpChannelMode : 'auto',
      turnTimeoutMs: Number.isFinite(turnTimeoutMs) && turnTimeoutMs > 0 ? turnTimeoutMs : 0,
      nativeCheckpointPolicy: ['ask', 'dsh-recompact', 'keep-agy'].includes(nativeCheckpointPolicy)
        ? nativeCheckpointPolicy
        : 'ask',
      permissionPreset,
      sandbox,
      nativeInvocationHooks: nativeInvocationHooks === true,
      prepareWorker,
      stateStore,
      onModelContextWindow: typeof onModelContextWindow === 'function' ? onModelContextWindow : undefined,
      onLocalMaxContextTokens: typeof onLocalMaxContextTokens === 'function' ? onLocalMaxContextTokens : undefined,
      resolveLocalMaxContextTokens: typeof resolveLocalMaxContextTokens === 'function' ? resolveLocalMaxContextTokens : undefined,
      onNativeCheckpoint: typeof onNativeCheckpoint === 'function' ? onNativeCheckpoint : undefined,
      onWarn: typeof onWarn === 'function' ? onWarn : undefined,
      onCacheLog: typeof onCacheLog === 'function' ? onCacheLog : undefined,
      onCheckpointError: typeof onCheckpointError === 'function' ? onCheckpointError : undefined,
      spillDir: typeof spillDir === 'string' && spillDir.trim() ? spillDir.trim() : undefined,
      startTransport: startTransport ?? startDefaultBridgeTransport,
      resolveImage,
      holdLimitMs,
      cancelTimeoutMs,
      announcementTimeoutMs,
      startupTimeoutMs,
      idleStopMs,
      toolBatchWindowMs: Number.isFinite(toolBatchWindowMs) && toolBatchWindowMs >= 0 ? toolBatchWindowMs : TOOL_BATCH_WINDOW_MS,
      toolBatchMaxWaitMs: Number.isFinite(toolBatchMaxWaitMs) && toolBatchMaxWaitMs >= 0 ? toolBatchMaxWaitMs : TOOL_BATCH_MAX_WAIT_MS,
      schedule,
      readCheckpoint,
      readBoundary,
      forkStore,
      deleteStore,
    }
    if (holdLimitMs <= 0 || cancelTimeoutMs <= 0 || holdLimitMs + cancelTimeoutMs >= 180_000) {
      throw new Error('Antigravity CLI hold + cancel timeout must stay below the 180s MCP deadline')
    }
  }

  get conversationId() {
    return this.#conversation?.id
  }

  get hasPendingTurn() {
    return this.#turn !== undefined || this.#pending !== undefined || this.#collecting !== undefined || this.#step !== undefined
  }

  get processStarts() {
    return this.#processStarts
  }

  get listChangedRefreshes() {
    return this.#listChangedRefreshes
  }

  get processPid() {
    return this.#process?.pid
  }

  get progressiveMode() {
    return this.#options.progressiveDisclosure
  }

  get mcpChannelMode() {
    return this.#process?.mcpChannelMode ?? this.#options.mcpChannelMode
  }

  get contextWindow() {
    return this.#contextWindow
  }

  get localMaxContextTokens() {
    return this.#localMaxContextTokens
  }

  get spillDir() {
    return this.#spillDir
  }

  #agyVersion() {
    return this.#process?.agyVersion ?? this.#process?.agentInfo?.version ?? 'unknown'
  }

  #logCacheAttribution(event, detail = {}) {
    const payload = {
      event,
      ...detail,
      agyVersion: this.#agyVersion(),
    }
    try { this.#options.onCacheLog?.(payload) } catch { /* diagnostics must not break a turn */ }
    try {
      this.#options.onWarn?.(`agy2dsh cache: ${JSON.stringify(payload)}`)
    } catch { /* diagnostics must not break a turn */ }
    return payload
  }

  #observeCacheUsage(usage) {
    const current = Number.isFinite(usage?.cacheReadTokens) && usage.cacheReadTokens > 0
      ? usage.cacheReadTokens
      : 0
    const previous = this.#lastCacheReadTokens
    if (previous !== undefined && previous >= CACHE_DROP_MIN_PREVIOUS_TOKENS &&
        current <= previous * CACHE_DROP_RATIO) {
      const attribution = this.#turnAttribution ?? {}
      this.#logCacheAttribution('cache_drop', {
        reason: attribution.reason ?? 'cache_prefix_changed',
        ...(attribution.firstDiffOffset !== undefined ? { firstDiffOffset: attribution.firstDiffOffset } : {}),
        ...(attribution.firstDiffByteOffset !== undefined ? { firstDiffByteOffset: attribution.firstDiffByteOffset } : {}),
        ...(attribution.planKind ? { planKind: attribution.planKind } : {}),
        previousCacheReadTokens: previous,
        cacheReadTokens: current,
        dropTokens: previous - current,
        dropRatio: Number(((previous - current) / previous).toFixed(4)),
        ...(this.#conversation?.id ? { conversationId: this.#conversation.id } : {}),
      })
    }
    this.#lastCacheReadTokens = current
  }

  #reportStageFailure(error, phase = 'turn') {
    try {
      this.#options.onWarn?.(`agy2dsh: ${error?.message ?? error} (phase=${phase})`)
    } catch { /* diagnostics must not break a turn */ }
  }

  #resolveLocalMax(modelId) {
    const key = typeof modelId === 'string' && modelId ? modelId : undefined
    if (key) {
      const local = this.#localMaxByModel.get(key)
      if (Number.isSafeInteger(local) && local > 0) return local
      const fromCatalog = this.#options.resolveLocalMaxContextTokens?.(key)
      if (Number.isSafeInteger(fromCatalog) && fromCatalog > 0) return fromCatalog
      const fromStore = this.#options.stateStore?.getModelLocalMax?.(key)
      if (Number.isSafeInteger(fromStore) && fromStore > 0) return fromStore
      return defaultLocalMaxContextTokens(key)
    }
    return Number.isSafeInteger(this.#localMaxContextTokens) && this.#localMaxContextTokens > 0
      ? this.#localMaxContextTokens
      : undefined
  }

  async #resolveNativeCheckpointDecision(conversationId, boundary, modelId, step) {
    if (typeof this.#options.onNativeCheckpoint !== 'function') return 'dsh-recompact'
    try {
      const decision = await this.#options.onNativeCheckpoint({
        conversationId,
        boundary,
        model: modelId ?? this.#conversation?.model,
        sessionId: step?.sessionId,
        signal: step?.controller?.signal,
      })
      return decision === 'keep-agy' ? 'keep-agy' : 'dsh-recompact'
    } catch {
      return 'dsh-recompact'
    }
  }

  #nativeCheckpointRecompactError() {
    return Object.assign(
      new Error('AGY native auto-checkpoint triggered; retrying with DSH compaction.'),
      { dshCode: 'CONTEXT_WINDOW_EXCEEDED', code: 'AGY_NATIVE_CHECKPOINT_RECOMPACT' },
    )
  }

  /**
   * Record an individually completed DSH tool result while a parallel batch is
   * still parked on DSH. If the 165s `holdLimitMs` fires before slower sibling
   * tools finish, already-completed results are delivered immediately to AGY
   * and only unfinished slow siblings are detached.
   */
  observeToolResult(toolMessage) {
    if (!toolMessage || toolMessage.role !== 'tool') return false
    const pending = this.#pending
    if (!pending || pending.state !== 'parked') return false
    const callId = String(toolMessage.toolCallId ?? toolMessage.source?.callId ?? '')
    if (!callId) return false
    const item = pending.byId.get(callId)
    if (!item || item.settled || item.earlyResult) return false
    item.earlyResult = toolMessage
    return true
  }

  #ensureSpillDir() {
    if (this.#spillDir) return this.#spillDir
    this.#spillDir = this.#options.spillDir
      ? this.#options.spillDir
      : mkdtempSync(path.join(tmpdir(), 'dsh-spill-agy2dsh-'))
    return this.#spillDir
  }

  async #spillLargeTextToolResult(toolMessage, blocks, allMessages, fallbackToolName) {
    const callId = String(toolMessage.toolCallId ?? toolMessage.source?.callId ?? '')
    const toolName = toolMessage.toolName || fallbackToolName || findToolName(allMessages, callId)
    const isError = Boolean(toolMessage.isError)
    const fullText = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
    const dir = this.#ensureSpillDir()
    const saved = await spillToolTextToFile({ dir, toolName, text: fullText })
    const previewText = formatSpilledToolPreview({
      text: fullText,
      path: saved.path,
      totalBytes: saved.totalBytes,
      totalLines: saved.totalLines,
      maxBytes: MCP_INLINE_TEXT_BYTES,
    })
    return {
      mcp: { content: [{ type: 'text', text: previewText }], isError },
      prompt: [],
      spilled: saved,
    }
  }

  #bridgeToolNamePrefix() {
    return this.#process?.mcpChannelMode === 'dual'
      ? 'mcp_ide-tools_'
      : `mcp_${UNIFIED_MCP_SERVER_NAME}_`
  }

  #inspectBoundary(conversationId, modelId) {
    if (!conversationId || typeof this.#options.readBoundary !== 'function') return undefined
    try {
      const boundary = this.#options.readBoundary({
        ...this.#profile(),
        nativeId: conversationId,
        agyVersion: this.#agyVersion(),
      })
      if (Number.isSafeInteger(boundary?.maxContextTokens) && boundary.maxContextTokens > 0) {
        this.#localMaxContextTokens = boundary.maxContextTokens
        const targetModel = modelId ?? this.#conversation?.model
        if (targetModel) this.#localMaxByModel.set(targetModel, boundary.maxContextTokens)
        try {
          this.#options.onLocalMaxContextTokens?.(targetModel, boundary.maxContextTokens)
        } catch { /* ignore observer errors */ }
      }
      return boundary
    } catch (error) {
      if (SQLITE_INCOMPATIBLE_CODES.has(error?.code)) {
        const staged = stageFailure(error, { agyVersion: this.#agyVersion() })
        this.#reportStageFailure(staged, 'read_boundary')
        throw staged
      }
      return undefined
    }
  }

  #initialGeneration(conversationId, modelId) {
    const boundary = this.#inspectBoundary(conversationId, modelId)
    return Number.isSafeInteger(boundary?.generation) ? boundary.generation : -1
  }

  #resolveStepUsage(conversationId, { responseUsage, hadToolCalls = false, final = false } = {}) {
    let boundary = this.#inspectBoundary(conversationId, this.#conversation?.model)
    const prevGen = this.#conversation?.id === conversationId
      ? (this.#conversation.lastGeneration ?? -1)
      : -1
    const hasFreshUsage = (candidate) =>
      Boolean(candidate && Number.isSafeInteger(candidate.generation) && candidate.generation > prevGen && candidate.usage)
    if (!hasFreshUsage(boundary)) {
      // Brief synchronous re-read in case SQLite WAL just flushed the completed generation.
      const retryBoundary = this.#inspectBoundary(conversationId, this.#conversation?.model)
      if (hasFreshUsage(retryBoundary)) boundary = retryBoundary
    }
    if (hasFreshUsage(boundary)) {
      if (this.#conversation?.id === conversationId) {
        this.#conversation.lastGeneration = boundary.generation
        this.#conversation.rebuilt = false
        this.#conversation.estimatedContextTokens = boundary.usage.total
      }
      return {
        boundary,
        turnUsage: {
          preSplit: true,
          inputTokens: boundary.usage.input,
          outputTokens: boundary.usage.output,
          cacheReadTokens: boundary.usage.cacheRead,
          ...(boundary.usage.cacheWrite > 0 ? { cacheWriteTokens: boundary.usage.cacheWrite } : {}),
          ...(boundary.usage.reasoning > 0 ? { reasoningTokens: boundary.usage.reasoning } : {}),
          totalTokens: boundary.usage.total,
        },
      }
    }
    // Context occupancy is never billed as incremental input tokens. Without a
    // fresh SQLite generation there is no authoritative per-step usage; only a
    // final single-step turn (or a turn where no context occupancy was ever
    // observed) may trust its own ACP response usage. Multi-step tool turns
    // report cumulative usage there, which would double count.
    const contextObserved = this.#contextTokens > 0 ||
      (this.#conversation?.id === conversationId && this.#conversation.rebuilt &&
        (this.#conversation.estimatedContextTokens ?? 0) > 0)
    if (final && responseUsage && (!hadToolCalls || !contextObserved)) {
      return { boundary, turnUsage: responseUsage }
    }
    return { boundary, turnUsage: undefined }
  }

  /** Stream one DSH `LlmAdapter.stream(options)` step as canonical `StreamChunk`s. */
  stream(options, { cwd = process.cwd(), resolveImage, handoff } = {}) {
    const queue = createAsyncQueue()
    const emitter = new DshStepEmitter(queue, {
      provider: options.provider,
      model: options.model,
      onUsage: (usage) => this.#observeCacheUsage(usage),
    })
    void this.#runStep(options, { cwd, resolveImage: resolveImage ?? this.#options.resolveImage, handoff }, emitter).catch(
      (err) => {
        const aborted = Boolean(options?.signal?.aborted)
        const failure = classifyDshFailure(err, { geminiDir: this.#geminiDir })
        emitter.fail(failure, aborted || failure.code === 'ABORTED')
      },
    )
    return queue
  }

  async #runStep(options, { cwd, resolveImage, handoff }, emitter) {
    if (this.#step) {
      throw new Error('Antigravity CLI bridge is already running a request for this session')
    }
    this.#cancelIdleStop()

    // Ignore restore plans even from older callers. A stored checkpoint does
    // not prove that its effective serialized prefix matches this selection.
    const selection = planCompactionHandoff(options)
    const { system: composed, messages } = splitSystemAndConversation(selection ?? options)
    // Unconditionally strip Web-only `@deepseek-ai/dsh-harness-dev-context` at the AGY request boundary.
    const sanitizedSystem = stripHarnessDevContext(composed, { onWarn: this.#options.onWarn })
    const system = withAgyIdentity(sanitizedSystem, {
      provider: options.provider,
      model: options.model,
      enabled: !selection && options.agyIdentity === true,
    })
    const step = {
      emitter,
      messages,
      summaryOnly: !!selection,
      assertCurrent: selection && handoff?.assertCurrent,
      done: deferred(),
      interrupted: deferred(),
      controller: new AbortController(),
      aborted: false,
    }
    this.#step = step
    let beforeRetirement = true
    const unpublishedSpills = new Set()
    let cleaningSpills = false

    const onAbort = () => {
      step.aborted = true
      this.#fail(new Error('Request was aborted'))
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      if (options.signal?.aborted) onAbort()
      step.controller.signal.throwIfAborted()
      step.assertCurrent?.()
      if (options.sessionId && !options.purpose && this.#options.stateStore) {
        step.sessionId = options.sessionId
        step.saved = this.#options.stateStore.get(step.sessionId)
        const revision = step.saved?.revision ?? 0
        this.#stateRevision ??= revision
        if (this.#stateRevision !== revision) {
          throw Object.assign(new Error('AGY session changed. Reopen the session before retrying.'), { code: 'AGY_STATE_CONFLICT' })
        }
        this.#contextDirty ||= step.saved?.bridgeContextDirty === true
        retainReplayHistory(this.#options.stateStore, step.sessionId, messages, this.#profile(), this.#retained)
      }

      const progressiveMode = this.#options.progressiveDisclosure
      const { eagerTools, lazyTools, allTools } = partitionMcpTools(options.tools, {
        progressiveDisclosure: progressiveMode,
      })
      const eagerKey = stableStringify(eagerTools)
      const lazyKey = stableStringify(lazyTools)
      const toolsKey = stableStringify({ eagerTools, lazyTools })
      const buildEffectiveSystem = (lazyServerName) => {
        const deferredPrompt = !step.summaryOnly && progressiveMode === 'native'
          ? formatDeferredMcpPromptSection(lazyTools, lazyServerName)
          : ''
        return deferredPrompt
          ? (system ? `${system}\n\n${deferredPrompt}` : deferredPrompt)
          : system
      }

      const agy = this.#process
      const oldToolsKey = agy?.toolsKey
      const oldSystemKey = this.#conversation?.systemKey
      let processMoves = !agy || agy.cwd !== cwd
      let toolsRefreshedInPlace = false
      const toolsChanged = Boolean(agy && agy.toolsKey !== toolsKey)

      if (!processMoves && toolsChanged) {
        const eagerChanged = agy.eagerKey !== eagerKey
        const lazyChanged = agy.lazyKey !== lazyKey
        const canInPlace =
          typeof agy.updateTools === 'function' &&
          (!eagerChanged || agy.hasEagerBridge) &&
          (!lazyChanged || agy.hasLazyBridge)
        if (canInPlace) {
          let refreshed = false
          try {
            const res = await this.#setup(
              agy.updateTools({
                eagerTools,
                lazyTools,
                eagerChanged,
                lazyChanged,
                timeoutMs: LIST_CHANGED_TIMEOUT_MS,
              }),
            )
            refreshed = res?.refreshed === true
          } catch {
            refreshed = false
          }
          if (refreshed) {
            toolsRefreshedInPlace = true
            this.#listChangedRefreshes += 1
            agy.tools = new Map(allTools.map((t) => [t.name, t]))
            agy.toolsKey = toolsKey
            agy.eagerKey = eagerKey
            agy.lazyKey = lazyKey
          } else {
            processMoves = true
          }
        } else {
          processMoves = true
        }
      }

      let effectiveSystem = buildEffectiveSystem(this.#process?.lazyServerName ?? LAZY_MCP_SERVER_NAME)
      let systemKey = effectiveSystem
      let systemChange = systemDiff(this.#conversation?.systemKey, systemKey)
      const previousConversationId = this.#conversation?.id

      // Dynamically observe local serializer budget from SQLite (never hardcode 256K/512K).
      const liveBoundary = this.#conversation?.id
        ? this.#inspectBoundary(this.#conversation.id, this.#conversation.model ?? options.model)
        : undefined
      if (this.#conversation && !this.#conversation.acceptedCheckpoint &&
          step.saved?.bridgeAcceptedCheckpoint?.conversationId === this.#conversation.id) {
        this.#conversation.acceptedCheckpoint = step.saved.bridgeAcceptedCheckpoint
      }

      let planReason
      let plan
      if (selection) {
        plan = selection.plan
        planReason = 'compaction'
      } else if (this.#contextDirty) {
        plan = { kind: 'fresh', replay: messages }
        planReason = 'compaction'
      } else {
        plan = planTurn(messages, this.#ledger)
        if (plan.kind === 'restore') planReason = 'fork'
        else if (plan.kind === 'fresh') {
          if (!this.#process) planReason = 'process_restart'
          else if (!this.#conversation) planReason = 'process_restart'
          else if (processMoves) planReason = toolsChanged ? 'tools_changed' : 'process_restart'
          else if (systemChange) planReason = 'system_changed'
          else if (toolsChanged || toolsRefreshedInPlace) planReason = 'tools_changed'
          else planReason = 'compaction'
        }
      }
      const resumeToolResults = (p) =>
        p?.kind === 'resume' ? (Array.isArray(p.toolResults) ? p.toolResults : (p.toolResult ? [p.toolResult] : [])) : []
      const parkedTurnMoves =
        this.#pending?.state !== 'detached' &&
        this.#pending !== undefined &&
        (processMoves ||
          this.#conversation?.systemKey !== systemKey ||
          this.#conversation.model !== options.model ||
          this.#conversation.requestedEffort !== options.reasoningEffort)

      const initialPlanResults = resumeToolResults(plan)
      const pendingMatches = initialPlanResults.length === 0 || (
        this.#pending !== undefined &&
        this.#pending.items.length === initialPlanResults.length &&
        initialPlanResults.every((r) => this.#pending.byId.has(String(r.toolCallId ?? r.source?.callId ?? '')))
      )

      if (
        plan.kind === 'resume' &&
        (!this.#conversation || parkedTurnMoves || !pendingMatches)
      ) {
        planReason = !this.#conversation ? 'process_restart'
          : systemChange ? 'system_changed'
            : toolsChanged || toolsRefreshedInPlace ? 'tools_changed'
              : 'process_restart'
        plan = planTurn(messages, undefined)
        if (plan.kind === 'restore') planReason = 'fork'
      }

      if (!selection && plan.kind === 'resume' && liveBoundary?.classification === 'checkpoint' &&
          !matchesAcceptedCheckpoint(this.#conversation?.acceptedCheckpoint, this.#conversation?.id, liveBoundary)) {
        const decision = await this.#resolveNativeCheckpointDecision(this.#conversation.id, liveBoundary, options.model, step)
        step.controller.signal.throwIfAborted()
        if (decision === 'keep-agy') {
          this.#conversation.nativeCompacted = false
          this.#conversation.acceptedCheckpoint = makeAcceptedCheckpoint(this.#conversation.id, liveBoundary)
          this.#saveState(step, null, this.#conversation.id, { acceptedCheckpoint: this.#conversation.acceptedCheckpoint })
        } else {
          this.#conversation.nativeCompacted = true
          this.#conversation.acceptedCheckpoint = undefined
          this.#ledger = undefined
          this.#contextDirty = true
          this.#saveState(step, null, undefined, { acceptedCheckpoint: null })
          await this.#setup(this.#abandonTurn())
          await this.#setup(this.#unloadConversation())
          throw this.#nativeCheckpointRecompactError()
        }
      }

      const rawLocalMax = !selection ? this.#resolveLocalMax(options.model) : undefined
      const localBudget = !selection ? applyOriginalHeadroom(rawLocalMax) : undefined
      const checkBudget = Number.isSafeInteger(localBudget) && localBudget > 0
      // AGY's serializer uses the last generation and its local estimate. Do
      // not add those two views or strip cache traffic and generation output.
      const liveUsed = liveBoundary && Math.max(liveBoundary.usage?.total ?? 0, liveBoundary.estimatedTokensUsed ?? 0)
      let replay, history, resumedInput, resultBlocksById, spilledDeliveryById, freshEstimate
      const filterOutboundBlocks = (blocks, role) => {
        const cleaned = stripHarnessDevContextFromBlocks(blocks, { role, onWarn: this.#options.onWarn })
        return cleaned.length > 0 ? cleaned : (blocks.length > 0 ? [{ type: 'text', text: '[Context omitted]' }] : blocks)
      }
      const projectResumeDeliveries = async (results, pending) => {
        const detached = results.length > 0 && pending?.state === 'detached'
        const deliveredIds = detached ? pending.deliveredIds : undefined
        const effectiveResults = deliveredIds?.size
          ? results.filter(r => !deliveredIds.has(String(r.toolCallId ?? r.source?.callId ?? '')))
          : results
        return await Promise.all(effectiveResults.map(async result => {
          const callId = String(result.toolCallId ?? result.source?.callId ?? '')
          const spilled = spilledDeliveryById?.get(callId)
          if (spilled && !detached) return { callId, payload: spilled }
          const resultOptions = { allMessages: messages, resolveImage,
            resultBlocks: spilled?.mcp?.content ?? resultBlocksById?.get(callId) }
          const payload = detached
            ? await lateToolResultPrompt(result, resultOptions)
            : await toolResultDelivery(result, resultOptions)
          return { callId, payload }
        }))
      }
      const projectedResumeTokens = (deliveries, prompts) => admissionTokens([
        ...prompts.flat(),
        ...deliveries.flatMap(({ payload }) => Array.isArray(payload)
          ? payload : [...(payload.mcp?.content ?? []), ...(payload.prompt ?? [])]),
      ])
      const resumeOverflow = (deliveries, prompts) => checkBudget && liveBoundary &&
        (liveBoundary.classification === 'unexpected' || liveUsed + projectedResumeTokens(deliveries, prompts) >= localBudget)
      const rejectBudget = estimate => {
        throw Object.assign(
          new Error(`AGY local context budget (${localBudget} tokens) exceeded (~${estimate} tokens); compact before retrying.`),
          { code: 'AGY_PREFIX_TRIM' },
        )
      }
      const admitFreshReplay = () => {
        if (!checkBudget || plan.kind !== 'fresh') return
        const projectedOverhead = Math.ceil((Buffer.byteLength(effectiveSystem, 'utf8') +
          (eagerTools.length || lazyTools.length ? Buffer.byteLength(toolsKey, 'utf8') : 0)) / 4)
        // A previous request's native overhead is only relevant with the
        // same prompt and tool schema, including after in-place MCP refresh.
        const nativeOverhead = oldSystemKey === systemKey && oldToolsKey === toolsKey
          ? liveBoundary?.overheadTokens ??
            Math.ceil(((liveBoundary?.systemBytes ?? 0) + (liveBoundary?.toolBytes ?? 0)) / 4)
          : 0
        freshEstimate = admissionTokens(replay, history) + Math.max(projectedOverhead, nativeOverhead)
        if (freshEstimate >= localBudget) rejectBudget(freshEstimate)
      }
      const prepare = async () => {
        if (this.#process?.canImport && plan.kind === 'resume') {
          // Never split a live MCP response into multiple executions. Import
          // the complete parallel call/result batch and all but the last user
          // part before dispatch, while the old parked batch can still be kept.
          const results = resumeToolResults(plan)
          const isDetachedResume = results.length > 0 && this.#pending?.state === 'detached'
          const deliveredIds = isDetachedResume ? this.#pending?.deliveredIds : undefined
          resultBlocksById = new Map()
          spilledDeliveryById = new Map()
          let anyNeedsSqlite = this.#deferredRebuild
          let prepareReason = anyNeedsSqlite
            ? (isDetachedResume ? 'detached_overflow' : 'input_overflow')
            : undefined
          for (const result of results) {
            const callId = String(result.toolCallId ?? result.source?.callId ?? '')
            const blocks = await this.#setup(toAcpContentBlocks(result.content, resolveImage))
            resultBlocksById.set(callId, blocks)
            if (deliveredIds?.has(callId)) continue
            const hasImages = blocks.some((b) => b.type === 'image')
            if (hasImages) {
              // Multimodal image tool results stay on SQLite history import.
              anyNeedsSqlite = true
              prepareReason ??= 'multimodal_tool'
              continue
            }
            const joinedBytes = joinedMcpTextBytes(blocks)
            if (joinedBytes > MCP_INLINE_TEXT_BYTES) {
              // Oversized text-only results (>10 KiB verified AGY ceiling) spill
              // to a DSH-readable private temp file and return a <=10 KiB inline
              // head preview + read/grep locator on the HOT ACP session (0 rebuild!).
              try {
                const spilled = await this.#setup(this.#spillLargeTextToolResult(result, blocks, messages).then(async output => {
                  // A timed-out/aborted preparation can leave the underlying
                  // filesystem write running; do not keep its unpublished copy.
                  if (cleaningSpills) await fs.unlink(output.spilled.path).catch(() => {})
                  else unpublishedSpills.add(output.spilled.path)
                  return output
                }))
                spilledDeliveryById.set(callId, spilled)
              } catch (err) {
                this.#options.onWarn?.(`agy2dsh: failed to spill large tool result (${err?.message ?? err}); falling back to SQLite history rebuild`)
                anyNeedsSqlite = true
                prepareReason ??= isDetachedResume ? 'detached_overflow' : 'input_overflow'
              }
            }
          }
          const tail = await this.#setup(Promise.all(plan.input.map(async m =>
            projectPrompt(filterOutboundBlocks(await toAcpContentBlocks(m.content, resolveImage), m.role), m.id, 0, m.role))))
          const budget = stepByteLimit('user')
          const prompts = tail.map(item => item.prompt)
          const hasPromptParts = tail.some(item => Boolean(item?.promptParts))
          // Use the same projected MCP previews and detached envelopes as
          // dispatch. An already-delivered receipt is not part of this delta.
          const deliveries = anyNeedsSqlite ? [] : await this.#setup(projectResumeDeliveries(results, this.#pending))
          const late = deliveries.flatMap(({ payload }) => Array.isArray(payload) ? payload : [])
          const promptOverflow = Buffer.byteLength(promptText([...late, ...prompts.flat()])) > budget
          const needsRebuild = anyNeedsSqlite || hasPromptParts || promptOverflow || resumeOverflow(deliveries, prompts)
          if (needsRebuild) {
            if (results.length > 0 && this.#pending?.state === 'parked' && this.#lateBatch.length > 0) {
              // Never silently drop late concurrent sibling tool calls on rebuild:
              // deliver #lateBatch to DSH first, then rebuild SQLite once settled.
              this.#deferredRebuild = true
              resumedInput = []
              plan = { ...plan, deferRebuildForLateBatch: true }
            } else {
              this.#deferredRebuild = false
              plan = { kind: 'fresh', replay: messages }
              planReason = anyNeedsSqlite
                ? (prepareReason ?? 'multimodal_tool')
                : hasPromptParts || promptOverflow
                  ? (isDetachedResume && !hasPromptParts ? 'detached_overflow' : 'input_overflow')
                  : 'input_overflow'
            }
          } else resumedInput = prompts
        }
        if (selection && !this.#process?.canImport) {
          throw new Error('AGY compaction requires a worker supporting independent SQLite history import')
        }
        if (!this.#process?.canImport) {
          const items = plan.kind === 'resume' ? [...resumeToolResults(plan), ...plan.input] : plan.replay
          for (const msg of items) {
            const body = typeof msg.content === 'string' ? msg.content : (msg.content ?? []).map(b =>
              b?.type === 'tool-call' ? b.arguments : b?.text ?? '').join('')
            checkStepBudget(msg.role, body, { messageId: msg.id, reason: 'unsupported-worker' })
          }
        }
        if (plan.kind === 'resume' && !this.#process?.canImport && checkBudget && liveBoundary) {
          const deliveries = await this.#setup(projectResumeDeliveries(resumeToolResults(plan), this.#pending))
          const prompts = await this.#setup(Promise.all(plan.input.map(async m =>
            filterOutboundBlocks(await inputBlocks(m, resolveImage), m.role))))
          if (resumeOverflow(deliveries, prompts)) {
            if (resumeToolResults(plan).length > 0 && this.#pending?.state === 'parked' && this.#lateBatch.length > 0) {
              this.#deferredRebuild = true
              resumedInput = []
              plan = { ...plan, deferRebuildForLateBatch: true }
            } else {
              plan = { kind: 'fresh', replay: messages }
              planReason = 'input_overflow'
            }
          }
        }
        if (plan.kind === 'resume') return
        // prepare() is also called by checkpoint and session/load fallbacks.
        // A plan promotion must not reuse projections left by an earlier plan.
        history = undefined
        if (!this.#process?.canImport) {
          replay = filterOutboundBlocks(
            await this.#setup(replayPrompt(plan.replay, { allMessages: messages, resolveImage })),
            'user',
          )
          admitFreshReplay()
          return
        }
        // A checkpoint before a tool result or a foreign provider's reply
        // cannot be resumed by sending that suffix as a new user message.
        if (plan.kind === 'restore' && (plan.replay.length !== 1 || !isInputMessage(plan.replay[0]))) {
          plan = { kind: 'fresh', replay: messages }
          planReason = 'fork'
        }
        // A custom summarizer may put its instructions in the system and
        // select through a final assistant or tool message. Keep that message
        // in history instead of dispatching it as an instruction to act.
        let split = selection && !isInputMessage(plan.replay.at(-1))
          ? { history: plan.replay, input: [{ role: 'user', content: 'Summarize the selected history following the supplied instructions. Do not execute tools.' }] }
          : projectionBoundary(plan.replay)
        const input = split.input[0]
        const inputContentBlocks = filterOutboundBlocks(
          await this.#setup(toAcpContentBlocks(input.content, resolveImage)),
          input.role,
        )
        const projection = projectPrompt(inputContentBlocks, input.id, 0, input.role)
        if (projection.promptParts && plan.kind === 'restore') {
          // A checkpoint fork is a completed conversation. Never append an
          // ungenerated prefix to it. Rebuild from the authoritative surface.
          plan = { kind: 'fresh', replay: messages }
          planReason = 'input_overflow'
          split = projectionBoundary(messages)
        }
        if (split.history.length || projection.promptParts) {
          history = await this.#setup(prepareHistory(split.history, resolveImage, {
            promptParts: projection.promptParts, promptRole: input.role, promptMessage: input,
            toolNamePrefix: this.#bridgeToolNamePrefix(),
            filterText: (text, role) => stripHarnessDevContextFromText(text, { role, onWarn: this.#options.onWarn }),
          }))
        }
        replay = projection.prompt
        checkStepBudget('user', promptText(replay))
        admitFreshReplay()
      }
      // Preserve an already parked ACP handoff if validation fails. A new
      // process advertises its exact storage capability during initialize.
      const previousProcess = this.#process
      if (previousProcess) await prepare()
      step.controller.signal.throwIfAborted()
      beforeRetirement = false
      if (plan.kind !== 'resume') {
        await this.#setup(this.#abandonTurn())
      } else if (toolsRefreshedInPlace && !processMoves && this.#pending?.state === 'parked') {
        // AGY freezes tools per prompt; refresh on a new prompt on this PID.
        const pending = this.#pending
        this.#detach(pending)
        if (pending.drain) await this.#setup(pending.drain)
      }

      if (!this.#process || processMoves) {
        const pending = this.#pending
        if (pending) {
          this.#detach(pending)
          if (pending.drain) await this.#setup(pending.drain)
        }
        await this.#startProcess({ eagerTools, lazyTools, allTools, eagerKey, lazyKey, toolsKey }, cwd, step)
        effectiveSystem = buildEffectiveSystem(this.#process?.lazyServerName ?? LAZY_MCP_SERVER_NAME)
        systemKey = effectiveSystem
        systemChange = systemDiff(this.#conversation?.systemKey, systemKey)
      }
      if (!previousProcess || previousProcess.canImport !== this.#process.canImport) {
        history = undefined
        await prepare()
      }

      let loadId
      if (plan.kind === 'resume') {
        const conversation = this.#conversation
        if (!conversation) throw new Error('Antigravity CLI conversation was lost')
        if (!conversation.loaded || conversation.systemKey !== systemKey) {
          loadId = conversation.id
        }
      } else if (plan.kind === 'restore') {
        let forkId
        let release
        const fresh = beforeSessionCreation(this.#profile())
        try {
          release = this.#options.stateStore?.lease?.({ ...this.#profile(), nativeId: plan.conversationId, kind: 'fork' })
          forkId = this.#options.forkStore(
            this.#geminiDir,
            plan.conversationId,
            plan.checkpoint,
            plan.digest,
            this.#appDataDir,
            ...(this.#process.canImport
              ? [{ cwd, agent: BRIDGE_AGENT_NAME, agyVersion: this.#agyVersion() }]
              : []),
          )
        } catch (error) {
          if (SQLITE_INCOMPATIBLE_CODES.has(error?.code)) {
            const staged = stageFailure(error, { agyVersion: this.#agyVersion() })
            this.#reportStageFailure(staged, 'fork')
            throw staged
          }
          /* checkpoint unavailable or stale; fall back to clean transcript replay */
        } finally { release?.() }
        if (forkId && forkId !== plan.conversationId) {
          this.#trackConversation(forkId, fresh(forkId))
          loadId = forkId
        } else {
          plan = { kind: 'fresh', replay: [...messages] }
          planReason = 'fork'
          await prepare()
        }
      }

      if (loadId) {
        try {
          await this.#setup(this.#loadConversation(loadId, effectiveSystem, systemKey, cwd))
        } catch (err) {
          if (step.controller.signal.aborted) throw err
          if (SQLITE_INCOMPATIBLE_CODES.has(err?.code)) {
            const staged = stageFailure(err, { agyVersion: this.#agyVersion() })
            this.#reportStageFailure(staged, 'session_load')
            throw staged
          }
          const followsImport = step.saved?.bridgeImport?.conversationId === loadId ||
            (this.#conversation?.imported === true && this.#conversation?.id === loadId)
          if (followsImport) {
            const staged = sessionLoadFailure(err, this.#agyVersion())
            this.#reportStageFailure(staged, 'session_load')
            throw staged
          }
          this.#reportStageFailure(sessionLoadFailure(err, this.#agyVersion()), 'session_load_fallback')
          this.#stopProcess()
          await this.#startProcess({ eagerTools, lazyTools, allTools, eagerKey, lazyKey, toolsKey }, cwd, step)
          effectiveSystem = buildEffectiveSystem(this.#process.lazyServerName ?? LAZY_MCP_SERVER_NAME)
          systemKey = effectiveSystem
          plan = { kind: 'fresh', replay: [...messages] }
          planReason = systemChange ? 'system_changed' : 'process_restart'
          await prepare()
        }
      }

      if (plan.kind === 'fresh' && history) {
        const context = { geminiDir: this.#geminiDir, appDataDir: this.#appDataDir, cwd,
          agyVersion: this.#agyVersion(),
          binding: { provider: options.provider, model: options.model, effort: options.reasoningEffort, systemKey, toolsKey } }
        const saved = !this.#contextDirty && step.saved?.bridgeImport
        let receipt
        if (saved?.digest === history.digest) {
          try {
            receipt = verifyImport(context, saved, history.digest, history.projectionDigest)
          } catch (error) {
            if (SQLITE_INCOMPATIBLE_CODES.has(error?.code)) {
              const staged = stageFailure(error, { agyVersion: this.#agyVersion() })
              this.#reportStageFailure(staged, 'verify_import')
              throw staged
            }
            /* reproject from DSH */
          }
        }
        const agy = this.#requireProcess()
        const meta = systemMeta(effectiveSystem)
        if (!receipt) {
          try {
            receipt = await this.#setup(createImport({ ...context, agent: BRIDGE_AGENT_NAME }, history, {
              create: () => agy.connection.newSession({ cwd, mcpServers: agy.sessionMcpServers, ...(meta ? { _meta: meta } : {}) }),
              close: sessionId => agy.connection.closeSession({ sessionId }), currentId: this.#conversation?.id, signal: step.controller.signal,
              track: this.#options.stateStore?.lease ? id => this.#trackConversation(id, true, agy) : undefined,
              release: this.#options.stateStore?.lease ? id => this.#releaseConversation(agy, id) : undefined,
            }))
          } catch (error) {
            if (SQLITE_INCOMPATIBLE_CODES.has(error?.code)) {
              const staged = stageFailure(error, { agyVersion: this.#agyVersion() })
              this.#reportStageFailure(staged, 'import')
              throw staged
            }
            throw error
          }
        }
        const id = receipt.conversationId
        this.#trackConversation(id, id !== saved?.conversationId, agy)
        const previous = this.#conversation
        try {
          let candidate
          try {
            candidate = await this.#setup(this.#loadConversation(id, effectiveSystem, systemKey, cwd, true))
          } catch (error) {
            const staged = SQLITE_INCOMPATIBLE_CODES.has(error?.code)
              ? stageFailure(error, { agyVersion: this.#agyVersion() })
              : sessionLoadFailure(error, this.#agyVersion())
            this.#reportStageFailure(staged, 'import_load')
            throw staged
          }
          await this.#setup(this.#configure(options.model, options.reasoningEffort, candidate))
          step.controller.signal.throwIfAborted()
          // A restart can reuse only the exact zero-generation fingerprint.
          this.#saveState(step, receipt, undefined, { acceptedCheckpoint: null })
          step.controller.signal.throwIfAborted()
          await this.#setup(this.#unloadConversation())
          const prevUsed = this.#contextTokens
          const estimated = freshEstimate ?? estimateContent(messages) + Math.ceil(Buffer.byteLength(effectiveSystem, 'utf8') / 4)
          candidate.rebuilt = true
          candidate.imported = true
          candidate.estimatedContextTokens = Math.max(estimated, prevUsed > 0 ? prevUsed : 0)
          this.#conversation = candidate
          this.#contextTokens = 0
          this.#deferredRebuild = false
          if (this.#agyVersion() !== 'unknown') {
            try { this.#options.stateStore?.setVerifiedAgyVersion?.(this.#agyVersion()) } catch { /* best-effort */ }
          }
        } catch (error) {
          this.#conversation = previous
          try {
            await this.#requireProcess().connection.closeSession({ sessionId: id })
            if (!this.#options.stateStore && saved?.conversationId !== id) {
              await this.#options.deleteStore(this.#geminiDir, id, this.#appDataDir)
              this.#ownedConversations.delete(id)
            }
          } catch { /* never delete a candidate still open in AGY */ }
          throw error
        }
      } else if (plan.kind === 'fresh') {
        const proc = this.#requireProcess()
        const previous = this.#conversation
        const meta = systemMeta(effectiveSystem)
        const fresh = beforeSessionCreation(this.#profile())
        // setup may reject on cancellation before session/new resolves. Always
        // account for a late session ID against the worker that created it.
        const create = async () => {
          const result = await proc.connection.newSession({ cwd, mcpServers: proc.sessionMcpServers ?? [],
            ...(meta ? { _meta: meta } : {}) })
          const id = result?.sessionId
          if (!id || id === previous?.id) throw new Error('Antigravity CLI session/new returned no distinct sessionId')
          this.#trackConversation(id, fresh(id), proc)
          return result
        }
        const created = await this.#setup(create())
        const sid = created?.sessionId
        const candidate = {
          id: sid,
          systemKey,
          loaded: true,
          agyModels: modelValuesFromConfig(created.configOptions),
          defaultEffort: thoughtLevelFromConfig(created.configOptions),
        }
        try {
          await this.#setup(this.#configure(options.model, options.reasoningEffort, candidate))
          step.controller.signal.throwIfAborted()
        } catch (err) {
          // No prompt has been sent to this candidate. Keep the old ID and
          // leave durable stores alone; never retry with the uncompressed prompt.
          try { await this.#setup(proc.connection.closeSession({ sessionId: sid })) } catch { /* process teardown */ }
          throw err
        }
        await this.#setup(this.#unloadConversation())
        candidate.lastGeneration = this.#initialGeneration(sid, options.model)
        if (previous) {
          candidate.rebuilt = true
          candidate.estimatedContextTokens = freshEstimate ?? estimateContent(messages) + Math.ceil(Buffer.byteLength(effectiveSystem, 'utf8') / 4)
        }
        this.#saveState(step, null, undefined, { acceptedCheckpoint: null })
        this.#conversation = candidate
        this.#contextTokens = 0
        this.#deferredRebuild = false
      } else {
        await this.#setup(this.#configure(options.model, options.reasoningEffort))
      }
      step.controller.signal.throwIfAborted()
      const toConversationId = this.#conversation?.id
      const diff = systemChange ?? {}
      if (plan.kind !== 'resume') {
        const reason = planReason ?? (plan.kind === 'restore' ? 'fork' : systemChange ? 'system_changed' : 'process_restart')
        const attribution = {
          reason,
          planKind: plan.kind,
          ...(previousConversationId ? { fromConversationId: previousConversationId } : {}),
          ...(toConversationId ? { toConversationId } : {}),
          ...diff,
        }
        this.#turnAttribution = attribution
        this.#logCacheAttribution('rebuild', attribution)
      } else if (loadId) {
        const reason = systemChange ? 'system_changed'
          : toolsChanged || toolsRefreshedInPlace ? 'tools_changed'
            : 'process_restart'
        const attribution = {
          reason,
          planKind: 'resume',
          ...(previousConversationId ? { fromConversationId: previousConversationId } : {}),
          ...(toConversationId ? { toConversationId } : {}),
          ...diff,
        }
        this.#turnAttribution = attribution
        this.#logCacheAttribution('reopen', attribution)
      } else if (systemChange || toolsChanged || toolsRefreshedInPlace) {
        this.#turnAttribution = {
          reason: systemChange ? 'system_changed' : 'tools_changed',
          planKind: 'resume',
          ...(previousConversationId ? { fromConversationId: previousConversationId } : {}),
          ...(toConversationId ? { toConversationId } : {}),
          ...diff,
        }
      } else {
        this.#turnAttribution = undefined
      }

      if (plan.kind === 'resume') {
        const pending = this.#pending
        if (pending?.drain) await this.#setup(pending.drain)
        const results = resumeToolResults(plan)
        const detached = results.length > 0 && pending?.state === 'detached'
        pending?.expiry.cancel()
        if (plan.deferRebuildForLateBatch) {
          step.controller.signal.throwIfAborted()
          if (this.#pending !== pending || !pending || pending.state !== 'parked') {
            throw new Error('Antigravity CLI tool continuation was interrupted')
          }
          const released = this.#releasePending()
          for (const result of results) {
            const callId = String(result.toolCallId ?? result.source?.callId ?? '')
            const item = released?.byId.get(callId)
            if (item && !item.settled) {
              item.settled = true
              item.settle({
                content: [{ type: 'text', text: '[Tool result deferred to SQLite history rebuild after parallel batch completes]' }],
                isError: Boolean(result.isError),
              })
            }
          }
          const lateItems = this.#lateBatch.splice(0)
          if (lateItems.length > 0) this.#parkBatch(lateItems, step)
          await step.done.promise
          return
        }
        // Use the same delivery projection as admission. A hold deadline
        // may have changed a parked result into a detached prompt meanwhile.
        const deliveries = results.length > 0
          ? await Promise.race([projectResumeDeliveries(results, pending), step.interrupted.promise]) : []
        const tailBlocks = resumedInput ?? await Promise.race([
          Promise.all(plan.input.map(async m => filterOutboundBlocks(await inputBlocks(m, resolveImage), m.role))), step.interrupted.promise,
        ])
        if (resumeOverflow(deliveries, tailBlocks)) rejectBudget(liveUsed + projectedResumeTokens(deliveries, tailBlocks))
        step.controller.signal.throwIfAborted()
        if (detached) {
          this.#releasePending()
          const outbound = [...deliveries.flatMap((d) => d.payload), ...tailBlocks.flat()]
          this.#prompt(outbound.length > 0
            ? outbound
            : [{ type: 'text', text: 'Continue the current task from the completed tool results. Do not repeat completed calls.' }])
          for (const { callId } of deliveries) unpublishedSpills.delete(spilledDeliveryById?.get(callId)?.spilled.path)
        } else {
          const steer = [...deliveries.flatMap((d) => d.payload.prompt ?? []), ...tailBlocks.flat()]
          if (steer.length > 0) {
            const previous = this.#turn
            this.#prompt(steer)
            if (previous) {
              await this.#setup(
                withTimeout(
                  previous.response.promise,
                  this.#options.cancelTimeoutMs,
                  'Antigravity CLI did not accept steering',
                  this.#options.schedule,
                ),
              )
            }
          }
          if (pending?.drain) await this.#setup(pending.drain)
          if (deliveries.length > 0) {
            if (this.#pending !== pending || !pending || pending.state !== 'parked') {
              throw new Error('Antigravity CLI tool continuation was interrupted')
            }
            const released = this.#releasePending()
            for (const { callId, payload } of deliveries) {
              const item = released?.byId.get(callId)
              if (item && !item.settled) {
                item.settled = true
                item.settle(payload.mcp)
                unpublishedSpills.delete(payload.spilled?.path)
              }
            }
            if (this.#lateBatch.length > 0) {
              const lateItems = this.#lateBatch.splice(0)
              this.#parkBatch(lateItems, step)
            }
          }
        }
      } else {
        if (!replay?.length) {
          throw new Error('Antigravity CLI has nothing new to send for this request')
        }
        step.assertCurrent?.()
        this.#prompt(replay)
      }

      await step.done.promise
    } catch (err) {
      if (!options.purpose && ['AGY_PREFIX_TRIM', 'AGY_UNVERIFIED_SERIALIZATION'].includes(err?.dshCode ?? err?.code)) {
        // A previous replay point can carry the same hidden prefix. After a
        // rejected dispatch, invalidate both the live ledger and the durable
        // import receipt. Leave the original history and its pins intact.
        this.#contextDirty = true
        this.#ledger = undefined
        try { this.#saveState(step, null) } catch (conflict) { err = conflict }
      }
      // Failed replay preflight does not retire an otherwise parked prompt.
      // Its normal hold-limit and explicit abort/disposal still apply.
      if (!beforeRetirement || !this.#pending) this.#fail(err)
      throw err
    } finally {
      cleaningSpills = true
      options.signal?.removeEventListener('abort', onAbort)
      if (this.#step === step) this.#step = undefined
      this.#armIdleStop()
      if (unpublishedSpills.size > 0) await Promise.allSettled([...unpublishedSpills].map(file => fs.unlink(file)))
    }
  }

  #profile() {
    return { geminiDir: this.#geminiDir, appDataDir: this.#appDataDir }
  }

  #trackConversation(nativeId, owned = false, agy = this.#requireProcess()) {
    const store = this.#options.stateStore
    if (!store?.lease) {
      if (owned) this.#ownedConversations.add(nativeId)
      return
    }
    const { leases } = agy
    if (!leases.has(nativeId)) leases.set(nativeId, store.lease({ ...this.#profile(), nativeId, owned, kind: 'bridge' }))
    if (agy.closed) {
      void this.#releaseConversation(agy, nativeId).catch(error => this.#reportCheckpointError(error, nativeId))
      throw new Error('Antigravity CLI exited before opening the conversation')
    }
  }

  async #releaseConversation(agy, nativeId) {
    if (!agy.leases.has(nativeId)) return
    agy.leases.get(nativeId)()
    agy.leases.delete(nativeId)
    await collectConversations(this.#options.stateStore, this.#options.deleteStore)
  }

  #saveState(step, receipt, checkpointId, { acceptedCheckpoint } = {}) {
    if (!step.sessionId) return
    const resources = receipt ? [{ ...this.#profile(), nativeId: receipt.conversationId, kind: 'candidate' }] : []
    const record = this.#options.stateStore.set(step.sessionId, {
      bridgeImport: receipt, bridgeContextDirty: checkpointId ? false : this.#contextDirty,
      ...(acceptedCheckpoint !== undefined ? { bridgeAcceptedCheckpoint: acceptedCheckpoint } : {}),
    }, {
      expectedRevision: this.#stateRevision, scope: 'bridge', resources,
      retainHistory: checkpointId ? [{ ...this.#profile(), nativeId: checkpointId, kind: 'checkpoint' }] : [],
    })
    this.#stateRevision = record?.revision ?? this.#stateRevision
  }

  // Clearing the pending receipt and publishing its replay point must be one
  // CAS, including when a parked tool call ends the step.
  #retainReply(step, nativeId) {
    if (!step.sessionId) {
      if (!step.summaryOnly) this.#contextDirty = false
      return true
    }
    try {
      this.#saveState(step, null, nativeId)
      this.#contextDirty = false
      this.#retained.add(nativeId)
      return true
    } catch (error) {
      this.#fail(error)
      return false
    }
  }

  close() {
    this.#cancelIdleStop()
    this.#fail(new Error('Antigravity CLI session closed'))
    this.#conversation = undefined
  }

  async dispose({ deleteOwned = false } = {}) {
    this.close()
    const spillDir = this.#spillDir
    this.#spillDir = undefined
    if (spillDir && !this.#options.spillDir) {
      await fs.rm(spillDir, { recursive: true, force: true }).catch(() => {})
    }
    try {
      await withTimeout(
        Promise.all([...this.#exits]),
        this.#options.cancelTimeoutMs,
        'Antigravity CLI did not exit',
        this.#options.schedule,
      )
    } catch {
      // Keep every outstanding lease. A later confirmed exit will release it.
      return
    }
    if (deleteOwned && !this.#exitFailed && !this.#options.stateStore) {
      await Promise.allSettled(
        [...this.#ownedConversations].map((id) =>
          this.#options.deleteStore(this.#geminiDir, id, this.#appDataDir),
        ),
      )
      this.#ownedConversations.clear()
    }
  }

  async #setup(operation) {
    const step = this.#step
    if (!step) throw new Error('Antigravity CLI request ended during setup')
    return await withTimeout(
      Promise.race([operation, step.interrupted.promise]),
      this.#options.startupTimeoutMs,
      'Antigravity CLI setup timed out',
      this.#options.schedule,
    )
  }

  #requireProcess() {
    if (!this.#process) throw new Error('Antigravity CLI process is unavailable')
    return this.#process
  }

  #cancelIdleStop() {
    this.#idleStop?.cancel()
    this.#idleStop = undefined
  }

  #armIdleStop() {
    this.#cancelIdleStop()
    if (!this.#process || this.hasPendingTurn) return
    this.#idleStop = this.#options.schedule(this.#options.idleStopMs, () => {
      this.#idleStop = undefined
      if (this.#process && !this.hasPendingTurn) this.#stopProcess()
    })
  }

  async #startProcess({ eagerTools, lazyTools, allTools, eagerKey, lazyKey, toolsKey }, cwd, step) {
    const detached = this.#pending?.state === 'detached' ? this.#pending : undefined
    const ledger = this.#ledger
    this.#stopProcess()
    if (detached) {
      this.#pending = detached
      this.#ledger = ledger
    }
    const token = {}
    const starting = this.#options.startTransport({
      executable: this.#options.executable,
      autoInstall: this.#options.autoInstall,
      geminiDir: this.#geminiDir,
      appDataDir: this.#appDataDir,
      cwd,
      tools: eagerTools,
      eagerTools,
      lazyTools,
      progressiveDisclosure: this.#options.progressiveDisclosure,
      mcpChannelMode: this.#options.mcpChannelMode,
      turnTimeoutMs: this.#options.turnTimeoutMs,
      nativeCheckpointPolicy: this.#options.nativeCheckpointPolicy,
      guardPrefix: this.#options.nativeCheckpointPolicy !== 'keep-agy',
      permissionPreset: this.#options.permissionPreset,
      sandbox: this.#options.sandbox,
      nativeInvocationHooks: this.#options.nativeInvocationHooks,
      prepareWorker: this.#options.prepareWorker,
      signal: step.controller.signal,
      onCall: async (name, args, id) => {
        try {
          return await this.#onToolCall(token, name, args, id)
        } catch (err) {
          if (this.#process?.token === token) this.#fail(err)
          return errorOutput('Tool transport failed; the turn was stopped.')
        }
      },
      onUpdate: (notification) => {
        if (this.#process?.token !== token) return
        try {
          this.#onUpdate(notification)
        } catch (err) {
          this.#fail(err)
        }
      },
    })
    void starting.then(
      (t) => {
        if (step.controller.signal.aborted) t.close()
      },
      () => {},
    )
    const transport = await this.#setup(starting)
    const agy = {
      connection: transport.connection,
      exited: transport.exited,
      leases: new Map(),
      close: () => transport.close(),
      pid: transport.pid,
      mcpChannelMode: transport.mcpChannelMode ?? 'dual',
      lazyServerName: transport.lazyServerName ?? LAZY_MCP_SERVER_NAME,
      sessionMcpServers: Array.isArray(transport.sessionMcpServers) ? transport.sessionMcpServers : [],
      hasUnifiedBridge: Boolean(transport.hasUnifiedBridge),
      hasEagerBridge: Boolean(transport.hasEagerBridge),
      hasLazyBridge: Boolean(transport.hasLazyBridge),
      updateTools: typeof transport.updateTools === 'function' ? transport.updateTools : undefined,
      token,
      toolsKey,
      eagerKey,
      lazyKey,
      tools: new Map(allTools.map((t) => [t.name, t])),
      cwd,
      agyVersion: typeof transport.agyVersion === 'string' && transport.agyVersion
        ? transport.agyVersion
        : 'unknown',
    }
    this.#process = agy
    this.#processStarts += 1
    const cleanup = transport.exited.then(
      (code) => {
        agy.closed = true
        if (this.#process === agy) this.#fail(new Error(`Antigravity CLI exited with code ${code}`))
        for (const release of agy.leases.values()) release()
        agy.leases.clear()
        return collectConversations(this.#options.stateStore, this.#options.deleteStore)
      },
      () => {
        this.#exitFailed = true
        if (this.#process === agy) this.#fail(new Error('Antigravity CLI process exit failed'))
      },
    ).catch(error => this.#reportCheckpointError(error, this.#conversation?.id))
    this.#exits.add(cleanup)
    void cleanup.finally(() => this.#exits.delete(cleanup))
    const hello = await this.#setup(
      agy.connection.initialize({
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { compaction: {} } },
        clientInfo: { name: 'agy2dsh', version: AGY2DSH_VERSION },
      }),
    )
    agy.agentInfo = hello?.agentInfo
    if (typeof hello?.agentInfo?.version === 'string' && hello.agentInfo.version) {
      agy.agyVersion = agy.agyVersion !== 'unknown' ? agy.agyVersion : hello.agentInfo.version
    }
    agy.canImport = supportsImport(hello)
    if (transport.requireImport && !agy.canImport) {
      this.#stopProcess()
      throw new Error('AGY worker did not confirm SQLite history and session/load support')
    }
  }

  #stopProcess() {
    const agy = this.#process
    this.#process = undefined
    this.#deferredRebuild = false
    if (this.#turn || this.#pending || this.#collecting) this.#ledger = undefined
    this.#turn?.stopped.reject(new Error('Antigravity CLI turn stopped'))
    this.#turn = undefined
    for (const turn of this.#turns) {
      const err = new Error('Antigravity CLI turn stopped')
      turn.stopped.reject(err)
      turn.response.reject(err)
    }
    this.#turns.clear()
    const cancelled = errorOutput('Tool call cancelled: the host stopped this turn.')
    this.#clearCollecting(cancelled)
    this.#settlePending(this.#releasePending(), cancelled)
    this.#dropLateBatch(cancelled)
    for (const waiter of this.#announcementWaiters) waiter.finish(false)
    this.#announced.clear()
    if (this.#conversation) this.#conversation.loaded = false
    if (agy) agy.close()
  }

  async #unloadConversation() {
    const conv = this.#conversation
    if (conv?.loaded) {
      const agy = this.#requireProcess()
      try {
        await agy.connection.closeSession({ sessionId: conv.id })
        await this.#releaseConversation(agy, conv.id)
      } catch { /* an unconfirmed close remains leased until process exit */ }
      conv.loaded = false
    }
  }

  async #loadConversation(id, system, systemKey, cwd, stage = false) {
    conversationStorePath(this.#geminiDir, id, this.#appDataDir)
    const agy = this.#requireProcess()
    if (!stage) await this.#unloadConversation()
    this.#trackConversation(id, false, agy)
    const loading = {}
    this.#loading = loading
    try {
      const step = this.#step
      const meta = systemMeta(system)
      const loaded = await agy.connection.loadSession({
        sessionId: id,
        cwd,
        mcpServers: agy.sessionMcpServers ?? [],
        ...(meta ? { _meta: meta } : {}),
      })
      if (this.#process !== agy || step !== this.#step || step?.controller.signal.aborted) {
        throw new Error('Antigravity CLI load was interrupted')
      }
      if ((agy.canImport || loaded?.sessionId) && loaded?.sessionId !== id) throw new Error('AGY loaded a different conversation')
      const candidate = {
        id,
        systemKey,
        loaded: true,
        agyModels: modelValuesFromConfig(loaded?.configOptions),
        defaultEffort: thoughtLevelFromConfig(loaded?.configOptions),
        lastGeneration: this.#initialGeneration(id),
        acceptedCheckpoint: this.#conversation?.id === id
          ? this.#conversation.acceptedCheckpoint
          : (step?.saved?.bridgeAcceptedCheckpoint?.conversationId === id
              ? step.saved.bridgeAcceptedCheckpoint
              : undefined),
      }
      if (stage) return candidate
      this.#conversation = candidate
      this.#contextTokens = 0
    } finally {
      if (this.#loading === loading) this.#loading = undefined
    }
  }

  async #configure(modelId, effort, conv = this.#conversation) {
    if (!conv) throw new Error('Antigravity CLI conversation is unavailable')
    const connection = this.#requireProcess().connection
    const agyModel = resolveAgyModelValue(modelId, effort, conv.agyModels, conv.defaultEffort)
    if (conv.agyModels?.length && !conv.agyModels.includes(agyModel)) {
      throw new Error('Antigravity ACP did not advertise the selected model')
    }
    if (conv.agyModel !== agyModel) {
      const res = await connection.setSessionConfigOption({
        sessionId: conv.id,
        configId: 'model',
        value: agyModel,
      })
      const current = currentAgyModel(res?.configOptions)
      if ((this.#process.canImport || current !== undefined) && agyModel !== current) throw new Error('Antigravity ACP reported a different active model')
      conv.agyModel = agyModel
      conv.agyModels = modelValuesFromConfig(res?.configOptions) ?? conv.agyModels
      conv.defaultEffort = thoughtLevelFromConfig(res?.configOptions) ?? conv.defaultEffort
      conv.effort = thoughtLevelFromConfig(res?.configOptions)
    }
    conv.model = modelId
    const desired = agyModel === modelId ? (effort ?? conv.defaultEffort) : undefined
    if (desired && conv.effort !== desired) {
      const updated = await connection.setSessionConfigOption({
        sessionId: conv.id,
        configId: 'thought_level',
        value: desired,
      })
      if (this.#process.canImport && thoughtLevelFromConfig(updated?.configOptions) !== desired) {
        throw new Error('Antigravity ACP did not confirm the selected reasoning effort')
      }
      conv.effort = desired
    }
    conv.requestedEffort = effort
  }

  #prompt(blocks) {
    const conv = this.#conversation
    if (!conv) throw new Error('Antigravity CLI conversation is unavailable')
    if (this.#process?.canImport) checkStepBudget('user', blocks.map(p => p.text ?? '').join(''))
    const turn = {
      conversationId: conv.id,
      response: deferred(),
      stopped: deferred(),
      cancelling: false,
      hadToolCalls: false,
    }
    this.#held = undefined
    this.#turn = turn
    this.#turns.add(turn)
    void turn.response.promise
      .then(
        (response) => {
          this.#turns.delete(turn)
          return this.#turnEnded(turn, response)
        },
        (err) => {
          this.#turns.delete(turn)
          if (this.#turn === turn && !turn.cancelling) this.#fail(err)
        },
      )
      .catch((err) => this.#fail(err))
    try {
      void this.#requireProcess()
        .connection.prompt({ sessionId: conv.id, prompt: blocks })
        .then(turn.response.resolve, turn.response.reject)
    } catch (err) {
      turn.response.reject(err)
    }
  }

  #releasePending() {
    const pending = this.#pending
    this.#pending = undefined
    pending?.expiry.cancel()
    return pending
  }

  #settlePending(pending, output) {
    if (!pending) return
    for (const item of pending.items) {
      if (!item.settled) {
        item.settled = true
        item.settle(output)
      }
    }
  }

  #detach(pending, { deliverEarlyResults = false } = {}) {
    if (this.#pending !== pending || pending.state !== 'parked') return
    pending.expiry.cancel()
    this.#clearCollecting(errorOutput('Tool call cancelled before execution: the turn was interrupted.'))
    this.#dropLateBatch(errorOutput('Tool call cancelled before execution: the turn was interrupted.'))
    pending.state = 'cancelling'
    pending.deliveredIds = new Set()
    pending.detachedIds = new Set()
    pending.drain = (async () => {
      const hasUnfinished = pending.items.some((item) => !item.settled && !item.earlyResult)
      if (deliverEarlyResults && hasUnfinished) {
        for (const item of pending.items) {
          if (item.settled || !item.earlyResult) continue
          const content = item.earlyResult.content
          const blocks = typeof content === 'string'
            ? (content ? [{ type: 'text', text: content }] : [])
            : Array.isArray(content) ? content : []
          const onlyText = blocks.every((b) => b?.type === 'text' && typeof b.text === 'string')
          if (!onlyText) continue
          const joinedBytes = joinedMcpTextBytes(blocks)
          try {
            let mcpOutput
            if (joinedBytes <= MCP_INLINE_TEXT_BYTES) {
              mcpOutput = {
                content: blocks.length ? blocks.map((b) => ({ type: 'text', text: b.text })) : [{ type: 'text', text: '' }],
                isError: Boolean(item.earlyResult.isError),
              }
            } else {
              const spilled = await this.#spillLargeTextToolResult(item.earlyResult, blocks, [], item.call?.name)
              mcpOutput = spilled.mcp
            }
            item.settled = true
            pending.deliveredIds.add(item.call.id)
            item.settle(mcpOutput)
          } catch {
            // If spilling fails, leave unsettled so it detaches cleanly and delivers on resume.
          }
        }
      }
      for (const item of pending.items) {
        if (!item.settled) pending.detachedIds.add(item.call.id)
      }
      await this.#cancelTurn()
      if (this.#pending !== pending) {
        throw new Error('Antigravity CLI tool call was interrupted during cancellation')
      }
      pending.state = 'detached'
      this.#settlePending(
        pending,
        errorOutput(
          'Tool transport cancelled while the host continues execution; the actual result will follow in a new turn.',
        ),
      )
    })()
    void pending.drain.catch((err) => this.#fail(err))
  }

  #cancelTurn() {
    const turn = this.#turn
    if (!turn) return Promise.resolve()
    if (turn.cancellation) return turn.cancellation
    turn.cancelling = true
    turn.cancellation = (async () => {
      const connection = this.#requireProcess().connection
      const [, response] = await withTimeout(
        Promise.race([
          Promise.all([connection.cancel({ sessionId: turn.conversationId }), turn.response.promise]),
          turn.stopped.promise,
        ]),
        this.#options.cancelTimeoutMs,
        'Antigravity CLI did not confirm cancellation',
        this.#options.schedule,
      )
      if (response?.stopReason !== 'cancelled' || this.#turn !== turn) {
        throw new Error('Antigravity CLI cancellation was not acknowledged')
      }
      this.#turn = undefined
      this.#announced.clear()
    })()
    return turn.cancellation
  }

  async #abandonTurn() {
    this.#ledger = undefined
    this.#deferredRebuild = false
    this.#cancelCollectingTimer(this.#collecting)
    this.#pending?.expiry.cancel()
    try {
      if (this.#pending?.drain) await this.#pending.drain
      await this.#cancelTurn()
      const cancelled = errorOutput('Tool call cancelled: the supplied conversation changed.')
      this.#clearCollecting(cancelled)
      this.#settlePending(this.#releasePending(), cancelled)
      this.#dropLateBatch(cancelled)
    } catch {
      this.#stopProcess()
    }
  }

  async #onToolCall(token, name, args, callerId) {
    const agy = this.#process
    if (!agy || agy.token !== token) return errorOutput('Tool call belongs to a stopped process.')
    if (this.#step?.summaryOnly) {
      this.#fail(new Error('Antigravity compaction requested a tool; no execution occurred. Please retry.'))
      return errorOutput('Compaction is text-only; no execution occurred.')
    }
    const tool = agy.tools.get(name)
    if (!tool) {
      const shown = String(name ?? '').slice(0, 128)
      this.#fail(new Error(`Antigravity CLI requested an unknown tool: ${shown}`))
      return errorOutput(`Unknown tool: ${shown}; no execution occurred.`)
    }
    const announced = await this.#awaitAnnouncement(name)
    const step = this.#step
    const live = step && !step.emitter.done && !step.aborted ? step : undefined
    const conversationId = this.#conversation?.id
    if (
      !announced ||
      this.#process !== agy ||
      !conversationId ||
      (callerId !== undefined && callerId !== conversationId) ||
      !this.#turn ||
      this.#turn.cancelling ||
      (this.#pending ? this.#pending.state !== 'parked' : !live)
    ) {
      if (this.#process === agy) {
        this.#fail(new Error('Antigravity CLI requested a tool outside the active step'))
      }
      return errorOutput('Tool call rejected; no execution occurred.')
    }
    const validation = validateToolArgs(tool.inputSchema, args)
    if (!validation.success) {
      return errorOutput(describeToolArguments(tool, args, validation))
    }
    const result = deferred()
    const item = {
      call: { id: `agy_${randomUUID().replaceAll('-', '')}`, name, arguments: args },
      settle: result.resolve,
      settled: false,
    }
    if (live && !this.#pending) this.#collectToolCall(item, live)
    else this.#lateBatch.push(item)
    return await result.promise
  }

  /**
   * Record the AGY SQLite checkpoint for a message DSH is about to commit.
   *
   * Called at every safe boundary, not only at `end_turn`: a turn that later dies
   * (quota 429, abort, host loss) leaves the committed assistant message behind,
   * so the next request can fork that checkpoint instead of replaying the whole
   * transcript as text under the 150 KB budget. A missing checkpoint is not an
   * error here, but its cause is reported once per conversation.
   */
  #recordCheckpoint(conversationId, digest, step) {
    if (this.#conversation?.nativeCompacted === true || step?.summaryOnly) return undefined
    try {
      return this.#options.readCheckpoint(
        this.#geminiDir,
        conversationId,
        digest,
        this.#appDataDir,
        this.#agyVersion(),
      ) ?? undefined
    } catch (error) {
      if (SQLITE_INCOMPATIBLE_CODES.has(error?.code)) {
        const staged = stageFailure(error, { agyVersion: this.#agyVersion() })
        this.#reportStageFailure(staged, 'checkpoint')
        throw staged
      }
      this.#reportCheckpointError(error, conversationId)
      return undefined
    }
  }

  #reportCheckpointError(error, conversationId) {
    const message = error?.message ?? String(error)
    const key = `${conversationId}\u0000${message}`
    if (this.#checkpointFailures.has(key)) return
    this.#checkpointFailures.add(key)
    try {
      this.#options.onCheckpointError?.(error, { conversationId, message })
    } catch {
      /* diagnostics must never break the turn */
    }
  }

  #pendingAnnouncementCount() {
    let total = 0
    for (const count of this.#announced.values()) total += count
    return total
  }

  #cancelCollectingTimer(collecting) {
    if (!collecting?.timer) return
    if (collecting.isImmediate) clearImmediate(collecting.timer)
    else clearTimeout(collecting.timer)
    collecting.timer = null
    collecting.isImmediate = false
  }

  #clearCollecting(output) {
    const collecting = this.#collecting
    if (!collecting) return
    this.#collecting = undefined
    this.#cancelCollectingTimer(collecting)
    if (output) {
      for (const item of collecting.items) {
        if (!item.settled) {
          item.settled = true
          item.settle(output)
        }
      }
    }
  }

  #scheduleBatchFlush(collecting) {
    this.#cancelCollectingTimer(collecting)
    const elapsed = Date.now() - collecting.startedAt
    const remainingMax = Math.max(0, this.#options.toolBatchMaxWaitMs - elapsed)
    const hasMoreAnnounced = this.#pendingAnnouncementCount() > 0 || this.#announcementWaiters.size > 0
    const quietMs = this.#options.toolBatchWindowMs
    const delayMs = hasMoreAnnounced
      ? Math.min(Math.max(quietMs, 50), remainingMax)
      : Math.min(quietMs, remainingMax)

    const fire = () => {
      if (this.#collecting !== collecting) return
      collecting.timer = null
      collecting.isImmediate = false
      this.#flushCollecting(collecting)
    }

    if (delayMs <= 0) {
      collecting.isImmediate = true
      collecting.timer = setImmediate(fire)
      collecting.timer.unref?.()
    } else {
      collecting.isImmediate = false
      collecting.timer = setTimeout(fire, delayMs)
      collecting.timer.unref?.()
    }
  }

  #collectToolCall(item, step) {
    let collecting = this.#collecting
    if (!collecting || collecting.step !== step) {
      if (collecting) this.#clearCollecting(errorOutput('Tool call cancelled: superseded by a new step.'))
      collecting = { step, items: [], timer: null, isImmediate: false, startedAt: Date.now() }
      this.#collecting = collecting
    }
    collecting.items.push(item)
    this.#scheduleBatchFlush(collecting)
  }

  #flushCollecting(collecting) {
    if (this.#collecting !== collecting) return
    this.#collecting = undefined
    this.#cancelCollectingTimer(collecting)
    const { step, items } = collecting
    if (
      items.length === 0 ||
      this.#step !== step ||
      step.emitter.done ||
      step.aborted ||
      !this.#turn ||
      this.#turn.cancelling ||
      this.#pending
    ) {
      const cancelled = errorOutput('Tool call cancelled before execution: the step ended.')
      for (const item of items) {
        if (!item.settled) {
          item.settled = true
          item.settle(cancelled)
        }
      }
      return
    }
    void this.#parkBatch(items, step).catch((err) => {
      const failed = errorOutput('Tool transport failed; the turn was stopped.')
      for (const item of items) {
        if (!item.settled) {
          item.settled = true
          item.settle(failed)
        }
      }
      this.#fail(err)
    })
  }

  async #parkBatch(items, step) {
    const conversationId = this.#conversation?.id
    if (!conversationId) throw new Error('Antigravity CLI conversation is unavailable')
    if (this.#turn) this.#turn.hadToolCalls = true
    const pending = {
      items,
      byId: new Map(items.map((item) => [item.call.id, item])),
      state: 'parked',
      drain: undefined,
      deliveredIds: new Set(),
      detachedIds: new Set(),
      expiry: this.#options.schedule(this.#options.holdLimitMs, () => {
        if (this.#pending === pending) this.#detach(pending, { deliverEarlyResults: true })
      }),
    }
    this.#pending = pending
    this.#releaseHeld(step.emitter)
    for (const item of items) {
      step.emitter.toolCall(item.call)
    }
    const stepUsage = this.#resolveStepUsage(conversationId, { hadToolCalls: true, final: false })
    const boundary = stepUsage.boundary
    const hasNewBoundaryCheckpoint = boundary?.classification === 'checkpoint' &&
      !matchesAcceptedCheckpoint(this.#conversation?.acceptedCheckpoint, conversationId, boundary)
    if (!step.summaryOnly && (this.#conversation?.nativeCompacted === true || hasNewBoundaryCheckpoint)) {
      const decision = await this.#resolveNativeCheckpointDecision(conversationId, boundary, this.#conversation?.model, step)
      if (this.#step !== step || step.emitter.done || step.aborted) return
      if (decision === 'keep-agy') {
        this.#conversation.nativeCompacted = false
        const accepted = makeAcceptedCheckpoint(conversationId, boundary)
        this.#conversation.acceptedCheckpoint = accepted
        this.#saveState(step, null, conversationId, { acceptedCheckpoint: accepted })
      } else {
        this.#conversation.nativeCompacted = true
        this.#conversation.acceptedCheckpoint = undefined
        this.#ledger = undefined
        this.#contextDirty = true
        this.#saveState(step, null, undefined, { acceptedCheckpoint: null })
        const released = this.#releasePending()
        this.#settlePending(released, errorOutput('Cancelled: retrying after DSH compaction.'))
        this.#fail(this.#nativeCheckpointRecompactError())
        return
      }
    }
    step.emitter.usage(stepUsage.turnUsage)
    const assistantMsg = step.emitter.assembledMessage()
    const transcript = [...step.messages, assistantMsg]
    const digest = transcriptDigest(transcript)
    const checkpoint = this.#deferredRebuild ? undefined : this.#recordCheckpoint(conversationId, digest, step)
    const payload = { type: 'antigravityCli', conversationId, digest, ...(checkpoint ? { checkpoint } : {}) }
    if (!this.#retainReply(step, conversationId)) return
    step.emitter.finish('tool-calls', payload)
    this.#ledger = { entries: ledgerEntries(transcript), pendingToolCallIds: items.map((item) => item.call.id) }
    step.done.resolve()
  }

  #dropLateBatch(output) {
    for (const item of this.#lateBatch.splice(0)) {
      if (!item.settled) {
        item.settled = true
        item.settle(output)
      }
    }
  }

  #awaitAnnouncement(name) {
    const count = this.#announced.get(name) ?? 0
    if (count > 0) {
      this.#announced.set(name, count - 1)
      return Promise.resolve(true)
    }
    const gate = deferred()
    const waiter = {
      name,
      finish: (announced) => {
        timer.cancel()
        this.#announcementWaiters.delete(waiter)
        gate.resolve(announced)
      },
    }
    const timer = this.#options.schedule(this.#options.announcementTimeoutMs, () => waiter.finish(false))
    this.#announcementWaiters.add(waiter)
    return gate.promise
  }

  #onUpdate(notification) {
    if (
      this.#loading ||
      !this.#turn ||
      notification?.sessionId !== this.#conversation?.id ||
      this.#turn.cancelling
    ) {
      return
    }
    const update = notification.update
    if (!update) return
    const emitter = this.#step?.aborted ? undefined : this.#step?.emitter
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        if (update.content?.type !== 'text') return
        this.#streamText(
          update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'reasoning',
          update.content.text,
          emitter,
        )
        return
      }
      case 'compaction_update':
      case 'compaction_summary_chunk': {
        if (this.#step?.summaryOnly) {
          this.#fail(Object.assign(new Error('AGY started native compaction during a summary. The selected input can no longer be verified.'),
            { code: 'AGY_UNVERIFIED_SERIALIZATION' }))
          return
        }
        // Observe but never adopt AGY's summary into DSH's authoritative
        // surface. Finish the current safe tool/prompt boundary before replay.
        this.#conversation.nativeCompacted = true
        return
      }
      case 'usage_update': {
        if (typeof update.used === 'number' && Number.isFinite(update.used) && update.used >= 0) {
          this.#contextTokens = update.used
        }
        if (typeof update.size === 'number' && Number.isInteger(update.size) && update.size > 0) {
          this.#contextWindow = update.size
          const modelId = this.#conversation?.model
          if (modelId) {
            try { this.#options.onModelContextWindow?.(modelId, update.size) } catch { /* ignore */ }
          }
        }
        return
      }
      case 'tool_call': {
        const name = announcedToolName(update, this.#process?.tools)
        if (!name) return
        const waiter = [...this.#announcementWaiters].find((w) => w.name === name)
        if (waiter) waiter.finish(true)
        else this.#announced.set(name, (this.#announced.get(name) ?? 0) + 1)
        if (this.#collecting) this.#scheduleBatchFlush(this.#collecting)
        return
      }
      default:
        return
    }
  }

  #streamText(kind, chunk, emitter) {
    if (this.#held?.kind !== kind) this.#releaseHeld(emitter)
    const text = (this.#held?.text ?? '') + chunk
    this.#held = undefined
    const exhausted = quotaNotice(RETRY_NOTICE_RE, text)
    if (exhausted) {
      this.#rateLimited(exhausted)
      return
    }
    const lineStart = text.lastIndexOf('\n') + 1
    const retryStart = mayBecomeRetryNotice(text.slice(lineStart)) ? lineStart : text.length
    const previous = emitter?.blocks.at(-1)
    const warnIdx = trailingWarningIndex(text, previous?.type === kind && previous.text)
    const visible = text.slice(0, Math.min(retryStart, warnIdx))
    if (visible.length < text.length) this.#held = { kind, text: text.slice(visible.length) }
    if (visible) this.#emit(emitter, kind, visible)
  }

  #releaseHeld(emitter) {
    const held = this.#held
    this.#held = undefined
    if (held) this.#emit(emitter, held.kind, held.text)
  }

  #emit(emitter, kind, text) {
    if (!emitter) return
    if (kind === 'text') emitter.text(text)
    else emitter.reasoning(text)
  }

  #rateLimited(detail) {
    const err = Object.assign(new Error(`Antigravity CLI rate limited: ${detail}`), { dshCode: 'RATE_LIMIT' })
    const fail = () => this.#fail(err)
    this.#cancelTurn().then(fail, fail)
  }

  async #turnEnded(turn, response) {
    if (this.#turn !== turn || turn.cancelling) return
    this.#turn = undefined
    const step = this.#step
    if (!step || step.emitter.done || this.#pending || this.#collecting) {
      this.#fail(new Error('Antigravity CLI ended a turn while its tool was still parked'))
      return
    }
    if (response?.stopReason === 'cancelled') {
      this.#fail(new Error('Antigravity CLI cancelled the request'))
      return
    }
    step.assertCurrent?.()
    if (step.summaryOnly && !['end_turn', 'max_tokens'].includes(response?.stopReason)) {
      this.#fail(new Error('AGY failed to confirm completion of the summary request'))
      return
    }
    const emitter = step.emitter
    const apiError = response?.stopReason === 'end_turn' && this.#held?.kind === 'text' && finalApiError(this.#held.text)
    if (apiError) {
      this.#held = undefined
      const stepUsage = this.#resolveStepUsage(turn.conversationId, {
        responseUsage: response?.usage, hadToolCalls: Boolean(turn.hadToolCalls), final: true,
      })
      emitter.usage(stepUsage.turnUsage)
      this.#fail(apiError)
      return
    }
    const exhausted = this.#held && quotaNotice(FINAL_NOTICE_RE, this.#held.text)
    if (exhausted) {
      this.#fail(Object.assign(new Error(`Antigravity CLI rate limited: ${exhausted}`), { dshCode: 'RATE_LIMIT' }))
      return
    }
    this.#releaseHeld(emitter)

    const hasUsable = emitter.blocks.some(
      (b) => (b.type === 'text' && b.text.trim().length > 0) || b.type === 'tool-call',
    )
    if (!hasUsable) {
      this.#fail(Object.assign(new Error('Antigravity CLI ended the request without a usable response'), { dshCode: 'EMPTY_RESPONSE' }))
      return
    }

    const stepUsage = this.#resolveStepUsage(turn.conversationId, {
      responseUsage: response?.usage, hadToolCalls: Boolean(turn.hadToolCalls), final: true,
    })
    const boundary = stepUsage.boundary
    const hasNewBoundaryCheckpoint = boundary?.classification === 'checkpoint' &&
      !matchesAcceptedCheckpoint(this.#conversation?.acceptedCheckpoint, turn.conversationId, boundary)
    if (!step.summaryOnly && (this.#conversation?.nativeCompacted === true || hasNewBoundaryCheckpoint)) {
      const decision = await this.#resolveNativeCheckpointDecision(turn.conversationId, boundary, this.#conversation?.model, step)
      if (this.#step !== step || step.emitter.done || step.aborted) return
      if (decision === 'keep-agy') {
        this.#conversation.nativeCompacted = false
        const accepted = makeAcceptedCheckpoint(turn.conversationId, boundary)
        this.#conversation.acceptedCheckpoint = accepted
        this.#saveState(step, null, turn.conversationId, { acceptedCheckpoint: accepted })
      } else {
        this.#conversation.nativeCompacted = true
        this.#conversation.acceptedCheckpoint = undefined
        this.#ledger = undefined
        this.#contextDirty = true
        this.#saveState(step, null, undefined, { acceptedCheckpoint: null })
        this.#fail(this.#nativeCheckpointRecompactError())
        return
      }
    }
    emitter.usage(stepUsage.turnUsage)
    const assistantMsg = emitter.assembledMessage()
    const transcript = [...step.messages, assistantMsg]
    const digest = transcriptDigest(transcript)
    const nativeCompacted = this.#conversation?.nativeCompacted === true
    const checkpoint =
      response?.stopReason === 'end_turn'
        ? this.#recordCheckpoint(turn.conversationId, digest, step)
        : undefined
    const payload = {
      type: 'antigravityCli',
      conversationId: turn.conversationId,
      digest,
      ...(nativeCompacted ? { nativeCompacted: true } : {}),
      ...(checkpoint ? { checkpoint } : {}),
    }
    if (!this.#retainReply(step, turn.conversationId)) return
    emitter.finish(response?.stopReason === 'max_tokens' ? 'max-tokens' : 'stop', payload)
    this.#ledger = nativeCompacted ? undefined : { entries: ledgerEntries(transcript) }
    step.done.resolve()
  }

  #fail(error) {
    this.#ledger = undefined
    const step = this.#step
    if (step) {
      step.controller.abort(error)
      step.interrupted.reject(error)
      step.done.reject(error)
    }
    this.#stopProcess()
  }
}
