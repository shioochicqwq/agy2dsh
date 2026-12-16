import { installStandardToolOrigins } from './dsh-native/standard-tool-origins.mjs'
import { installLegacyNativeSource } from './dsh-plugin/legacy-native-source.mjs'
/**
 * agy2dsh — Official DSH 0.3.0-rc.2 plugin entry.
 *
 * Converges Antigravity ACP, DSH 0.3.0-rc.2 Native modes, scoped Pareto
 * improvements (Pi edits[], no observation tax, Standard-only progressive
 * disclosure), frozen Experimental E2, external turn-boundary compactor,
 * OMP-referenced DSH permission presets, and unmodified upstream `dsh-Go`
 * remote compatibility into one installable DSH bundle.
 */
import { createRequire } from 'node:module'
import { importHostModule } from './node-runtime.mjs'
import { AGY2DSH_VERSION } from './version.mjs'
import { createHostActionHandler, HOST_ACTION_PATH } from './webui/host-actions.mjs'
import { readSettings, settingsSchema } from './webui/schema.mjs'
import { normalizeConfig, resolveEffectiveSessionPolicy, DSH_PINNED_VERSION, AGY_PROVIDER_ID } from './config.mjs'
import { HARNESS_GROUPS, DSH_NATIVE_MODES, ALL_PRESETS, newSessionPresetId, parsePresetId, isAgyManagedPresetId, isRetiredAgyPresetId, getPresetDescriptor } from './harness-groups.mjs'
import { isNativeAgyAgent } from './dsh-plugin/agent-factory.mjs'
import { AgyStateStore, defaultStateFile } from './acp/state-store.mjs'
import { collectConversations, retainNativeSources, retainReplayHistory, watchSessionDeletion } from './acp/conversation-lifetime.mjs'
import { defaultGeminiDir, inspectAgyBinary, resolveAgyBinary, updateAgyBinary } from './acp/agy-binary.mjs'
import { COMPATIBLE_AGY, prepareRuntime } from './acp/compatible-runtime.mjs'
import { ensureBridgeAgentDefinition } from './acp/agy-bridge-host.mjs'
import { inspectAgyAuth, runNativeAgyLogin, formatLoginGuidance } from './acp/agy-auth.mjs'
import { inspectDshGoCompatibility, UPSTREAM_DSH_GO } from './dsh-plugin/remote-compat.mjs'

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
      wire.effect(() => () => lifecycle.abort())
      // Prepare asynchronously on a live host. dump-config and CLI metadata
      // lookups must not download binaries or change a user's AGY files.
      const warm = () => void prepare().catch(error => wire.get('logger')?.warn?.(`agy2dsh: ${error.message}`))
      warm()
      const handle = createHostActionHandler(current, {
        catalogStatus: api.catalogStatus,
        refreshModels,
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
  inspectAgyAuth,
  inspectAgyBinary,
  inspectDshGoCompatibility,
  isAgyManagedPresetId,
  normalizeConfig,
  parsePresetId,
  resolveAgyBinary,
  resolveEffectiveSessionPolicy,
  runNativeAgyLogin,
  updateAgyBinary,
}
