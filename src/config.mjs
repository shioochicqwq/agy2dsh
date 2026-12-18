/**
 * Centralized configuration for agy2dsh (pure Antigravity ACP LLM Provider).
 *
 * Scoped strictly to the `antigravity-acp` Provider boundary:
 *   1. ACP runtime & MCP tool bridge (`acp`)
 *   2. AGY process permission mapping & optional Linux bubblewrap sandbox (`permission`)
 *   3. AGY identity & outbound prompt compatibility (`prompt`)
 *   4. AGY compaction budget handling, optional fallback & native checkpoint policy (`compactor`)
 *   5. Remote interoperability metadata (`remote`)
 *
 * Legacy preset / agent-factory / edit-override fields from older profiles are
 * safely ignored during normalization so existing configs upgrade cleanly.
 */
import { isValidPermissionPreset } from './acp/agy-sandbox.mjs'
import {
  NATIVE_COMPACT_MAX_OVERRIDE,
  isValidAutoCompactOverride,
} from './acp/agy-pressure-hint.mjs'
import { DSH_PINNED_VERSION, DSH_SUPPORTED_RANGE, isSupportedDshVersion } from './version.mjs'

export { DSH_PINNED_VERSION, DSH_SUPPORTED_RANGE, isSupportedDshVersion }
export const AGY_PROVIDER_ID = 'antigravity-acp'
export const DEFAULT_APP_DATA_DIR = 'antigravity-cli'

export const PROGRESSIVE_DISCLOSURE_MODES = Object.freeze(['native', 'fallback'])
export const MCP_CHANNEL_MODES = Object.freeze(['auto', 'unified', 'dual'])
export const NATIVE_CHECKPOINT_POLICIES = Object.freeze(['ask', 'dsh-recompact', 'keep-agy'])

export const DEFAULT_CONFIG = Object.freeze({
  acp: Object.freeze({
    // When unset, resolved dynamically via agy-binary.mjs (AGY_BIN -> PATH -> ~/.local/bin/agy -> managed dir).
    executable: process.env.AGY_BIN || process.env.PI_AGY_PATH || undefined,
    autoInstall: false,
    geminiDir: undefined,
    appDataDir: DEFAULT_APP_DATA_DIR,
    logDir: undefined,
    // Optional isolated `--gemini-dir` view with PreInvocation / PostToolUse / Stop hooks.
    nativeInvocationHooks: false,
    // 0 = no default prompt turn/idle timeout (long shell/test/thinking/approval waits are valid).
    // Set an explicit positive ms value only if you want a hard per-turn deadline.
    turnTimeoutMs: 0,
    idleStopMs: 10 * 60_000,
    maxConcurrentAuxiliary: 2,
    // 'native': delegate lazy tool disclosure to AGY native MCP lazy loading + call_mcp_tool + read_resource
    //           and use notifications/tools/list_changed for same-PID dynamic tool updates.
    // 'fallback': explicit legacy fallback keeping tools eager when no discover_tools surface exists.
    progressiveDisclosure: 'native',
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
  prompt: Object.freeze({
    identity: Object.freeze({
      enabled: true,
    }),
  }),
  compactor: Object.freeze({
    // A hint consumed by AGY where supported; not a proven ACP disabler.
    nativeAutoCompactOverride: NATIVE_COMPACT_MAX_OVERRIDE,
    // Default to low-risk original AGY binary (zero binary patch); opt in to
    // `true` for the optional `dsh-guarded` hard-block copy.
    interceptNativeAutoCheckpoint: false,
    nativeCheckpointPolicy: 'ask',
    fallbackEnabled: true,
    // Route used to summarize when the AGY replay budget rejects the history.
    // Empty means "the deployment default model", read from the host (must be non-AGY).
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
    nativeInvocationHooks: rawAcp.nativeInvocationHooks === true,
    turnTimeoutMs: rawAcp.turnTimeoutMs === 0 || rawAcp.turnTimeoutMs === null
      ? 0
      : clampInt(rawAcp.turnTimeoutMs, DEFAULT_CONFIG.acp.turnTimeoutMs, 10_000, 86_400_000),
    idleStopMs: clampInt(rawAcp.idleStopMs, DEFAULT_CONFIG.acp.idleStopMs, 1_000, 3_600_000),
    maxConcurrentAuxiliary: clampInt(rawAcp.maxConcurrentAuxiliary, DEFAULT_CONFIG.acp.maxConcurrentAuxiliary, 1, 16),
    progressiveDisclosure: PROGRESSIVE_DISCLOSURE_MODES.includes(rawAcp.progressiveDisclosure)
      ? rawAcp.progressiveDisclosure
      : DEFAULT_CONFIG.acp.progressiveDisclosure,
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
    dshSupportedRange: DSH_SUPPORTED_RANGE,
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

/** Production Cordis consumers use the single root config. Direct test/SDK
 * construction can still provide a standalone config without that service. */
export function resolveSharedConfig(ctx, fallback = {}) {
  return ctx?.get?.('agy2dsh')?.config ?? normalizeConfig(fallback)
}
