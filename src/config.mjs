/**
 * Centralized orthogonal configuration for agy2dsh.
 *
 * Orthogonal dimensions:
 *   1. Harness selection (3 groups: agy-native, dsh-native:<mode>, agy-optimized-e2,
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
  DEFAULT_MAX_DIGEST_CHARS,
  DEFAULT_THRESHOLD_TOKENS,
  NATIVE_COMPACT_MAX_OVERRIDE,
  isValidAutoCompactOverride,
} from './acp/agy-compactor.mjs'
import { DEFAULT_APP_DATA_DIR } from './acp/agy-auth.mjs'
import { DSH_NATIVE_MODES, isValidPresetId, parsePresetId } from './harness-groups.mjs'

export const DSH_PINNED_VERSION = '0.2.3-alpha.3'
export const AGY_PROVIDER_ID = 'antigravity-acp'

export const COMPACTOR_MODES = Object.freeze(['native', 'external'])
export const PROGRESSIVE_DISCLOSURE_MODES = Object.freeze(['native', 'fallback'])
export const MCP_CHANNEL_MODES = Object.freeze(['auto', 'unified', 'dual'])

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
    // Default 'native' keeps AGY Native on its unmodified native baseline.
    mode: 'native',
    // Optional explicit per-group override: e.g. { 'agy-native': 'native', 'dsh-native': 'external' }
    groupOverrides: Object.freeze({}),
    thresholdTokens: DEFAULT_THRESHOLD_TOKENS,
    maxDigestChars: DEFAULT_MAX_DIGEST_CHARS,
    tailTurns: 1,
    maxRotations: 32,
    timeoutMs: 420_000,
    // Applied ONLY when host/external compaction is active (never on AGY Native baseline).
    nativeAutoCompactOverride: NATIVE_COMPACT_MAX_OVERRIDE,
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
    ? input.defaultPreset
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
    turnTimeoutMs: rawAcp.turnTimeoutMs === 0 || rawAcp.turnTimeoutMs === null
      ? 0
      : clampInt(rawAcp.turnTimeoutMs, DEFAULT_CONFIG.acp.turnTimeoutMs, 10_000, 86_400_000),
    idleStopMs: clampInt(rawAcp.idleStopMs, DEFAULT_CONFIG.acp.idleStopMs, 1_000, 3_600_000),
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
  const compMode = COMPACTOR_MODES.includes(rawComp.mode) ? rawComp.mode : DEFAULT_CONFIG.compactor.mode
  const groupOverrides = {}
  if (rawComp.groupOverrides && typeof rawComp.groupOverrides === 'object') {
    for (const [group, mode] of Object.entries(rawComp.groupOverrides)) {
      if (['agy-native', 'dsh-native', 'agy-optimized'].includes(group) && COMPACTOR_MODES.includes(mode)) {
        groupOverrides[group] = mode
      }
    }
  }
  const rawOverride = rawComp.nativeAutoCompactOverride
  const nativeAutoCompactOverride = rawOverride === ''
    ? ''
    : (isValidAutoCompactOverride(rawOverride) ? rawOverride.trim() : DEFAULT_CONFIG.compactor.nativeAutoCompactOverride)
  const compactor = {
    mode: compMode,
    groupOverrides,
    thresholdTokens: clampInt(rawComp.thresholdTokens, DEFAULT_THRESHOLD_TOKENS, 1_000, 10_000_000),
    maxDigestChars: clampInt(rawComp.maxDigestChars, DEFAULT_MAX_DIGEST_CHARS, 4_000, 180_000),
    tailTurns: clampInt(rawComp.tailTurns, 1, 0, 8),
    maxRotations: clampInt(rawComp.maxRotations, 32, 0, 32),
    timeoutMs: clampInt(rawComp.timeoutMs, 420_000, 30_000, 1_800_000),
    nativeAutoCompactOverride,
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
    prompt: { identity: { enabled: input.prompt?.identity?.enabled !== false } },
    acp,
    permission,
    compactor,
    remote,
    stateFile,
  }
}

/**
 * Resolve effective orthogonal policy for a specific session and report
 * explicitly whether an AGY Native session is on its pure native baseline or
 * has explicit overrides active.
 */
export function resolveEffectiveSessionPolicy(config, { presetId, permissionPreset, compactorMode } = {}) {
  const parsed = parsePresetId(presetId ?? config.defaultPreset)
  const effectivePermission = isValidPermissionPreset(permissionPreset)
    ? permissionPreset
    : config.permission.defaultPreset

  const groupCompactor = config.compactor.groupOverrides?.[parsed.group]
  const effectiveCompactorMode = COMPACTOR_MODES.includes(compactorMode)
    ? compactorMode
    : (groupCompactor ?? config.compactor.mode)

  const overrides = []
  if (parsed.group === 'agy-native') {
    if (effectiveCompactorMode !== 'native') {
      overrides.push(`compactor:${effectiveCompactorMode}`)
    }
    if (effectivePermission !== 'workspace-write') {
      overrides.push(`permission:${effectivePermission}`)
    }
    if (config.permission.sandbox.enabled) {
      overrides.push('sandbox:bwrap')
    }
  }

  return {
    presetId: parsed.presetId,
    group: parsed.group,
    dshNativeMode: parsed.dshNativeMode,
    experimental: parsed.experimental,
    permissionPreset: effectivePermission,
    sandbox: config.permission.sandbox,
    compactor: {
      mode: effectiveCompactorMode,
      enabled: effectiveCompactorMode === 'external',
      thresholdTokens: config.compactor.thresholdTokens,
      maxDigestChars: config.compactor.maxDigestChars,
      tailTurns: config.compactor.tailTurns,
      maxRotations: config.compactor.maxRotations,
      timeoutMs: config.compactor.timeoutMs,
      nativeAutoCompactOverride: config.compactor.nativeAutoCompactOverride,
    },
    baseline: parsed.group === 'agy-native'
      ? {
          isPureNativeBaseline: overrides.length === 0,
          defaultBaseline: {
            harness: 'agy-native',
            compactor: 'native',
            permission: 'workspace-write',
            sandbox: 'native-only',
          },
          explicitOverrides: overrides,
        }
      : null,
  }
}

export { DSH_NATIVE_MODES }
