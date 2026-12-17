/**
 * Centralized orthogonal configuration for agy2dsh.
 *
 * Orthogonal dimensions:
 *   1. Harness selection (2 groups: agy-native, dsh-native:<mode>,
 *      PLUS any third-party / stock DSH preset using the `antigravity-acp` provider)
 *   2. Permission preset & optional OS sandbox (read-only / workspace-write / danger-full-access)
 *   3. Compactor mode (native vs external; DSH Native & third-party presets use DSH `ctx.compaction`)
 *   4. Remote compatibility (upstream ccch1mneyyy/dsh-Go via native dsh web / ds-harness-remote)
 *
 * Explicitly distinguishes AGY Native's default native baseline from any
 * user-configured orthogonal overrides.
 */
import { isValidPermissionPreset } from './acp/agy-sandbox.mjs'
import {
  NATIVE_COMPACT_MAX_OVERRIDE,
  isValidAutoCompactOverride,
} from './acp/agy-pressure-hint.mjs'
import { DSH_NATIVE_MODES, isValidPresetId, newSessionPresetId, parsePresetId } from './harness-groups.mjs'
import { DSH_PINNED_VERSION } from './version.mjs'

export { DSH_PINNED_VERSION }
export const AGY_PROVIDER_ID = 'antigravity-acp'
export const DEFAULT_APP_DATA_DIR = 'antigravity-cli'

export const PROGRESSIVE_DISCLOSURE_MODES = Object.freeze(['native', 'fallback'])
export const FILE_EDIT_BACKENDS = Object.freeze(['pi', 'stock', 'external'])
export const MCP_CHANNEL_MODES = Object.freeze(['auto', 'unified', 'dual'])
export const SUMMARIZATION_SCOPES = Object.freeze(['agy-native', 'all'])
export const NATIVE_CHECKPOINT_POLICIES = Object.freeze(['ask', 'dsh-recompact', 'keep-agy'])

export const DEFAULT_CONFIG = Object.freeze({
  defaultPreset: 'agy-native',
  acp: Object.freeze({
    // When unset, resolved dynamically via agy-binary.mjs (AGY_BIN -> PATH -> ~/.local/bin/agy -> managed dir).
    executable: process.env.AGY_BIN || process.env.PI_AGY_PATH || undefined,
    autoInstall: false,
    geminiDir: undefined,
    appDataDir: DEFAULT_APP_DATA_DIR,
    logDir: undefined,
    // 0 = no default prompt turn/idle timeout (long shell/test/thinking/approval waits are valid).
    // Set an explicit positive ms value only if you want a hard per-turn deadline.
    turnTimeoutMs: 0,
    idleStopMs: 10 * 60_000,
    maxConcurrentAuxiliary: 2,
    // 'native': delegate lazy tool disclosure to AGY native MCP lazy loading + call_mcp_tool + read_resource
    //           and use notifications/tools/list_changed for same-PID dynamic tool updates.
    // 'fallback': explicit legacy fallback using DSH discover_tools + filtered eager tools.
    progressiveDisclosure: 'native',
    standardAutoDefer: true,
    // 'auto': AGY >= 1.5.26 uses a single unified ACP MCP server (`dsh-tools`) with per-tool
    //         `_meta["antigravity/alwaysLoad"]` (no `--ide-mcp-port` or `nc` required);
    //         AGY < 1.5.26 falls back to the 1.5.25 dual-channel (`--ide-mcp-port` + `dsh-deferred`).
    mcpChannelMode: 'auto',
  }),
  permission: Object.freeze({
    defaultPreset: 'workspace-write',
    allowDangerFullAccess: true,
    sandbox: Object.freeze({
      enabled: false,
      executable: undefined,
      extraWritable: Object.freeze([]),
    }),
  }),
  compactor: Object.freeze({
    // A hint consumed by AGY where supported; not a proven ACP disabler.
    nativeAutoCompactOverride: NATIVE_COMPACT_MAX_OVERRIDE,
    // Default to low-risk original AGY binary (zero binary patch); opt in to
    // `true` for the optional `dsh-guarded` hard-block copy.
    interceptNativeAutoCheckpoint: false,
    nativeCheckpointPolicy: 'ask',
    summarizationProvider: '',
    summarizationModel: '',
    summarizationScope: 'agy-native',
    fallbackEnabled: true,
    // Route used to summarize when the AGY replay budget rejects the history.
    // Empty means "the deployment default model", read from the host.
    fallbackProvider: '',
    fallbackModel: '',
  }),
  remote: Object.freeze({
    // Upstream ccch1mneyyy/dsh-Go connects via native dsh web HTTP/WS or ds-harness-remote plugin.
    dshGoCompat: true,
    dsHarnessRemoteServerUrl: 'https://dsh.r2049.cn',
  }),
  stateFile: undefined,
})

function clampInt(value, fallback, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback
}

export function normalizeConfig(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const defaultPreset = isValidPresetId(input.defaultPreset)
    ? newSessionPresetId(input.defaultPreset)
    : DEFAULT_CONFIG.defaultPreset

  const rawAcp = input.acp && typeof input.acp === 'object' ? input.acp : {}
  const acp = {
    executable: typeof rawAcp.executable === 'string' && rawAcp.executable.trim()
      ? rawAcp.executable.trim()
      : DEFAULT_CONFIG.acp.executable,
    autoInstall: rawAcp.autoInstall === true,
    geminiDir: typeof rawAcp.geminiDir === 'string' && rawAcp.geminiDir.trim()
      ? rawAcp.geminiDir.trim()
      : undefined,
    appDataDir: typeof rawAcp.appDataDir === 'string' && rawAcp.appDataDir.trim()
      ? rawAcp.appDataDir.trim()
      : DEFAULT_CONFIG.acp.appDataDir,
    logDir: typeof rawAcp.logDir === 'string' && rawAcp.logDir.trim()
      ? rawAcp.logDir.trim()
      : undefined,
    // Host-only opt-in for a dedicated, keyless, owner-operated Gemini gateway.
    nativeStepEndpoint: typeof rawAcp.nativeStepEndpoint === 'string' && rawAcp.nativeStepEndpoint.trim()
      ? rawAcp.nativeStepEndpoint.trim() : undefined,
    nativeInvocationHooks: rawAcp.nativeInvocationHooks !== false && !rawAcp.nativeStepEndpoint,
    turnTimeoutMs: rawAcp.turnTimeoutMs === 0 || rawAcp.turnTimeoutMs === null
      ? 0
      : clampInt(rawAcp.turnTimeoutMs, DEFAULT_CONFIG.acp.turnTimeoutMs, 10_000, 86_400_000),
    idleStopMs: clampInt(rawAcp.idleStopMs, DEFAULT_CONFIG.acp.idleStopMs, 1_000, 3_600_000),
    maxConcurrentAuxiliary: clampInt(rawAcp.maxConcurrentAuxiliary, DEFAULT_CONFIG.acp.maxConcurrentAuxiliary, 1, 16),
    progressiveDisclosure: PROGRESSIVE_DISCLOSURE_MODES.includes(rawAcp.progressiveDisclosure)
      ? rawAcp.progressiveDisclosure
      : DEFAULT_CONFIG.acp.progressiveDisclosure,
    standardAutoDefer: rawAcp.standardAutoDefer !== false,
    mcpChannelMode: MCP_CHANNEL_MODES.includes(rawAcp.mcpChannelMode)
      ? rawAcp.mcpChannelMode
      : DEFAULT_CONFIG.acp.mcpChannelMode,
  }

  const rawPerm = input.permission && typeof input.permission === 'object' ? input.permission : {}
  const rawSandbox = rawPerm.sandbox && typeof rawPerm.sandbox === 'object' ? rawPerm.sandbox : {}
  const permPreset = isValidPermissionPreset(rawPerm.defaultPreset)
    ? rawPerm.defaultPreset
    : DEFAULT_CONFIG.permission.defaultPreset
  const permission = {
    defaultPreset: permPreset,
    allowDangerFullAccess: rawPerm.allowDangerFullAccess !== false,
    sandbox: {
      enabled: rawSandbox.enabled === true,
      executable: typeof rawSandbox.executable === 'string' && rawSandbox.executable.trim()
        ? rawSandbox.executable.trim()
        : undefined,
      extraWritable: Array.isArray(rawSandbox.extraWritable)
        ? rawSandbox.extraWritable.filter((p) => typeof p === 'string' && p.trim().length > 0)
        : [],
    },
  }

  const rawComp = input.compactor && typeof input.compactor === 'object' ? input.compactor : {}
  const nativeAutoCompactOverride = rawComp.nativeAutoCompactOverride === ''
    ? ''
    : (isValidAutoCompactOverride(rawComp.nativeAutoCompactOverride) ? rawComp.nativeAutoCompactOverride.trim() : DEFAULT_CONFIG.compactor.nativeAutoCompactOverride)
  const summarizeProvider = typeof rawComp.summarizationProvider === 'string' ? rawComp.summarizationProvider.trim() : ''
  const summarizeModel = typeof rawComp.summarizationModel === 'string' ? rawComp.summarizationModel.trim() : ''
  const fallbackProvider = typeof rawComp.fallbackProvider === 'string' ? rawComp.fallbackProvider.trim() : ''
  const fallbackModel = typeof rawComp.fallbackModel === 'string' ? rawComp.fallbackModel.trim() : ''
  const compactor = {
    nativeAutoCompactOverride,
    interceptNativeAutoCheckpoint: rawComp.interceptNativeAutoCheckpoint === true,
    nativeCheckpointPolicy: NATIVE_CHECKPOINT_POLICIES.includes(rawComp.nativeCheckpointPolicy)
      ? rawComp.nativeCheckpointPolicy
      : DEFAULT_CONFIG.compactor.nativeCheckpointPolicy,
    nativeCheckpointExecutable: typeof rawComp.nativeCheckpointExecutable === 'string' ? rawComp.nativeCheckpointExecutable.trim() : '',
    nativeCheckpointSha256: typeof rawComp.nativeCheckpointSha256 === 'string' ? rawComp.nativeCheckpointSha256.trim().toLowerCase() : '',
    summarizationProvider: summarizeProvider && summarizeModel ? summarizeProvider : '',
    summarizationModel: summarizeProvider && summarizeModel ? summarizeModel : '',
    summarizationScope: SUMMARIZATION_SCOPES.includes(rawComp.summarizationScope)
      ? rawComp.summarizationScope
      : DEFAULT_CONFIG.compactor.summarizationScope,
    fallbackEnabled: rawComp.fallbackEnabled !== false,
    fallbackProvider: fallbackProvider && fallbackModel ? fallbackProvider : '',
    fallbackModel: fallbackProvider && fallbackModel ? fallbackModel : '',
  }

  const rawRemote = input.remote && typeof input.remote === 'object' ? input.remote : {}
  const remote = {
    dshGoCompat: rawRemote.dshGoCompat !== false,
    dsHarnessRemoteServerUrl: typeof rawRemote.dsHarnessRemoteServerUrl === 'string' && rawRemote.dsHarnessRemoteServerUrl.trim()
      ? rawRemote.dsHarnessRemoteServerUrl.trim()
      : DEFAULT_CONFIG.remote.dsHarnessRemoteServerUrl,
  }

  const stateFile = typeof input.stateFile === 'string' && input.stateFile.trim()
    ? input.stateFile.trim()
    : undefined

  return {
    dshPinnedVersion: DSH_PINNED_VERSION,
    defaultPreset,
    enhancements: {
      useStockDshMode: input.enhancements?.useStockDshMode !== false,
      fileEditBackend: FILE_EDIT_BACKENDS.includes(input.enhancements?.fileEditBackend)
        ? input.enhancements.fileEditBackend : 'pi',
    },
    prompt: { identity: { enabled: input.prompt?.identity?.enabled !== false } },
    acp,
    permission,
    compactor,
    remote,
    stateFile,
  }
}

/** Preserve an existing administrator pin. Automatic preparation handles empty settings. */
export function nativeCheckpointBinary(config) {
  const { interceptNativeAutoCheckpoint, nativeCheckpointExecutable, nativeCheckpointSha256 } = config.compactor
  return interceptNativeAutoCheckpoint && (nativeCheckpointExecutable || nativeCheckpointSha256)
    ? { path: nativeCheckpointExecutable, sha256: nativeCheckpointSha256 } : undefined
}

/**
 * E2 is the frozen experimental entry. Product AGY-backed agents use DSH's
 * compaction and deployed Permission service; only the OS adapter remains here.
 */
export function resolveEffectiveSessionPolicy(config, { presetId, permissionPreset } = {}) {
  const parsed = parsePresetId(presetId ?? config.defaultPreset)
  const frozen = parsed.frozenArm === 'e2'
  const effectivePermission = isValidPermissionPreset(permissionPreset)
    ? permissionPreset
    : config.permission.defaultPreset
  return {
    presetId: parsed.presetId,
    group: parsed.group,
    dshNativeMode: parsed.dshNativeMode,
    experimental: parsed.experimental,
    permissionPreset: effectivePermission,
    sandbox: config.permission.sandbox,
    compactor: {
      mode: frozen ? 'frozen-native' : 'dsh',
      enabled: !frozen,
      nativeAutoCompactOverride: frozen ? '' : config.compactor.nativeAutoCompactOverride,
    },
  }
}

/** Production Cordis consumers use the single root config. Direct test/SDK
 * construction can still provide a standalone config without that service. */
export function resolveSharedConfig(ctx, fallback = {}) {
  return ctx?.get?.('agy2dsh')?.config ?? normalizeConfig(fallback)
}

export { DSH_NATIVE_MODES }
