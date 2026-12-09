/**
 * agy2dsh — Official DSH 0.2.3-alpha.3 plugin entry.
 *
 * Converges Antigravity ACP, DSH 0.2.3-alpha.3 Native modes, scoped Pareto
 * improvements (Pi edits[], no observation tax, Standard-only progressive
 * disclosure), frozen Experimental E2, external turn-boundary compactor,
 * OMP-referenced DSH permission presets, and unmodified upstream `dsh-Go`
 * remote compatibility into one installable DSH bundle.
 */
import { normalizeConfig, resolveEffectiveSessionPolicy, DSH_PINNED_VERSION, AGY_PROVIDER_ID } from './config.mjs'
import { HARNESS_GROUPS, DSH_NATIVE_MODES, ALL_PRESETS, parsePresetId, isAgyManagedPresetId } from './harness-groups.mjs'
import { AgyStateStore, defaultStateFile } from './acp/state-store.mjs'
import { inspectAgyBinary, resolveAgyBinary, updateAgyBinary } from './acp/agy-binary.mjs'
import { inspectAgyAuth, runNativeAgyLogin, formatLoginGuidance } from './acp/agy-auth.mjs'
import { inspectDshGoCompatibility, UPSTREAM_DSH_GO } from './dsh-plugin/remote-compat.mjs'

export const name = 'agy2dsh'
export const inject = []

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const stateStore = new AgyStateStore(config.stateFile)

  const api = {
    version: '0.2.0',
    dshPinnedVersion: DSH_PINNED_VERSION,
    providerId: AGY_PROVIDER_ID,
    config,
    stateStore,
    groups: HARNESS_GROUPS,
    dshNativeModes: DSH_NATIVE_MODES,
    presets: ALL_PRESETS,
    resolveSessionPolicy: (opts) => resolveEffectiveSessionPolicy(config, opts),
    remoteCompatibility: () => inspectDshGoCompatibility(ctx),
    inspectBinary: () => inspectAgyBinary({ executable: config.acp.executable }),
    inspectAuth: () => inspectAgyAuth({ geminiDir: config.acp.geminiDir, appDataDir: config.acp.appDataDir }),
    status() {
      return {
        version: '0.2.0',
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
