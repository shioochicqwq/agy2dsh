import { installStandardToolOrigins } from './dsh-native/standard-tool-origins.mjs'
import { installLegacyNativeSource } from './dsh-plugin/legacy-native-source.mjs'
/**
 * agy2dsh — Official DSH 0.3.0-rc.2 plugin entry.
 *
 * Converges Antigravity ACP, DSH 0.3.0-rc.2 Native modes (stock DSH behavior
 * by default, with opt-in AGY-scoped Pi edits[] and Standard progressive
 * disclosure in Custom Mode), frozen Experimental E2, DSH turn-boundary
 * compaction, OMP-referenced DSH permission presets, and `dsh-Go` remote
 * compatibility into one installable DSH bundle.
 */
import { createRequire } from 'node:module'
import { importHostModule } from './node-runtime.mjs'
import { AGY2DSH_VERSION } from './version.mjs'
import { createHostActionHandler, HOST_ACTION_PATH } from './webui/host-actions.mjs'
import { readSettings, settingsSchema } from './webui/schema.mjs'
import { normalizeConfig, resolveEffectiveSessionPolicy, DSH_PINNED_VERSION, AGY_PROVIDER_ID } from './config.mjs'
import { HARNESS_GROUPS, DSH_NATIVE_MODES, ALL_PRESETS, newSessionPresetId, parsePresetId, isAgyManagedPresetId, isRetiredAgyPresetId, getPresetDescriptor } from './harness-groups.mjs'
import { buildEditToolDefinition } from './dsh-native/pi-edit-tool.mjs'
import { isNativeAgyAgent } from './dsh-plugin/agent-factory.mjs'
import { AgyStateStore, defaultStateFile } from './acp/state-store.mjs'
import { collectConversations, retainNativeSources, retainReplayHistory, sweepOwnedOrphanConversations, watchSessionDeletion } from './acp/conversation-lifetime.mjs'
import { defaultGeminiDir, inspectAgyBinary, resolveAgyBinary, updateAgyBinary } from './acp/agy-binary.mjs'
import { COMPATIBLE_AGY, prepareRuntime } from './acp/compatible-runtime.mjs'
import { ensureBridgeAgentDefinition } from './acp/agy-bridge-host.mjs'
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

async function rejectRetiredPreset(agentPreset) {
  const { RemoteError } = await importHostModule('@deepseek-ai/dsh-typert-protocol')
  const reason = `Preset "${agentPreset}" is available for existing sessions only. Choose AGY Native for a new session.`
  throw new RemoteError('agent-preset/invalid', reason, { agentPreset, reason })
}

async function rejectAgentLoopSwitch(agentPreset, agent) {
  const { RemoteError } = await importHostModule('@deepseek-ai/dsh-typert-protocol')
  throw new RemoteError('agent-preset/locked',
    'AGY Native and DSH presets use different agent loops. Set the target preset as the default for new tasks in Settings, then start a new session.',
    { sessionId: agent?.id, agentPreset, reason: 'agent-loop-requires-new-session' })
}

// rc.2's Remote list adds isDefault to this.list(). Mobile Remote and RCM
// consume list() directly. Resolution, mount and history use the declarations.
function installPresetRoster(ctx) {
  ctx.accessor('agentPresets.list', {
    get(registry) {
      const list = Reflect.get(Object.getPrototypeOf(registry), 'list', registry)
      return async () => (await list.call(registry)).filter(({ id }) => newSessionPresetId(id) === id)
    },
  })
  ctx.accessor('agentPresets.defaultId', {
    get(registry) {
      return newSessionPresetId(Reflect.get(Object.getPrototypeOf(registry), 'defaultId', registry))
    },
  })
  // session/create can reuse a persisted blank via resume(), bypassing the
  // factory's createAgent(). Guard the request before the host makes that choice.
  ctx.accessor('sessionController.create', {
    get(controller) {
      const create = Reflect.get(Object.getPrototypeOf(controller), 'create', controller)
      return request => isRetiredAgyPresetId(request.agentPreset)
        ? rejectRetiredPreset(request.agentPreset)
        : create.call(controller, request)
    },
  })
  ctx.accessor('agentPresets.select', {
    get(registry) {
      const select = Reflect.get(Object.getPrototypeOf(registry), 'select', registry)
      return (agent, id) => {
        if (isRetiredAgyPresetId(id) && registry.presetForSession(agent.session) !== id) return rejectRetiredPreset(id)
        const group = getPresetDescriptor(id)?.group
        const wantsNativeAgent = group === 'agy-native' || group === 'agy-optimized'
        if (isNativeAgyAgent(agent) !== wantsNativeAgent) {
          return rejectAgentLoopSwitch(id, agent)
        }
        return select.call(registry, agent, id)
      }
    },
  })
}

// Overlay Pi batch `edit` strictly inside an agent's own tool scope when:
//   1) Custom Mode is explicitly enabled (`enhancements.useStockDshMode === false`),
//   2) `fileEditBackend === 'pi'`,
//   3) The preset uses `tool-fs` edit (`standard`, `ptc`, `cordis` or legacy aliases), AND
//   4) The agent's active provider is `antigravity-acp`.
// Non-AGY sessions and Stock DSH Mode sessions always retain stock DSH `edit`.
function installAgyCustomEditOverlay(ctx, current) {
  if (typeof ctx?.on !== 'function') return
  const overlays = new WeakMap()
  const liveAgents = new Set()
  const activeProviderFor = (agent) =>
    agent?.model?.current?.()?.provider ??
    agent?.session?.requestHeader?.()?.config?.provider ??
    agent?.options?.provider
  const presetSupportsEdit = (agent) => {
    const listed = ctx.get?.('agentPresets')?.presetForSession?.(agent.session) ?? agent.session?.header?.agentPreset
    const presetId = typeof listed === 'string' ? listed : listed?.id
    const desc = presetId ? getPresetDescriptor(presetId) : undefined
    return desc?.group === 'dsh-native' && desc.dshNativeMode !== 'minimal'
  }
  const shouldOverlay = (agent) => {
    const cfg = current()
    if (cfg.enhancements.useStockDshMode !== false) return false
    if (cfg.enhancements.fileEditBackend !== 'pi') return false
    if (!agent || isNativeAgyAgent(agent)) return false
    if (!presetSupportsEdit(agent)) return false
    return activeProviderFor(agent) === AGY_PROVIDER_ID
  }
  const warnOverlay = (message) => {
    try {
      const logger = ctx.get?.('logger') ?? ctx.logger
      if (typeof logger?.warn === 'function') logger.warn(message)
      else console.warn(message)
    } catch {
      console.warn(message)
    }
  }
  const detach = (agent) => {
    const dispose = overlays.get(agent)
    if (!dispose) return
    overlays.delete(agent)
    try {
      dispose()
    } catch (error) {
      warnOverlay(`agy2dsh: failed to detach pi-edit overlay for agent "${agent?.id ?? 'unknown'}": ${error?.message ?? error}`)
    }
  }
  const sync = (agent) => {
    const tools = typeof agent?.ctx?.get === 'function' ? agent.ctx.get('tools') : undefined
    if (!tools?.register) return
    const want = shouldOverlay(agent)
    const has = overlays.has(agent)
    if (want && !has) {
      try {
        const dispose = tools.register(buildEditToolDefinition(agent.ctx))
        if (typeof dispose === 'function') overlays.set(agent, dispose)
      } catch (error) {
        warnOverlay(`agy2dsh: failed to overlay pi-edit for agent "${agent?.id ?? 'unknown'}": ${error?.message ?? error}`)
      }
    } else if (!want && has) {
      detach(agent)
    }
  }
  const offCreated = ctx.on('agent/created', ({ agent }) => { if (agent) { liveAgents.add(agent); sync(agent) } }, { global: true })
  const offDisposed = ctx.on('agent/disposed', ({ agent }) => { if (agent) { liveAgents.delete(agent); detach(agent) } }, { global: true })
  const offEvent = ctx.on('session/event', (session, event) => {
    if (event?.type !== 'model/selection') return
    const agent = ctx.get?.('agents')?.get?.(session?.id)
    if (agent) sync(agent)
  }, { global: true })
  const offConfig = ctx.on('loader/volatile-update', () => { for (const agent of liveAgents) sync(agent) })
  ctx.effect?.(() => () => {
    offCreated?.(); offDisposed?.(); offEvent?.(); offConfig?.()
    for (const agent of liveAgents) detach(agent)
    liveAgents.clear()
  }, 'agy2dsh.customEditOverlay')
}

export function apply(ctx, rawConfig = {}) {
  if (typeof ctx?.accessor === 'function' && typeof ctx?.plugin === 'function') {
    ctx.plugin(installPresetRoster)
    ctx.plugin((scope) => installStandardToolOrigins(scope))
  }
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
  installAgyCustomEditOverlay(ctx, current)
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
  }
  ctx?.on?.('loader/volatile-update', refreshModels)
  let runtime = { state: 'pending', version: COMPATIBLE_AGY, intercept: current().compactor.interceptNativeAutoCheckpoint }
  async function prepare() {
    const { acp, compactor } = current()
    const intercept = compactor.interceptNativeAutoCheckpoint
    try {
      const selected = await prepareRuntime({ executable: acp.executable, intercept })
      await ensureBridgeAgentDefinition(acp.geminiDir)
      runtime = { state: 'ready', version: selected.version, intercept }
      return selected
    } catch (error) {
      runtime = { state: error.code === 'AGY_MISSING' ? 'missing' : 'error', version: COMPATIBLE_AGY,
        intercept, code: error.code ?? 'AGY_PREPARATION_FAILED' }
      throw error
    }
  }

  const api = {
    version: AGY2DSH_VERSION,
    dshPinnedVersion: DSH_PINNED_VERSION,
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
      return applyOriginalHeadroom(api.localMaxFor(model, opts), current().compactor.interceptNativeAutoCheckpoint === true)
    },
    bindModelCatalog(adapter) {
      modelCatalog = adapter
      return () => { if (modelCatalog === adapter) modelCatalog = undefined }
    },
    catalogStatus: () => modelCatalog?.catalogStatus() ?? { source: 'idle', count: 0, observed: 0, estimated: 0, lastCall: 'unknown' },
    reportModelOutcome(model, reason) { modelCatalog?.reportModelOutcome(model, reason) },
    refreshModels,
    groups: HARNESS_GROUPS,
    dshNativeModes: DSH_NATIVE_MODES,
    presets: ALL_PRESETS,
    resolveSessionPolicy: (opts) => resolveEffectiveSessionPolicy(current(), opts),
    remoteCompatibility: () => inspectDshGoCompatibility(ctx),
    inspectBinary: () => inspectAgyBinary({ executable: current().acp.executable }),
    inspectAuth: () => { const { geminiDir, appDataDir } = current().acp; return inspectAgyAuth({ geminiDir, appDataDir }) },
    listNativeSessions: () => {
      const { geminiDir, appDataDir } = current().acp
      return scanNativeSessions({ geminiDir, appDataDir, stateStore })
    },
    importNativeSession: ({ nativeId, presetId } = {}) => importNativeSession({
      ctx,
      config: current(),
      stateStore,
      sourceNativeId: nativeId,
      presetId,
    }),
    status() {
      const config = current()
      return {
        version: AGY2DSH_VERSION,
        runtime,
        catalog: api.catalogStatus(),
        dshPinnedVersion: DSH_PINNED_VERSION,
        defaultPreset: config.defaultPreset,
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
        runtimeStatus: () => {
          const intercept = current().compactor.interceptNativeAutoCheckpoint
          if (runtime.intercept !== intercept || runtime.state === 'missing' || runtime.state === 'error') {
            const last = runtime
            runtime = { state: 'pending', version: COMPATIBLE_AGY, intercept }
            warm()
            if (last.intercept === intercept) return last
          }
          return runtime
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
  ALL_PRESETS,
  AgyStateStore,
  DSH_NATIVE_MODES,
  DSH_PINNED_VERSION,
  HARNESS_GROUPS,
  UPSTREAM_DSH_GO,
  defaultStateFile,
  formatLoginGuidance,
  importNativeSession,
  inspectAgyAuth,
  inspectAgyBinary,
  inspectDshGoCompatibility,
  isAgyManagedPresetId,
  normalizeConfig,
  parsePresetId,
  resolveAgyBinary,
  resolveEffectiveSessionPolicy,
  runNativeAgyLogin,
  scanNativeSessions,
  updateAgyBinary,
}
