/**
 * agy2dsh — Pure Antigravity ACP LLM Provider plugin for DSH 0.3.0-rc.2/rc.3/rc.4.
 *
 * Responsibilities:
 *   - Register the `agy2dsh` host service (runtime preparation, SQLite state
 *     store, model limit persistence, read-only native session scanner/importer,
 *     and authenticated WebUI host diagnostics/actions).
 *   - Pair with `agy2dsh/llm-provider` to expose `antigravity-acp` as a
 *     standard DSH `LlmAdapter` compatible with any built-in or third-party
 *     preset, agent loop, tool plugin, and compactor.
 *
 * Does NOT bundle presets, disable stock `agent-loop`, call
 * `ctx.agents.setFactory`, or override user edit tools / compactors.
 */
import { createRequire } from 'node:module'
import { installLegacyNativeSource } from './dsh-plugin/legacy-native-source.mjs'
import { AGY2DSH_VERSION } from './version.mjs'
import { createHostActionHandler, HOST_ACTION_PATH } from './webui/host-actions.mjs'
import { readSettings, settingsSchema } from './webui/schema.mjs'
import { normalizeConfig, DSH_PINNED_VERSION, DSH_SUPPORTED_RANGE, AGY_PROVIDER_ID } from './config.mjs'
import { AgyStateStore, defaultStateFile } from './acp/state-store.mjs'
import {
  collectConversations,
  retainNativeSources,
  retainReplayHistory,
  sweepOwnedOrphanConversations,
  watchSessionDeletion,
} from './acp/conversation-lifetime.mjs'
import { defaultGeminiDir, inspectAgyBinary, resolveAgyBinary, resolveAgyRuntime, updateAgyBinary } from './acp/agy-binary.mjs'
import { ensureBridgeAgentDefinition, selfCheckAgySqlite } from './acp/agy-bridge-host.mjs'
import { inspectAgyAuth, runNativeAgyLogin, formatLoginGuidance } from './acp/agy-auth.mjs'
import { inspectDshGoCompatibility, UPSTREAM_DSH_GO } from './dsh-plugin/remote-compat.mjs'
import { applyOriginalHeadroom, defaultLocalMaxContextTokens } from './dsh-plugin/model-catalog.mjs'
import { importNativeSession, scanNativeSessions } from './acp/native-import.mjs'

export const name = 'agy2dsh'
export const inject = []

// Use the running DSH's Schema and volatile-value implementation; preserve
// optional standalone/test imports when DSH isn't installed.
function loadHostSchema() {
  for (const anchor of [import.meta.url, process.argv[1]].filter(Boolean)) {
    try { return createRequire(anchor)('@deepseek-ai/schemastery') } catch (error) {
      if (error?.code !== 'MODULE_NOT_FOUND' && error?.code !== 'ERR_INVALID_ARG_VALUE') throw error
    }
  }
}
const schema = loadHostSchema()
export const Config = schema && settingsSchema(schema)

function waitForPrepare(promise, signal) {
  if (!signal) return promise
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort)
      reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'))
    }
    signal.addEventListener('abort', abort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', abort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', abort)
        reject(error)
      },
    )
  })
}

export function apply(ctx, rawConfig = {}) {
  const current = () => normalizeConfig(readSettings(rawConfig))
  const stateStore = new AgyStateStore(current().stateFile)
  if (typeof ctx?.accessor === 'function' && typeof ctx?.plugin === 'function') {
    ctx.plugin(scope => installLegacyNativeSource(scope, stateStore))
  }
  const deletion = watchSessionDeletion(ctx, stateStore)
  ctx?.effect?.(() => async () => {
    try {
      await deletion.stop()
      await collectConversations(stateStore)
    } finally { stateStore.close() }
  }, 'agy2dsh.stateStore')
  ctx?.on?.('session/created', session => {
    // Ordinary rc.2 forks omit parentSession. Their immutable event prefix
    // can still contain replay points hidden by the current surface.
    if (!session.header?.isSeeded) return
    const { geminiDir, appDataDir } = current().acp
    const profile = { geminiDir: geminiDir || defaultGeminiDir(), appDataDir }
    // A named rewind can outlive its source before opening its first worker.
    const parent = session.header.parentSession
    const checkpoint = parent && stateStore.get(parent)?.nativeCheckpoint
    if (checkpoint?.conversationId) stateStore.retain(session.id, {
      ...profile, appDataDir: checkpoint.appDataDir ?? appDataDir, nativeId: checkpoint.conversationId, kind: 'fork',
    }, { scope: 'branch' })
    const events = session.snapshotEvents?.()
    retainNativeSources(stateStore, session.id, events, profile)
    const messages = events?.filter(e => e.type === 'assistant/message').map(e => e.data.message)
    retainReplayHistory(stateStore, session.id, messages ?? session.deriveMessages?.(), profile)
  }, { global: true })

  const observedContextWindows = new Map()
  let modelCatalog
  function refreshModels() {
    observedContextWindows.clear()
    modelCatalog?.invalidateCache()
    try { ctx?.emit?.('llm/models-updated', AGY_PROVIDER_ID) } catch { /* an observer cannot undo login */ }
    void prepare().catch(() => {})
  }
  ctx?.on?.('loader/volatile-update', refreshModels)

  const normalizeAgyVersion = (raw) => {
    const text = typeof raw === 'string' ? raw.trim() : ''
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(text)
    return match ? `${match[1]}.${match[2]}.${match[3]}` : (text || null)
  }
  let agyState = { state: 'pending', path: null, version: null, source: null }
  let sqliteCheck = { state: 'pending' }
  let prepareInFlight
  async function runPrepare() {
    const { acp } = current()
    try {
      const selected = await resolveAgyRuntime({ executable: acp.executable, autoInstall: acp.autoInstall })
      const version = normalizeAgyVersion(selected.version)
      await ensureBridgeAgentDefinition(acp.geminiDir)
      agyState = { state: 'ready', path: selected.path, version, source: selected.source }
      const verified = stateStore.getVerifiedAgyVersion?.()
      if (version && verified === version) {
        sqliteCheck = { state: 'verified', agyVersion: version, verifiedVersion: verified }
        return { ...selected, state: 'ready', version, sqlite: sqliteCheck }
      }
      const auth = await inspectAgyAuth({ geminiDir: acp.geminiDir, appDataDir: acp.appDataDir })
      if (auth?.status !== 'authenticated') {
        sqliteCheck = {
          state: 'unverified',
          agyVersion: version ?? 'unknown',
          code: 'AGY_AUTH_REQUIRED',
          stage: 'auth',
        }
        return { ...selected, state: 'ready', version, sqlite: sqliteCheck }
      }
      sqliteCheck = {
        state: 'checking',
        agyVersion: version ?? 'unknown',
        ...(verified ? { verifiedVersion: verified } : {}),
      }
      try {
        await selfCheckAgySqlite({
          executable: selected.path,
          geminiDir: acp.geminiDir,
          appDataDir: acp.appDataDir,
          agyVersion: version ?? 'unknown',
        })
        if (version) stateStore.setVerifiedAgyVersion?.(version)
        sqliteCheck = { state: 'verified', agyVersion: version ?? 'unknown' }
        return { ...selected, state: 'ready', version, sqlite: sqliteCheck }
      } catch (error) {
        const stage = error?.details?.stage ?? error?.stage ??
          (error?.code === 'AGY_SQLITE_SCHEMA_INCOMPATIBLE' ? 'schema'
            : error?.code === 'AGY_SQLITE_PROTOBUF_INCOMPATIBLE' ? 'protobuf' : undefined)
        const authRequired = error?.code === 'agy-auth-required' || error?.code === 'AGY_AUTH_REQUIRED'
        sqliteCheck = {
          state: authRequired ? 'unverified' : 'incompatible',
          agyVersion: version ?? 'unknown',
          ...(verified ? { verifiedVersion: verified } : {}),
          ...(authRequired ? { code: 'AGY_AUTH_REQUIRED', stage: 'auth' }
            : { ...(error?.code ? { code: error.code } : { code: 'AGY_SQLITE_CHECK_FAILED' }), ...(stage ? { stage } : {}) }),
          message: error?.message ?? String(error),
        }
        if (authRequired) return { ...selected, state: 'ready', version, sqlite: sqliteCheck }
        throw error
      }
    } catch (error) {
      if (agyState.state !== 'ready') {
        agyState = {
          state: error?.code === 'AGY_MISSING' ? 'missing' : 'error',
          path: null, version: null, source: null,
          code: error?.code ?? 'AGY_RESOLUTION_FAILED',
        }
        sqliteCheck = {
          state: error?.code === 'AGY_MISSING' ? 'unavailable' : 'error',
          ...(error?.code ? { code: error.code } : {}),
          message: error?.message ?? String(error),
        }
      }
      throw error
    }
  }
  function prepare(signal) {
    signal?.throwIfAborted()
    if (!prepareInFlight) {
      const operation = runPrepare()
      prepareInFlight = operation
      operation.then(
        () => { if (prepareInFlight === operation) prepareInFlight = undefined },
        () => { if (prepareInFlight === operation) prepareInFlight = undefined },
      )
    }
    return waitForPrepare(prepareInFlight, signal)
  }

  const api = {
    version: AGY2DSH_VERSION,
    dshPinnedVersion: DSH_PINNED_VERSION,
    dshSupportedRange: DSH_SUPPORTED_RANGE,
    providerId: AGY_PROVIDER_ID,
    get config() { return current() },
    prepareRuntime: prepare,
    stateStore,
    releaseDeletedSession: deletion.release,
    observeContextWindow(model, size) {
      if (typeof model === 'string' && model && Number.isSafeInteger(size) && size > 0) observedContextWindows.set(model, size)
    },
    contextWindowForModel(model) { return observedContextWindows.get(model) },
    clearContextWindows() { observedContextWindows.clear() },
    observeLocalMax(model, maxTokens) {
      if (typeof model !== 'string' || !model || !Number.isSafeInteger(maxTokens) || maxTokens <= 0) return
      if (typeof modelCatalog?.observeLocalMax === 'function') {
        modelCatalog.observeLocalMax(model, maxTokens)
        return
      }
      const prev = stateStore.getModelLocalMax(model)
      stateStore.setModelLocalMax(model, maxTokens)
      if (prev !== maxTokens) {
        try { ctx?.emit?.('llm/models-updated', AGY_PROVIDER_ID) } catch { /* ignore observer errors */ }
      }
    },
    localMaxFor(model, opts) {
      if (typeof modelCatalog?.localMaxFor === 'function') return modelCatalog.localMaxFor(model, opts)
      const stored = stateStore.getModelLocalMax(model)
      if (stored !== undefined) return stored
      return opts?.includePrior === false ? undefined : defaultLocalMaxContextTokens(model)
    },
    effectiveLocalMaxFor(model, opts) {
      if (typeof modelCatalog?.effectiveLocalMaxFor === 'function') return modelCatalog.effectiveLocalMaxFor(model, opts)
      return applyOriginalHeadroom(api.localMaxFor(model, opts))
    },
    bindModelCatalog(adapter) {
      modelCatalog = adapter
      return () => { if (modelCatalog === adapter) modelCatalog = undefined }
    },
    catalogStatus: () => modelCatalog?.catalogStatus() ?? { source: 'idle', count: 0, observed: 0, estimated: 0, lastCall: 'unknown' },
    reportModelOutcome(model, reason) { modelCatalog?.reportModelOutcome(model, reason) },
    refreshModels,
    remoteCompatibility: () => inspectDshGoCompatibility(ctx),
    inspectBinary: () => inspectAgyBinary({ executable: current().acp.executable }),
    inspectAuth: () => { const { geminiDir, appDataDir } = current().acp; return inspectAgyAuth({ geminiDir, appDataDir }) },
    listNativeSessions: () => {
      const { geminiDir, appDataDir } = current().acp
      return scanNativeSessions({ geminiDir, appDataDir, stateStore, agyVersion: agyState.version ?? 'unknown' })
    },
    importNativeSession: ({ nativeId, presetId } = {}) => importNativeSession({
      ctx,
      config: current(),
      stateStore,
      sourceNativeId: nativeId,
      presetId,
      agyVersion: agyState.version ?? 'unknown',
    }),
    status() {
      const config = current()
      return {
        version: AGY2DSH_VERSION,
        agy: agyState,
        sqlite: {
          ...sqliteCheck,
          ...(stateStore.getVerifiedAgyVersion?.() ? { verifiedVersion: stateStore.getVerifiedAgyVersion() } : {}),
        },
        catalog: api.catalogStatus(),
        dshPinnedVersion: DSH_PINNED_VERSION,
        dshSupportedRange: DSH_SUPPORTED_RANGE,
        permission: config.permission,
        compactor: config.compactor,
        remote: {
          ...config.remote,
          upstream: UPSTREAM_DSH_GO,
          runtimeCheck: inspectDshGoCompatibility(ctx),
        },
        trackedSessions: stateStore.count(),
      }
    },
  }

  if (typeof ctx?.provide === 'function') {
    try {
      ctx.provide('agy2dsh', api)
    } catch { /* ignore if service key not declared */ }
  }
  if (typeof ctx?.inject === 'function') {
    ctx.inject(['connection'], (wire) => {
      const lifecycle = new AbortController()
      const runOrphanSweep = () => {
        const { geminiDir } = current().acp
        void sweepOwnedOrphanConversations(stateStore, { geminiDir: geminiDir || defaultGeminiDir() }).catch(() => {})
      }
      const initialSweep = setTimeout(runOrphanSweep, 30_000)
      initialSweep.unref?.()
      const periodicSweep = setInterval(runOrphanSweep, 60 * 60_000)
      periodicSweep.unref?.()
      wire.effect(() => () => {
        clearTimeout(initialSweep)
        clearInterval(periodicSweep)
        lifecycle.abort()
      })
      // Prepare asynchronously on a live host. dump-config and CLI metadata
      // lookups must not download binaries or change a user's AGY files.
      const warm = () => void prepare().catch(error => wire.get('logger')?.warn?.(`agy2dsh: ${error.message}`))
      warm()
      const handle = createHostActionHandler(current, {
        catalogStatus: api.catalogStatus,
        refreshModels,
        listNativeSessions: api.listNativeSessions,
        importNativeSession: api.importNativeSession,
        isWritable: () => {
          try {
            const described = ctx.get?.('settingsController')?.describe?.()
            if (described && typeof described.writable === 'boolean') return described.writable
          } catch { /* ignore */ }
          return true
        },
        sqliteStatus: () => {
          if (agyState.state === 'missing' || agyState.state === 'error') warm()
          const { message: _message, ...safeSqlite } = sqliteCheck
          return {
            ...safeSqlite,
            ...(agyState.version ? { agyVersion: agyState.version } : {}),
            ...(stateStore.getVerifiedAgyVersion?.() ? { verifiedVersion: stateStore.getVerifiedAgyVersion() } : {}),
          }
        },
      })
      wire.connection.fetch.register({
        path: HOST_ACTION_PATH,
        methods: ['POST'],
        requestBody: 'streaming',
        fetch: (request) => handle(new Request(request, {
          signal: AbortSignal.any([request.signal, lifecycle.signal]),
        })),
      })
    })
  }
  return api
}

export {
  AGY_PROVIDER_ID,
  AgyStateStore,
  DSH_PINNED_VERSION,
  DSH_SUPPORTED_RANGE,
  UPSTREAM_DSH_GO,
  defaultStateFile,
  formatLoginGuidance,
  importNativeSession,
  inspectAgyAuth,
  inspectAgyBinary,
  inspectDshGoCompatibility,
  normalizeConfig,
  resolveAgyBinary,
  resolveAgyRuntime,
  runNativeAgyLogin,
  scanNativeSessions,
  selfCheckAgySqlite,
  updateAgyBinary,
}
