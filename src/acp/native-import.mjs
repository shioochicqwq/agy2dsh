/**
 * Read-only discovery and safe copy-on-import adoption of pre-existing native
 * Antigravity CLI (`agy`) SQLite conversations into DSH 0.3.0-rc.2 sessions.
 *
 * Hard safety invariants:
 *   1. Source `.db` files under `~/.gemini/<appDataDir>/conversations/` are
 *      opened strictly read-only (with WAL snapshot fallback) and are NEVER
 *      mutated in place.
 *   2. Adoption always creates an isolated `VACUUM INTO` clone with a fresh
 *      UUID and rebinds only the clone (`trajectory_meta`,
 *      `trajectory_metadata_blob`, and `steps`).
 *   3. Only strict UUID `.db` regular files within the configured conversations
 *      directory are accepted; symlinks and path traversal are rejected.
 *   4. Corrupt, empty (0-step), schema-incompatible, or plugin-owned internal
 *      stores (`agy2dsh-bridge`, `agy-optimized-*`, imported clones, or stores
 *      already referenced by `AgyStateStore`) are skipped safely.
 */
import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { AGY_PROVIDER_ID, DEFAULT_APP_DATA_DIR } from '../config.mjs'
import { defaultGeminiDir } from './agy-binary.mjs'
import {
  assertImportSchema,
  conversationStorePath,
  deleteConversation,
  highWaterMarks,
  prefixFingerprint,
  readStoreSnapshot,
} from './conversation-store.mjs'
import { IMPORT_SCHEMA, rebindHistory } from './native-history.mjs'
import { readBoundaryFromDb } from './native-sources.mjs'
import { fields, one } from './protobuf.mjs'
import { splitSystemAndConversation, transcriptDigest } from './reconcile.mjs'

export const IMPORT_PRESET_IDS = Object.freeze(['agy-native', 'standard', 'ptc', 'minimal', 'cordis'])
const IMPORT_PRESET_SET = new Set(IMPORT_PRESET_IDS)

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const UUID_DB_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.db$/i
const DIGEST_RE = /^[0-9a-f]{64}$/
const OWNED_AGENT_NAME_RE = /^(?:agy2dsh-|agy-optimized-)/
const STORE_SIDECARS = ['-wal', '-shm']

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const empty = Buffer.alloc(0)

const optional = (data, field) => (data?.length ? one(data, field, 2, empty) : empty)
const decodeText = (data, field) => {
  const bytes = optional(data, field)
  if (!bytes.length) return ''
  try {
    return decoder.decode(bytes)
  } catch {
    return ''
  }
}
const decodeInt = (data, field, fallback = 0) => {
  if (!data?.length) return fallback
  const value = one(data, field, 0, fallback)
  return Number.isSafeInteger(value) ? value : fallback
}
const repeated = (data, field) => {
  if (!data?.length) return []
  return fields(data).filter((f) => f.number === field && f.wire === 2).map((f) => f.value)
}

function makeMessageId() {
  return `msg_${randomUUID()}`
}

function makeImportError(message, code, extra) {
  return Object.assign(new Error(message), { code, ...extra })
}

export function isValidNativeUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value)
}

export function isAllowedImportPreset(presetId) {
  return typeof presetId === 'string' && IMPORT_PRESET_SET.has(presetId)
}

function compactText(raw, maxLen) {
  if (typeof raw !== 'string') return ''
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  if (collapsed.length <= maxLen) return collapsed
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
}

export function formatSafeCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null
  const cleaned = cwd.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!cleaned) return null
  const home = homedir()
  if (home && (cleaned === home || cleaned.startsWith(`${home}${path.sep}`))) {
    return `~${cleaned.slice(home.length)}`
  }
  const base = path.basename(cleaned)
  const parent = path.basename(path.dirname(cleaned))
  return parent && parent !== cleaned ? `…/${parent}/${base}` : base
}

function hasImportedCheckpointMarker(dbFile) {
  try {
    const firstLine = readFileSync(`${dbFile}.checkpoints`, 'utf8').split('\n', 1)[0]
    if (!firstLine) return false
    const parsed = JSON.parse(firstLine)
    return parsed?.schema === IMPORT_SCHEMA || parsed?.kind === 'imported'
  } catch {
    return false
  }
}

/**
 * Resolve and validate one `.db` path inside `<geminiDir>/<appDataDir>/conversations`.
 * Rejects non-UUID names, symlinks, and any path escaping the conversations directory.
 */
export function resolveNativeConversationFile({ geminiDir, appDataDir = DEFAULT_APP_DATA_DIR, nativeId }) {
  if (!isValidNativeUuid(nativeId)) {
    throw makeImportError('Invalid native AGY conversation UUID', 'AGY_INVALID_NATIVE_ID')
  }
  const rootGemini = geminiDir || defaultGeminiDir()
  const conversationsDir = path.join(rootGemini, appDataDir, 'conversations')
  const file = conversationStorePath(rootGemini, nativeId, appDataDir)
  let info
  try {
    info = lstatSync(file)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw makeImportError(`Native AGY conversation "${nativeId}" not found`, 'AGY_NATIVE_SESSION_NOT_FOUND')
    }
    throw error
  }
  if (!info.isFile()) {
    throw makeImportError('Native AGY conversation path is not a regular file', 'AGY_INVALID_NATIVE_ID')
  }
  const realDir = realpathSync(conversationsDir)
  const realFile = realpathSync(file)
  const expectedPrefix = realDir.endsWith(path.sep) ? realDir : `${realDir}${path.sep}`
  if (!realFile.startsWith(expectedPrefix) || path.dirname(realFile) !== realDir) {
    throw makeImportError('Native AGY conversation path escaped conversations directory', 'AGY_INVALID_NATIVE_ID')
  }
  return { file, realFile, conversationsDir: realDir, geminiDir: rootGemini, appDataDir }
}

function decodeCwdFromBlob(blob) {
  if (!blob?.length) return null
  const uri = decodeText(blob, 7) || decodeText(optional(blob, 1), 1)
  if (!uri) return null
  try {
    if (uri.startsWith('file://')) return path.resolve(fileURLToPath(uri))
    if (path.isAbsolute(uri)) return path.resolve(uri)
  } catch {
    /* ignore malformed URI */
  }
  return null
}

function decodeAgentNameFromBlob(blob) {
  if (!blob?.length) return ''
  return decodeText(optional(blob, 4), 1)
}

function decodeTimestampMs(metadata) {
  const ts = optional(metadata, 1)
  if (!ts.length) return null
  const seconds = decodeInt(ts, 1, 0)
  const nanos = decodeInt(ts, 2, 0)
  if (seconds <= 0) return null
  const ms = seconds * 1000 + Math.floor(nanos / 1_000_000)
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null
}

function parseCallSafe(bytes) {
  if (!bytes?.length) return null
  const id = decodeText(bytes, 1).trim()
  const name = decodeText(bytes, 2).trim()
  const rawArgs = decodeText(bytes, 3) || '{}'
  if (!id || !name) return null
  let normalizedArgs = '{}'
  try {
    const parsed = JSON.parse(rawArgs)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      normalizedArgs = rawArgs
    }
  } catch {
    normalizedArgs = JSON.stringify({ raw: rawArgs })
  }
  return { id, name, arguments: normalizedArgs }
}

function parseErrorSafe(bytes) {
  if (!bytes?.length) return null
  const message = decodeText(bytes, 2) || decodeText(bytes, 3) || decodeText(bytes, 1)
  return message ? { message, code: decodeInt(bytes, 7, 0) } : null
}

function readOptionalSidecarText({ geminiDir, appDataDir, nativeId, stepIndex, uri }) {
  if (!uri) return null
  try {
    const base = path.resolve(geminiDir, appDataDir)
    const rel = path.join('brain', nativeId, '.system_generated', 'steps', String(stepIndex), 'output.txt')
    const file = path.join(base, rel)
    if (uri !== pathToFileURL(file).href) return null
    const expected = path.join(realpathSync(base), rel)
    if (realpathSync(file) !== expected || !lstatSync(file).isFile()) return null
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.size <= 0 || stat.size > 4 * 1024 * 1024) return null
      return decoder.decode(readFileSync(fd))
    } finally {
      closeSync(fd)
    }
  } catch {
    return null
  }
}

function decodeStepRow(row, ctx) {
  const { idx, step_type: type, status, metadata, error_details: details, step_payload: payload } = row
  if (!(payload instanceof Uint8Array) || !(metadata instanceof Uint8Array)) return null
  switch (type) {
    case 14: {
      const user = optional(payload, 19)
      const text = decodeText(user, 2) || decodeText(optional(user, 3), 1)
      return { idx, type, status, text }
    }
    case 15: {
      const assistant = optional(payload, 20)
      const text = decodeText(assistant, 1) || decodeText(assistant, 8)
      const calls = repeated(assistant, 7).map(parseCallSafe).filter(Boolean)
      return { idx, type, status, text, calls }
    }
    case 23: {
      const cp = optional(payload, 30)
      const summary = decodeText(cp, 5)
      const intent = decodeText(cp, 4)
      const title = decodeText(cp, 10)
      return {
        idx,
        type,
        status,
        checkpoint: {
          index: decodeInt(cp, 1, 0),
          start: decodeInt(cp, 11, 0),
          end: decodeInt(cp, 12, idx),
          title,
          intent,
          summary,
        },
      }
    }
    case 132: {
      const call = parseCallSafe(optional(metadata, 4))
      if (!call) return null
      const output = optional(optional(payload, 140), 2)
      const embeddedError = optional(payload, 31)
      const isError = status !== 3
      const err = parseErrorSafe(embeddedError.length ? embeddedError : details instanceof Uint8Array ? details : empty)
      const preview = decodeText(output, 1)
      const uri = decodeText(output, 7)
      const fullText = !isError ? readOptionalSidecarText({ ...ctx, stepIndex: idx, uri }) : null
      let text = isError ? (err?.message || preview) : (fullText ?? preview)
      const task = optional(payload, 148)
      if (!text && !isError && task.length) {
        const taskSummary = { id: decodeText(task, 1), status: decodeText(task, 3), summary: decodeText(task, 7) }
        text = JSON.stringify(taskSummary)
      }
      return { idx, type, status, call, isError, text: text || (isError ? `Tool ${call.name} failed` : 'OK') }
    }
    case 101: {
      const system = optional(payload, 114)
      const msg = optional(system, 2)
      const text = decodeText(optional(system, 4), 4) || decodeText(optional(msg, 10), 1) || decodeText(msg, 1) || decodeText(system, 1)
      return { idx, type, status, text }
    }
    default:
      return null
  }
}

function extractTitleAndPreview(db) {
  const userRows = db.prepare('SELECT step_payload FROM steps WHERE step_type = 14 ORDER BY idx ASC LIMIT 8').all()
  for (const row of userRows) {
    if (!(row.step_payload instanceof Uint8Array)) continue
    const user = optional(row.step_payload, 19)
    const raw = decodeText(user, 2) || decodeText(optional(user, 3), 1)
    const cleaned = raw.trim()
    if (cleaned) {
      return { title: compactText(cleaned, 80), preview: compactText(cleaned, 160) }
    }
  }
  const cpRow = db.prepare('SELECT step_payload FROM steps WHERE step_type = 23 ORDER BY idx DESC LIMIT 1').get()
  if (cpRow?.step_payload instanceof Uint8Array) {
    const cp = optional(cpRow.step_payload, 30)
    const rawTitle = decodeText(cp, 10) || decodeText(cp, 4) || decodeText(cp, 5)
    const rawPreview = decodeText(cp, 5) || rawTitle
    if (rawTitle.trim()) {
      return { title: compactText(rawTitle, 80), preview: compactText(rawPreview, 160) }
    }
  }
  return { title: '', preview: '' }
}

function fileMtimeMs(dbPath) {
  let latest = 0
  for (const target of [dbPath, `${dbPath}-wal`]) {
    try {
      const info = statSync(target)
      if (info.mtimeMs > latest) latest = info.mtimeMs
    } catch {
      /* ignore missing wal */
    }
  }
  return latest
}

/**
 * Inspect one native AGY SQLite conversation read-only.
 * Returns `null` for empty, plugin-owned, or incompatible databases.
 */
export function inspectNativeConversation({
  geminiDir = defaultGeminiDir(),
  appDataDir = DEFAULT_APP_DATA_DIR,
  nativeId,
  readSteps = false,
}) {
  const loc = resolveNativeConversationFile({ geminiDir, appDataDir, nativeId })
  if (hasImportedCheckpointMarker(loc.file)) return null

  const inspected = readStoreSnapshot(loc.file, (snapshotFile) => {
    const db = new DatabaseSync(snapshotFile, { readOnly: true, timeout: 1_000 })
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN')
      assertImportSchema(db)
      const metas = db.prepare('SELECT cascade_id, trajectory_id FROM trajectory_meta').all()
      if (metas.length !== 1 || metas[0].cascade_id !== nativeId || !isValidNativeUuid(metas[0].trajectory_id)) {
        return null
      }
      const trajectoryId = metas[0].trajectory_id
      const blobRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get()
      if (!(blobRow?.data instanceof Uint8Array)) return null
      const agentName = decodeAgentNameFromBlob(blobRow.data)
      if (OWNED_AGENT_NAME_RE.test(agentName)) return null
      const cwd = decodeCwdFromBlob(blobRow.data)

      const stepStats = db.prepare('SELECT count(*) AS count, coalesce(max(idx) + 1, 0) AS span FROM steps').get()
      const stepCount = Number(stepStats?.count ?? 0)
      if (!Number.isSafeInteger(stepCount) || stepCount <= 0) return null

      let boundary = null
      try {
        boundary = readBoundaryFromDb(db, nativeId, trajectoryId)
      } catch {
        boundary = { nativeId, steps: Number(stepStats?.span ?? stepCount), generation: null, startStepIndex: 0, checkpointIndex: -1, classification: 'full' }
      }

      const lastMeta = db.prepare('SELECT metadata FROM steps ORDER BY idx DESC LIMIT 1').get()
      const lastStepMs = lastMeta?.metadata instanceof Uint8Array ? decodeTimestampMs(lastMeta.metadata) : null
      const { title, preview } = extractTitleAndPreview(db)

      let steps = null
      if (readSteps) {
        steps = []
        const rows = db.prepare('SELECT idx, step_format, step_type, status, metadata, error_details, step_payload FROM steps ORDER BY idx ASC').all()
        for (const row of rows) {
          const decoded = decodeStepRow(row, { geminiDir: loc.geminiDir, appDataDir: loc.appDataDir, nativeId })
          if (decoded) steps.push(decoded)
        }
      }

      return {
        nativeId,
        trajectoryId,
        cwd,
        stepsCount: stepCount,
        title: title || `AGY ${nativeId.slice(0, 8)}`,
        preview: preview || '',
        boundary,
        lastStepMs,
        steps,
      }
    } finally {
      try { db.close() } catch { /* ignore */ }
    }
  })

  if (!inspected) return null
  const mtimeMs = fileMtimeMs(loc.file)
  const updatedAtMs = Math.max(mtimeMs || 0, inspected.lastStepMs || 0) || Date.now()
  return {
    nativeId: inspected.nativeId,
    trajectoryId: inspected.trajectoryId,
    title: inspected.title,
    preview: inspected.preview,
    cwd: inspected.cwd,
    cwdLabel: formatSafeCwd(inspected.cwd),
    steps: inspected.stepsCount,
    updatedAt: new Date(updatedAtMs).toISOString(),
    updatedAtMs,
    usage: inspected.boundary?.usage ?? null,
    maxContextTokens: inspected.boundary?.maxContextTokens ?? null,
    estimatedTokensUsed: inspected.boundary?.estimatedTokensUsed ?? null,
    hasCheckpoint: inspected.boundary?.classification === 'checkpoint' && inspected.boundary.startStepIndex > 0,
    boundary: inspected.boundary,
    ...(readSteps ? { decodedSteps: inspected.steps } : {}),
  }
}

/**
 * Scan `<geminiDir>/<appDataDir>/conversations/*.db` read-only and return
 * discoverable native AGY sessions ordered by most recent activity first.
 */
export function scanNativeSessions({
  geminiDir = defaultGeminiDir(),
  appDataDir = DEFAULT_APP_DATA_DIR,
  stateStore,
} = {}) {
  const rootGemini = geminiDir || defaultGeminiDir()
  const conversationsDir = path.join(rootGemini, appDataDir, 'conversations')
  let entries
  try {
    entries = readdirSync(conversationsDir, { withFileTypes: true })
  } catch {
    return []
  }

  const importedMap = typeof stateStore?.listImportedSources === 'function'
    ? stateStore.listImportedSources()
    : new Map()

  const results = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const match = UUID_DB_RE.exec(entry.name)
    if (!match) continue
    const nativeId = match[1]
    const imported = importedMap.get(nativeId.toLowerCase()) ?? null
    // Filter out sessions already tracked/owned by AgyStateStore (resources/bindings/history/leases),
    // while keeping previously imported *source* UUIDs visible with their `imported` badge so users
    // see they are already imported and cannot import them twice.
    if (!imported && typeof stateStore?.isReferenced === 'function' && stateStore.isReferenced(nativeId)) {
      continue
    }
    try {
      const info = inspectNativeConversation({ geminiDir: rootGemini, appDataDir, nativeId, readSteps: false })
      if (!info) continue
      results.push({
        nativeId: info.nativeId,
        title: info.title,
        preview: info.preview,
        cwd: info.cwd,
        cwdLabel: info.cwdLabel,
        steps: info.steps,
        updatedAt: info.updatedAt,
        updatedAtMs: info.updatedAtMs,
        usage: info.usage,
        maxContextTokens: info.maxContextTokens,
        estimatedTokensUsed: info.estimatedTokensUsed,
        hasCheckpoint: info.hasCheckpoint,
        imported,
      })
    } catch {
      // Corrupt, unreadable, or schema-incompatible .db files are skipped safely.
    }
  }

  results.sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.nativeId.localeCompare(b.nativeId))
  return results
}

function summarizeToolArgs(argsJson) {
  try {
    const parsed = JSON.parse(argsJson)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return ''
    const parts = []
    for (const [k, v] of Object.entries(parsed)) {
      if (parts.length >= 3) break
      const val = typeof v === 'string' ? compactText(v, 80) : compactText(JSON.stringify(v), 80)
      parts.push(`${k}=${val}`)
    }
    return parts.join(', ')
  } catch {
    return compactText(String(argsJson || ''), 120)
  }
}

/**
 * Project decoded AGY native SQLite steps into DSH 0.3.0-rc.2 format v4 events.
 *
 * - `mode: 'agy-native'`: lossless projection preserving user messages (14),
 *   assistant text + tool-calls (15), and paired tool results (132), with
 *   dangling interrupted tool-calls safely closed so DSH surface validation and
 *   compaction stay intact.
 * - `mode: 'dsh-bridge'`: folds native AGY tool calls/results into readable
 *   text summaries within assistant messages so DSH presets (`standard`, `ptc`,
 *   `minimal`, `cordis`) can continue cleanly using DSH prompts and MCP tools.
 */
export function projectNativeStepsToEvents({
  steps = [],
  boundary = null,
  mode = 'agy-native',
  provider = AGY_PROVIDER_ID,
  model = 'gemini-4-neon',
}) {
  const events = []
  let effectiveSteps = steps
  let checkpointPrefix = null

  if (boundary?.classification === 'checkpoint' && Number.isSafeInteger(boundary.startStepIndex) && boundary.startStepIndex > 0) {
    const cpStep = steps.find((s) => s.idx === boundary.startStepIndex && s.type === 23 && s.checkpoint?.summary?.trim())
    if (cpStep) {
      checkpointPrefix = cpStep.checkpoint
      effectiveSteps = steps.filter((s) => s.idx > boundary.startStepIndex)
    }
  }

  let turn = 0
  let step = 0
  let turnOpen = false
  let stepOpen = false

  const openTurn = () => {
    if (turnOpen) return
    turn++
    step = 0
    turnOpen = true
    events.push(['turn/start', { turn }])
  }
  const closeStep = () => {
    if (!stepOpen) return
    events.push(['step/end', { turn, step }])
    stepOpen = false
  }
  const closeTurn = () => {
    closeStep()
    if (!turnOpen) return
    events.push(['turn/end', { turn, reason: 'complete' }])
    turnOpen = false
  }

  if (checkpointPrefix) {
    openTurn()
    const header = checkpointPrefix.title ? `[Imported AGY checkpoint: ${checkpointPrefix.title}]` : '[Imported AGY checkpoint summary]'
    events.push([
      'user/message',
      {
        id: makeMessageId(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: `${header}\n\n${checkpointPrefix.summary.trim()}` }],
      },
      { surfaceOp: 'append' },
    ])
    closeTurn()
  }

  if (mode === 'dsh-bridge') {
    const callById = new Map()
    let assistantChunks = []
    const flushBridgeAssistant = () => {
      const text = assistantChunks.map((c) => c.trim()).filter(Boolean).join('\n\n')
      assistantChunks = []
      if (!text) return
      if (!turnOpen) openTurn()
      step++
      events.push(['step/start', { turn, step }])
      stepOpen = true
      events.push([
        'assistant/message',
        {
          turn,
          step,
          message: {
            id: makeMessageId(),
            role: 'assistant',
            source: { kind: 'model', provider, model },
            content: [{ type: 'text', text }],
          },
          stream: [],
        },
        { surfaceOp: 'append' },
      ])
      closeStep()
    }

    for (const item of effectiveSteps) {
      if (item.type === 14) {
        flushBridgeAssistant()
        closeTurn()
        const text = (item.text || '').trim()
        if (!text) continue
        openTurn()
        events.push([
          'user/message',
          {
            id: makeMessageId(),
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text }],
          },
          { surfaceOp: 'append' },
        ])
      } else if (item.type === 15) {
        if (item.text?.trim()) assistantChunks.push(item.text.trim())
        for (const call of item.calls ?? []) {
          callById.set(call.id, call)
        }
      } else if (item.type === 132) {
        const call = callById.get(item.call.id) ?? item.call
        callById.delete(item.call.id)
        const argSummary = summarizeToolArgs(call.arguments)
        const statusLabel = item.isError ? 'error' : 'ok'
        const bodySummary = compactText(item.text || '', 600)
        const line = `[AGY tool: ${call.name}${argSummary ? `(${argSummary})` : ''} -> ${statusLabel}]${bodySummary ? `\n${bodySummary}` : ''}`
        assistantChunks.push(line)
      } else if (item.type === 23 && item.checkpoint?.summary?.trim()) {
        assistantChunks.push(`[AGY checkpoint summary]\n${item.checkpoint.summary.trim()}`)
      }
    }

    if (callById.size > 0) {
      for (const call of callById.values()) {
        assistantChunks.push(`[AGY tool: ${call.name} -> interrupted]`)
      }
      callById.clear()
    }
    flushBridgeAssistant()
    closeTurn()
    return { events, turns: turn }
  }

  // Default: `agy-native` lossless projection
  const pendingCalls = new Map()
  const closeDanglingCalls = () => {
    if (pendingCalls.size === 0) return
    for (const call of pendingCalls.values()) {
      const reason = '[Interrupted before tool result was recorded]'
      events.push([
        'tool/result',
        {
          turn,
          step,
          message: {
            id: makeMessageId(),
            role: 'tool',
            source: { kind: 'tool', callId: call.id },
            toolCallId: call.id,
            toolName: call.name,
            content: [{ type: 'text', text: reason }],
            isError: true,
          },
          error: { name: 'ToolError', code: 'TOOL_INTERRUPTED', reason },
        },
        { surfaceOp: 'append' },
      ])
    }
    pendingCalls.clear()
    closeStep()
  }

  for (const item of effectiveSteps) {
    if (item.type === 14) {
      closeDanglingCalls()
      closeTurn()
      const text = (item.text || '').trim()
      if (!text) continue
      openTurn()
      events.push([
        'user/message',
        {
          id: makeMessageId(),
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text }],
        },
        { surfaceOp: 'append' },
      ])
    } else if (item.type === 15) {
      closeDanglingCalls()
      const content = []
      if (item.text?.trim()) {
        content.push({ type: 'text', text: item.text })
      }
      const calls = Array.isArray(item.calls) ? item.calls : []
      for (const call of calls) {
        content.push({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments })
      }
      if (content.length === 0) continue
      if (!turnOpen) openTurn()
      step++
      events.push(['step/start', { turn, step }])
      stepOpen = true
      events.push([
        'assistant/message',
        {
          turn,
          step,
          message: {
            id: makeMessageId(),
            role: 'assistant',
            source: { kind: 'model', provider, model },
            content,
          },
          stream: [],
        },
        { surfaceOp: 'append' },
      ])
      for (const call of calls) {
        pendingCalls.set(call.id, call)
        events.push([
          'tool/call',
          { turn, step, callId: call.id, name: call.name, arguments: call.arguments },
        ])
      }
      if (calls.length === 0) {
        closeStep()
      }
    } else if (item.type === 132) {
      const matched = pendingCalls.get(item.call.id)
      if (!matched) continue
      pendingCalls.delete(item.call.id)
      const resultText = item.text || (item.isError ? `Tool ${matched.name} failed` : 'OK')
      events.push([
        'tool/result',
        {
          turn,
          step,
          message: {
            id: makeMessageId(),
            role: 'tool',
            source: { kind: 'tool', callId: matched.id },
            toolCallId: matched.id,
            toolName: matched.name,
            content: [{ type: 'text', text: resultText }],
            isError: item.isError === true,
          },
          ...(item.isError ? { error: { name: 'ToolError', code: 'TOOL_FAILED', reason: resultText } } : {}),
        },
        { surfaceOp: 'append' },
      ])
      if (pendingCalls.size === 0) {
        closeStep()
      }
    } else if (item.type === 23 && item.checkpoint?.summary?.trim()) {
      closeDanglingCalls()
      if (!turnOpen) openTurn()
      step++
      events.push(['step/start', { turn, step }])
      stepOpen = true
      events.push([
        'assistant/message',
        {
          turn,
          step,
          message: {
            id: makeMessageId(),
            role: 'assistant',
            source: { kind: 'model', provider, model },
            content: [{ type: 'text', text: `[AGY checkpoint summary]\n${item.checkpoint.summary.trim()}` }],
          },
          stream: [],
        },
        { surfaceOp: 'append' },
      ])
      closeStep()
    }
  }

  closeDanglingCalls()
  closeTurn()
  return { events, turns: turn }
}

/**
 * Create an isolated `VACUUM INTO` clone of a native AGY SQLite store with a
 * brand-new UUID and rebind all internal IDs strictly on the clone.
 * The source `.db` file is opened read-only and never modified.
 */
export function cloneNativeConversationStore({
  geminiDir = defaultGeminiDir(),
  appDataDir = DEFAULT_APP_DATA_DIR,
  sourceNativeId,
  digest,
}) {
  const loc = resolveNativeConversationFile({ geminiDir, appDataDir, nativeId: sourceNativeId })
  if (digest !== undefined && (typeof digest !== 'string' || !DIGEST_RE.test(digest))) {
    throw makeImportError('Invalid DSH transcript digest for cloned AGY store', 'AGY_INVALID_DIGEST')
  }

  const adoptedNativeId = randomUUID()
  const newTrajectoryId = randomUUID()
  const target = conversationStorePath(loc.geminiDir, adoptedNativeId, loc.appDataDir)
  const tmp = `${target}.adopting`
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  writeFileSync(tmp, '', { flag: 'wx', mode: 0o600 })

  try {
    readStoreSnapshot(loc.file, (snapshotFile) => {
      const source = new DatabaseSync(snapshotFile, { readOnly: true, timeout: 2_000 })
      try {
        source.exec('PRAGMA trusted_schema=OFF')
        assertImportSchema(source)
        const metas = source.prepare('SELECT cascade_id FROM trajectory_meta').all()
        if (metas.length !== 1 || metas[0].cascade_id !== sourceNativeId) {
          throw makeImportError('Native AGY conversation identity mismatch', 'AGY_INCOMPATIBLE_NATIVE_SESSION')
        }
        source.prepare('VACUUM INTO ?').run(tmp)
      } finally {
        source.close()
      }
    })

    let checkpoint
    let fingerprint
    const clone = new DatabaseSync(tmp)
    try {
      clone.exec('PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE')
      try {
        assertImportSchema(clone)
        const metas = clone.prepare('SELECT cascade_id FROM trajectory_meta').all()
        if (metas.length !== 1 || metas[0].cascade_id !== sourceNativeId) {
          throw makeImportError('Cloned AGY conversation identity mismatch', 'AGY_INCOMPATIBLE_NATIVE_SESSION')
        }
        clone.prepare('UPDATE trajectory_meta SET cascade_id = ?, trajectory_id = ?').run(adoptedNativeId, newTrajectoryId)
        rebindHistory(clone, newTrajectoryId, adoptedNativeId)
        if (clone.prepare('PRAGMA quick_check').get().quick_check !== 'ok') {
          throw makeImportError('Cloned AGY conversation failed integrity check', 'AGY_CLONE_FAILED')
        }
        checkpoint = highWaterMarks(clone)
        if (!Number.isSafeInteger(checkpoint.steps) || checkpoint.steps <= 0) {
          throw makeImportError('Cloned AGY conversation contains no steps', 'AGY_INCOMPATIBLE_NATIVE_SESSION')
        }
        fingerprint = prefixFingerprint(clone, checkpoint)
        clone.exec('COMMIT')
      } catch (error) {
        try { clone.exec('ROLLBACK') } catch { /* ignore */ }
        throw error
      }
    } finally {
      clone.close()
    }

    if (digest) {
      appendFileSync(
        `${target}.checkpoints`,
        `${JSON.stringify({ digest, checkpoint, fingerprint })}\n`,
        { mode: 0o600 },
      )
    }
    renameSync(tmp, target)
    return { adoptedNativeId, trajectoryId: newTrajectoryId, checkpoint, fingerprint, storePath: target }
  } catch (error) {
    for (const suffix of ['', '-journal', ...STORE_SIDECARS]) rmSync(`${tmp}${suffix}`, { force: true })
    rmSync(`${target}.checkpoints`, { force: true })
    throw error
  }
}

async function resolveDefaultAgyModel(ctx) {
  try {
    const defaultSel = await ctx?.get?.('agentDefaultModel')?.getSelection?.()
    if (defaultSel?.provider === AGY_PROVIDER_ID && typeof defaultSel.model === 'string' && defaultSel.model) {
      return {
        provider: AGY_PROVIDER_ID,
        model: defaultSel.model,
        ...(defaultSel.reasoningEffort ? { reasoningEffort: defaultSel.reasoningEffort } : {}),
      }
    }
  } catch {
    /* ignore */
  }
  try {
    const models = await ctx?.get?.('llm')?.listModels?.(AGY_PROVIDER_ID)
    const first = Array.isArray(models) ? models.find((m) => typeof m?.id === 'string' && m.id) : null
    if (first) return { provider: AGY_PROVIDER_ID, model: first.id }
  } catch {
    /* ignore */
  }
  return { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' }
}

function resolveSessionCreateRequest(ctx, { cwd, presetId }) {
  const request = { agentPreset: presetId }
  if (typeof cwd === 'string' && cwd && existsSync(cwd)) {
    const resolvedCwd = path.resolve(cwd)
    try {
      const workspaces = ctx?.get?.('workspaceRegistry')?.list?.() ?? []
      const match = workspaces.find((ws) => typeof ws?.path === 'string' && path.resolve(ws.path) === resolvedCwd)
      if (match?.id) {
        request.workspaceId = match.id
        return request
      }
    } catch {
      /* ignore workspace lookup failure */
    }
    request.cwd = resolvedCwd
  }
  return request
}

/**
 * Full end-to-end orchestration for importing one native AGY conversation into
 * a fresh DSH 0.3.0-rc.2 session with full copy-on-import isolation.
 */
export async function importNativeSession({
  ctx,
  config,
  stateStore,
  sourceNativeId,
  presetId = 'agy-native',
  createSession,
}) {
  if (!isValidNativeUuid(sourceNativeId)) {
    throw makeImportError('Invalid native AGY conversation UUID', 'AGY_INVALID_NATIVE_ID')
  }
  if (!isAllowedImportPreset(presetId)) {
    throw makeImportError(`Unsupported import preset "${presetId}"`, 'AGY_INVALID_PRESET')
  }
  if (!stateStore) {
    throw makeImportError('AGY state store unavailable', 'AGY_IMPORT_UNAVAILABLE')
  }

  const existing = stateStore.getImportedSource?.(sourceNativeId)
  if (existing) {
    throw makeImportError(`Native AGY session "${sourceNativeId}" was already imported`, 'AGY_ALREADY_IMPORTED', { existing })
  }
  if (stateStore.isReferenced?.(sourceNativeId)) {
    throw makeImportError('Conversation is already managed by agy2dsh', 'AGY_SOURCE_ALREADY_MANAGED')
  }

  const geminiDir = config?.acp?.geminiDir || defaultGeminiDir()
  const appDataDir = config?.acp?.appDataDir || DEFAULT_APP_DATA_DIR

  const inspected = inspectNativeConversation({ geminiDir, appDataDir, nativeId: sourceNativeId, readSteps: true })
  if (!inspected) {
    throw makeImportError('Native AGY conversation is empty, plugin-owned, or incompatible', 'AGY_INCOMPATIBLE_NATIVE_SESSION')
  }

  const isAgyNative = presetId === 'agy-native'
  const mode = isAgyNative ? 'agy-native' : 'dsh-bridge'
  const selectedModel = await resolveDefaultAgyModel(ctx)
  const { events, turns } = projectNativeStepsToEvents({
    steps: inspected.decodedSteps ?? [],
    boundary: inspected.boundary,
    mode,
    provider: selectedModel.provider,
    model: selectedModel.model,
  })
  if (events.length === 0) {
    throw makeImportError('Native AGY conversation has no projectable messages', 'AGY_INCOMPATIBLE_NATIVE_SESSION')
  }

  let session
  let agent
  let sessionId
  if (typeof createSession === 'function') {
    const created = await createSession({ cwd: inspected.cwd, presetId, title: inspected.title })
    session = created.session
    agent = created.agent
    sessionId = created.sessionId ?? session?.id
  } else {
    const controller = ctx?.get?.('sessionController')
    if (!controller?.create) {
      throw makeImportError('DSH sessionController is unavailable', 'AGY_IMPORT_UNAVAILABLE')
    }
    const created = await controller.create(resolveSessionCreateRequest(ctx, { cwd: inspected.cwd, presetId }))
    sessionId = created.sessionId
    session = ctx.get('sessions')?.get?.(sessionId)
    agent = ctx.get('agents')?.get?.(sessionId)
  }

  if (!session || !sessionId) {
    throw makeImportError('Created DSH session is not live', 'AGY_IMPORT_FAILED')
  }

  let cloned
  let marked = false
  try {
    for (const args of events) {
      session.append(...args)
    }

    const titleService = ctx?.get?.('sessionTitle')
    if (titleService?.rename && inspected.title) {
      try {
        titleService.rename(session, inspected.title)
      } catch {
        session.append('session/title', { title: inspected.title, messageSeqs: [], source: { kind: 'user' } })
      }
    } else if (inspected.title) {
      session.append('session/title', { title: inspected.title, messageSeqs: [], source: { kind: 'user' } })
    }

    if (agent?.model?.select) {
      agent.model.select(selectedModel)
    } else {
      session.append('model/selection', { ...selectedModel })
    }

    const derivedMessages = typeof session.deriveMessages === 'function' ? session.deriveMessages() : []
    const digest = transcriptDigest(splitSystemAndConversation({ messages: derivedMessages }).messages)

    cloned = cloneNativeConversationStore({
      geminiDir,
      appDataDir,
      sourceNativeId,
      digest: isAgyNative ? digest : undefined,
    })

    if (typeof ctx?.get?.('sessions')?.flush === 'function') {
      await ctx.get('sessions').flush(session)
    }

    if (isAgyNative) {
      const nativeCheckpoint = {
        conversationId: cloned.adoptedNativeId,
        digest,
        checkpoint: cloned.checkpoint,
        appDataDir,
      }
      if (typeof agent?.adoptImportedNativeSession === 'function') {
        await agent.adoptImportedNativeSession({
          nativeId: cloned.adoptedNativeId,
          nativeCheckpoint,
          selectedModel,
          turns,
          cwd: session.header?.cwd || inspected.cwd,
        })
      } else {
        const existingRecord = stateStore.get(sessionId)
        stateStore.set(
          sessionId,
          {
            nativeId: cloned.adoptedNativeId,
            binding: {
              provider: selectedModel.provider,
              model: selectedModel.model,
              ...(selectedModel.reasoningEffort ? { reasoningEffort: selectedModel.reasoningEffort } : {}),
              identity: false,
            },
            presetId: 'agy-native',
            group: 'agy-native',
            dshNativeMode: null,
            experimental: false,
            appliedCompactionId: null,
            nativeCheckpoint,
            acceptedNativeCheckpoint: null,
            nativeImport: null,
            nativeReplayPending: false,
            nativeContextDirty: false,
            historyIncomplete: false,
            cwd: session.header?.cwd || inspected.cwd || process.cwd(),
          },
          {
            expectedRevision: existingRecord?.revision ?? 0,
            resources: [
              { geminiDir, appDataDir, nativeId: cloned.adoptedNativeId, owned: true, kind: 'current' },
              { geminiDir, appDataDir, nativeId: cloned.adoptedNativeId, owned: true, kind: 'checkpoint' },
            ],
            scope: 'native',
          },
        )
      }
    } else {
      // DSH bridge modes keep the isolated VACUUM INTO clone retained under
      // the DSH session so it is cleaned up automatically when the session is
      // deleted, while never binding it as an AgyAcpAgent nativeId.
      stateStore.retain(
        sessionId,
        { geminiDir, appDataDir, nativeId: cloned.adoptedNativeId, owned: true, kind: 'imported-snapshot' },
        { scope: 'import' },
      )
    }

    stateStore.markImportedSource({
      sourceNativeId,
      dshSessionId: sessionId,
      adoptedNativeId: cloned.adoptedNativeId,
      presetId,
    })
    marked = true

    return {
      sessionId,
      presetId,
      mode,
      title: inspected.title,
      sourceNativeId,
      adoptedNativeId: cloned.adoptedNativeId,
      projectedMessages: derivedMessages.length,
      steps: inspected.steps,
    }
  } catch (error) {
    if (marked) {
      try { stateStore.unmarkImportedSource?.(sourceNativeId) } catch { /* ignore */ }
    }
    if (cloned?.adoptedNativeId) {
      await deleteConversation(geminiDir, cloned.adoptedNativeId, appDataDir).catch(() => {})
    }
    throw error
  }
}
