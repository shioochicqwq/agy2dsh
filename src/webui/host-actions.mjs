import { mkdir, statfs } from 'node:fs/promises'
import { dirname } from 'node:path'
import { tmpdir } from 'node:os'
import {
  defaultManagedBinDir, inspectAgyBinary, parseSemver, supportsNativePerToolMcpEagerness, updateAgyBinary,
} from '../acp/agy-binary.mjs'
import { probeAgyQuota } from '../acp/agy-quota.mjs'
import { inspectAgyAuth, runNativeAgyLogin } from '../acp/agy-auth.mjs'
import { formatSafeCwd, isAllowedImportPreset, isValidNativeUuid } from '../acp/native-import.mjs'

export const HOST_ACTION_PATH = '/api/agy2dsh.host-actions'
const HEADER = 'x-agy2dsh-action'
const ACTIONS = new Set(['version', 'install', 'update', 'login', 'quota'])
const READABLE_STATUS = new Set(['authenticated', 'unauthenticated', 'expired', 'invalid'])
const MIN_FREE_BYTES = 1024 * 1024 * 1024
const MAX_REQUEST_BYTES = 512
const IMPORT_KEYS = new Set(['action', 'nativeId', 'presetId'])

function sanitizeNativeSessionSummary(item) {
  return {
    nativeId: item.nativeId,
    title: typeof item.title === 'string' ? item.title : '',
    preview: typeof item.preview === 'string' ? item.preview : '',
    cwdLabel: item.cwdLabel ?? formatSafeCwd(item.cwd),
    steps: Number.isSafeInteger(item.steps) ? item.steps : 0,
    updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : null,
    usage: item.usage && typeof item.usage === 'object' ? {
      input: item.usage.input ?? 0,
      output: item.usage.output ?? 0,
      cacheRead: item.usage.cacheRead ?? 0,
      total: item.usage.total ?? 0,
    } : null,
    maxContextTokens: Number.isSafeInteger(item.maxContextTokens) ? item.maxContextTokens : null,
    estimatedTokensUsed: Number.isSafeInteger(item.estimatedTokensUsed) ? item.estimatedTokensUsed : null,
    hasCheckpoint: item.hasCheckpoint === true,
    imported: item.imported ? {
      dshSessionId: item.imported.dshSessionId,
      presetId: item.imported.presetId,
      importedAt: item.imported.importedAt,
    } : null,
  }
}

function mapImportError(error) {
  switch (error?.code) {
    case 'AGY_ALREADY_IMPORTED':
    case 'AGY_SOURCE_ALREADY_MANAGED':
      return reply(409, { ok: false, code: 'already-imported' })
    case 'AGY_NATIVE_SESSION_NOT_FOUND':
      return reply(404, { ok: false, code: 'native-session-not-found' })
    case 'AGY_INCOMPATIBLE_NATIVE_SESSION':
      return reply(422, { ok: false, code: 'incompatible-native-session' })
    case 'AGY_INVALID_NATIVE_ID':
      return reply(400, { ok: false, code: 'invalid-native-id' })
    case 'AGY_INVALID_PRESET':
      return reply(400, { ok: false, code: 'invalid-preset' })
    case 'AGY_IMPORT_UNAVAILABLE':
      return reply(503, { ok: false, code: 'import-unavailable' })
    case 'AGY_SQLITE_SCHEMA_INCOMPATIBLE':
      return reply(422, { ok: false, code: 'AGY_SQLITE_SCHEMA_INCOMPATIBLE', stage: 'schema' })
    case 'AGY_SQLITE_PROTOBUF_INCOMPATIBLE':
      return reply(422, { ok: false, code: 'AGY_SQLITE_PROTOBUF_INCOMPATIBLE', stage: 'protobuf' })
    default:
      return reply(500, { ok: false, code: 'import-failed' })
  }
}

export function hostActionPolicy(env = process.env) {
  const raw = env.AGY2DSH_WEB_ACTION_ORIGIN
  const actions = new Set((env.AGY2DSH_WEB_ACTIONS ?? '').split(',').map((x) => x.trim()).filter((x) => ACTIONS.has(x)))
  if (!raw) return { origin: undefined, actions: new Set() }
  try {
    const normalized = new URL(raw)
    if (normalized.origin !== raw || (normalized.protocol !== 'https:' &&
        !(normalized.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(normalized.hostname)))) {
      return { origin: undefined, actions: new Set() }
    }
    return { origin: raw, actions }
  } catch {
    return { origin: undefined, actions: new Set() }
  }
}

const reply = (status, body) => Response.json(body, {
  status,
  headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
})
const unsupported = () => reply(403, { ok: false, code: 'disabled-by-host' })
const numericVersion = (value) => parseSemver(value)?.join('.') ?? null

async function requireFreeSpace(directory) {
  for (const target of [directory, tmpdir()]) {
    let path = target
    while (true) {
      try {
        const stats = await statfs(path)
        if (stats.bavail * stats.bsize < MIN_FREE_BYTES) throw new Error('agy-install-insufficient-space')
        break
      } catch (error) {
        if (error.code !== 'ENOENT' || path === dirname(path)) throw error
        path = dirname(path)
      }
    }
  }
  await mkdir(directory, { recursive: true, mode: 0o700 })
}

/**
 * Mounted only on DSH's authenticated browser connection. No caller-provided
 * argv, paths, URLs, environment, or export of credential metadata. A host
 * administrator must opt in to process/installation actions at an exact
 * browser Origin (HTTPS or loopback HTTP).
 */
export function createHostActionHandler(getConfig, {
  policy = hostActionPolicy(),
  inspectBinary = inspectAgyBinary,
  sqliteStatus,
  catalogStatus,
  refreshModels,
  listNativeSessions,
  importNativeSession,
  isWritable = () => true,
  inspectAuth = inspectAgyAuth,
  update = updateAgyBinary,
  login = runNativeAgyLogin,
  readQuota = probeAgyQuota,
  preflight = requireFreeSpace,
  interactive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
} = {}) {
  let busy = false
  let nextQuotaAt = 0
  let versionSnapshot
  const importingIds = new Set()
  const authorized = (req, action) => Boolean(policy.origin && req.headers.get('origin') === policy.origin && policy.actions.has(action))
  return async function handle(req) {
    if (req.method !== 'POST' || req.headers.get(HEADER) !== '1' ||
        req.headers.get('sec-fetch-site') === 'cross-site' ||
        req.headers.get('content-type')?.split(';')[0] !== 'application/json') {
      return reply(403, { ok: false, code: 'invalid-request-context' })
    }
    const reader = req.body?.getReader()
    if (!reader) return reply(400, { ok: false, code: 'invalid-request' })
    let input
    try {
      const chunks = []
      let bytes = 0
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        bytes += value.byteLength
        if (bytes > MAX_REQUEST_BYTES) return reply(413, { ok: false, code: 'oversized-request' })
        chunks.push(value)
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
      input = JSON.parse(text)
    } catch {
      return reply(400, { ok: false, code: 'invalid-request' })
    } finally {
      reader.releaseLock()
    }
    if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.action !== 'string') {
      return reply(400, { ok: false, code: 'invalid-request' })
    }

    const { action } = input
    const keys = Object.keys(input)
    if (action === 'import-native-session') {
      if (keys.some((k) => !IMPORT_KEYS.has(k))) {
        return reply(400, { ok: false, code: 'invalid-request' })
      }
    } else if (keys.length !== 1) {
      return reply(400, { ok: false, code: 'invalid-request' })
    }

    const { acp } = getConfig()
    const managedDir = defaultManagedBinDir()
    if (action === 'status') {
      try {
        const probeVersion = authorized(req, 'version') &&
          (!versionSnapshot || versionSnapshot.executable !== acp.executable || Date.now() - versionSnapshot.at > 15_000)
        const binary = await inspectBinary({ executable: acp.executable, managedDir, readVersion: probeVersion })
        if (probeVersion) versionSnapshot = { executable: acp.executable, path: binary.path, at: Date.now(), version: binary.version }
        const cachedVersion = authorized(req, 'version') && versionSnapshot?.path === binary.path ? versionSnapshot?.version : undefined
        const version = numericVersion(binary.version ?? cachedVersion)
        const auth = await inspectAuth({ geminiDir: acp.geminiDir, appDataDir: acp.appDataDir })
        const sqlite = sqliteStatus?.()
        const reportedVersion = version ?? numericVersion(sqlite?.agyVersion) ?? null
        const mode = acp.mcpChannelMode
        const unified = version === null ? null : supportsNativePerToolMcpEagerness(version)
        return reply(200, {
          ok: true,
          binary: { found: binary.found === true, source: binary.source, version: reportedVersion },
          ...(sqlite ? { sqlite } : {}),
          ...(catalogStatus ? { catalog: catalogStatus() } : {}),
          auth: READABLE_STATUS.has(auth.status) ? auth.status : 'unknown',
          mcp: { configured: mode, detected: mode !== 'auto' ? mode : unified === null ? 'unknown' : unified ? 'unified' : 'dual' },
          actions: {
            ...(authorized(req, 'quota') ? { quota: binary.found } : {}),
            install: authorized(req, 'install') && !binary.found,
            update: authorized(req, 'update') && binary.source === 'managed',
            login: authorized(req, 'login') && binary.found && interactive(),
          },
        })
      } catch {
        return reply(503, { ok: false, code: 'diagnostics-unavailable' })
      }
    }
    if (action === 'quota') {
      if (!authorized(req, 'quota')) return unsupported()
      if (req.signal.aborted) return reply(409, { ok: false, code: 'cancelled' })
      if (busy || Date.now() < nextQuotaAt) return reply(429, { ok: false, code: 'quota-refresh-limited' })
      busy = true
      nextQuotaAt = Date.now() + 15_000
      try {
        const binary = await inspectBinary({ executable: acp.executable, managedDir, readVersion: true })
        req.signal.throwIfAborted()
        if (!binary.found || !binary.path) return reply(409, { ok: false, code: 'quota-missing-cli' })
        const groups = await readQuota({
          executable: binary.path, geminiDir: acp.geminiDir, appDataDir: acp.appDataDir, signal: req.signal, version: binary.version,
        })
        if (!groups.length) return reply(200, { ok: false, code: 'quota-no-data' })
        return reply(200, { ok: true, checkedAt: new Date().toISOString(), groups })
      } catch {
        if (req.signal.aborted) return reply(409, { ok: false, code: 'cancelled' })
        // AGY errors may contain sensitive filesystem or account details.
        return reply(503, { ok: false, code: 'quota-unavailable' })
      } finally {
        busy = false
      }
    }
    if (action === 'list-native-sessions') {
      if (typeof listNativeSessions !== 'function') {
        return reply(503, { ok: false, code: 'import-unavailable' })
      }
      try {
        const items = await listNativeSessions()
        return reply(200, {
          ok: true,
          writable: isWritable() !== false,
          sessions: Array.isArray(items) ? items.map(sanitizeNativeSessionSummary) : [],
        })
      } catch {
        return reply(503, { ok: false, code: 'import-unavailable' })
      }
    }
    if (action === 'import-native-session') {
      if (isWritable() === false) {
        return reply(403, { ok: false, code: 'read-only-deployment' })
      }
      if (typeof importNativeSession !== 'function') {
        return reply(503, { ok: false, code: 'import-unavailable' })
      }
      const { nativeId, presetId } = input
      if (!isValidNativeUuid(nativeId)) {
        return reply(400, { ok: false, code: 'invalid-native-id' })
      }
      if (presetId !== undefined && (typeof presetId !== 'string' || !isAllowedImportPreset(presetId))) {
        return reply(400, { ok: false, code: 'invalid-preset' })
      }
      if (req.signal.aborted) return reply(409, { ok: false, code: 'cancelled' })
      const lockKey = nativeId.toLowerCase()
      if (importingIds.has(lockKey)) {
        return reply(409, { ok: false, code: 'import-in-progress' })
      }
      importingIds.add(lockKey)
      try {
        const result = await importNativeSession({ nativeId, ...(presetId ? { presetId } : {}) })
        return reply(200, {
          ok: true,
          session: {
            sessionId: result.sessionId,
            presetId: result.presetId,
            mode: result.mode,
            title: result.title,
            sourceNativeId: result.sourceNativeId,
            projectedMessages: result.projectedMessages,
            steps: result.steps,
          },
        })
      } catch (error) {
        return mapImportError(error)
      } finally {
        importingIds.delete(lockKey)
      }
    }
    if (!['install','update','login'].includes(action)) return reply(400, { ok: false, code: 'unknown-action' })
    if (!authorized(req, action)) return unsupported()
    if (req.signal.aborted) return reply(409, { ok: false, code: 'cancelled' })
    if (busy) return reply(409, { ok: false, code: 'host-action-running' })
    busy = true
    try {
      const binary = await inspectBinary({ executable: acp.executable, managedDir, readVersion: false })
      req.signal.throwIfAborted()
      if (action === 'login') {
        if (!binary.found || !binary.path || !interactive()) {
          return reply(409, { ok: false, code: 'host-terminal-required' })
        }
        // Interactive login UI (including URL) stays in the administrator's
        // existing local host terminal. It is never returned over WebUI.
        await login({ executable: binary.path, geminiDir: acp.geminiDir, signal: AbortSignal.any([req.signal, AbortSignal.timeout(300_000)]) })
        refreshModels?.()
        return reply(200, { ok: true })
      }
      if ((action === 'install' && binary.found) || (action === 'update' && binary.source !== 'managed')) {
        return reply(409, { ok: false, code: 'managed-action-not-applicable' })
      }
      await preflight(managedDir)
      req.signal.throwIfAborted()
      const result = await update(managedDir, { force: action === 'update', signal: AbortSignal.any([req.signal, AbortSignal.timeout(300_000)]) })
      versionSnapshot = undefined
      refreshModels?.()
      return reply(200, { ok: true, version: numericVersion(result.version), installed: result.installed === true })
    } catch (error) {
      return reply(503, { ok: false, code:
        error.message === 'agy-install-insufficient-space' ? 'insufficient-space' : 'host-action-failed' })
    } finally {
      busy = false
    }
  }
}
