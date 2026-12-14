import { installStandardToolOrigins } from './dsh-native/standard-tool-origins.mjs'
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
import { AGY2DSH_VERSION } from './version.mjs'
import { createHostActionHandler, HOST_ACTION_PATH } from './webui/host-actions.mjs'
import { readSettings, settingsSchema } from './webui/schema.mjs'
import { normalizeConfig, resolveEffectiveSessionPolicy, DSH_PINNED_VERSION, AGY_PROVIDER_ID } from './config.mjs'
import { HARNESS_GROUPS, DSH_NATIVE_MODES, ALL_PRESETS, newSessionPresetId, parsePresetId, isAgyManagedPresetId } from './harness-groups.mjs'
import { AgyStateStore, defaultStateFile } from './acp/state-store.mjs'
import { inspectAgyBinary, resolveAgyBinary, updateAgyBinary } from './acp/agy-binary.mjs'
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

// 0.3.0-rc.2 has no visibility flag. Scope the picker view to Cordis's public
// member accessors. Keep the full host registry and its resume path intact.
function installPresetRoster(ctx) {
  ctx.accessor('agentPresets.remoteExportList', {
    get(registry) {
      const list = Reflect.get(Object.getPrototypeOf(registry), 'remoteExportList', registry)
      return async () => {
        const roster = await list.call(registry)
        return { ...roster, presets: roster.presets.filter(({ id }) => newSessionPresetId(id) === id) }
      }
    },
  })
  ctx.accessor('agentPresets.defaultId', {
    get(registry) {
      return newSessionPresetId(Reflect.get(Object.getPrototypeOf(registry), 'defaultId', registry))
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
  const observedContextWindows = new Map()

  const api = {
    version: AGY2DSH_VERSION,
    dshPinnedVersion: DSH_PINNED_VERSION,
    providerId: AGY_PROVIDER_ID,
    get config() { return current() },
    stateStore,
    observeContextWindow(model, size) {
      if (typeof model === 'string' && model && Number.isSafeInteger(size) && size > 0) observedContextWindows.set(model, size)
    },
    contextWindowForModel(model) { return observedContextWindows.get(model) },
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
        dshPinnedVersion: DSH_PINNED_VERSION,
        defaultPreset: config.defaultPreset,
        permission: config.permission,
        compactor: config.compactor,
        remote: {
          ...config.remote,
          upstream: UPSTREAM_DSH_GO,
          runtimeCheck: inspectDshGoCompatibility(ctx),
        },
        trackedSessions: stateStore.list().length,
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
      const handle = createHostActionHandler(current)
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
