/**
 * Authoritative 3-group Harness catalog for agy2dsh (pinned to DSH 0.2.3-alpha.3).
 *
 * Group 1 — AGY Native (`agy-native`):
 *   Unmodified Antigravity harness, prompt, tools, and ACP behavior.
 *
 * Group 2 — DSH Native (`dsh-native`):
 *   Enumerates ALL four upstream native modes from @deepseek-ai/dsh-web-app@0.2.3-alpha.3
 *   (`presets/standard.patch.yml`, `ptc.patch.yml`, `minimal.patch.yml`, `cordis.patch.yml`),
 *   preserving their real names, tool rosters, and architectural differences while applying
 *   ONLY the thin AGY compatibility layer and the 3 verified non-aggressive optimizations:
 *     1. Resolve the Antigravity identity at the AGY provider boundary, not in the preset.
 *     2. Port Pi edits[] tool on modes that mount filesystem edit (standard, ptc, cordis; NOT minimal).
 *     3. Keep fs-observation-policy disabled (no read-before-edit observation tax).
 *     4. Progressive tool disclosure ONLY on `standard` mode.
 *
 * Group 3 — AGY Optimized (`agy-optimized-preview`):
 *   The existing E2 benchmark remains frozen outside the selection roster.
 */

/** Upstream native modes enumerated directly from @deepseek-ai/dsh-web-app@0.2.3-alpha.3/presets/*.patch.yml */
export const DSH_NATIVE_MODES = Object.freeze([
  Object.freeze({
    id: 'standard',
    presetId: 'standard',
    legacyPresetId: 'agy-dsh-standard',
    upstreamPresetId: 'standard',
    upstreamPatch: '@deepseek-ai/dsh-web-app/presets/standard.patch.yml',
    upstreamOrder: 1,
    displayName: 'Standard',
    label: 'DSH Native · Standard',
    description: 'DSH 0.2.3-alpha.3 Standard mode over AGY ACP: full Standard toolset with Pi edits[], no observation tax, and Standard-only progressive tool disclosure.',
    personaPrefix: 'You are a coding agent powered by the {{model}} model.',
    completePersona: false,
    usesToolFsEdit: true,
    usesPersistentShell: false,
    usesPtcRegistry: false,
    usesCreatorTools: false,
    optimizations: Object.freeze({
      providerAwareIdentity: true,
      piEditPort: true,
      removeObservationTax: true,
      progressiveToolDisclosure: true,
    }),
  }),
  Object.freeze({
    id: 'ptc',
    presetId: 'ptc',
    legacyPresetId: 'agy-dsh-ptc',
    upstreamPresetId: 'ptc',
    upstreamPatch: '@deepseek-ai/dsh-web-app/presets/ptc.patch.yml',
    upstreamOrder: 2,
    displayName: 'PTC',
    label: 'DSH Native · PTC',
    description: 'DSH 0.2.3-alpha.3 PTC mode over AGY ACP: preserves run_code + TypeScript SDK tool presentation, Pi edits[], and no observation tax (no Standard progressive disclosure).',
    personaPrefix: 'You are a coding agent powered by the {{model}} model.',
    completePersona: false,
    usesToolFsEdit: true,
    usesPersistentShell: false,
    usesPtcRegistry: true,
    usesCreatorTools: false,
    optimizations: Object.freeze({
      providerAwareIdentity: true,
      piEditPort: true,
      removeObservationTax: true,
      progressiveToolDisclosure: false,
    }),
  }),
  Object.freeze({
    id: 'minimal',
    presetId: 'minimal',
    legacyPresetId: 'agy-dsh-minimal',
    upstreamPresetId: 'minimal',
    upstreamPatch: '@deepseek-ai/dsh-web-app/presets/minimal.patch.yml',
    upstreamOrder: 3,
    displayName: 'Minimal',
    label: 'DSH Native · Minimal',
    description: 'DSH 0.2.3-alpha.3 Minimal mode over AGY ACP: preserves persistent shell + read_image surface (tool-fs read/write/edit disabled as upstream), no observation tax.',
    personaPrefix: 'You are a helpful software engineer assistant.',
    completePersona: true,
    usesToolFsEdit: false,
    usesPersistentShell: true,
    usesPtcRegistry: false,
    usesCreatorTools: false,
    optimizations: Object.freeze({
      providerAwareIdentity: true,
      piEditPort: false, // Minimal intentionally disables tool-fs read/write/edit upstream.
      removeObservationTax: true,
      progressiveToolDisclosure: false,
    }),
  }),
  Object.freeze({
    id: 'cordis',
    presetId: 'cordis',
    legacyPresetId: 'agy-dsh-cordis',
    upstreamPresetId: 'cordis',
    upstreamPatch: '@deepseek-ai/dsh-web-app/presets/cordis.patch.yml',
    upstreamOrder: 4,
    displayName: 'Creator',
    label: 'DSH Native · Creator',
    description: 'DSH 0.2.3-alpha.3 Creator (cordis) mode over AGY ACP: preserves customization persona, cordis_inspect, and plugin market tools, with Pi edits[] and no observation tax.',
    personaPrefix: 'You are a coding agent powered by the {{model}} model. You help the user customize DeepSeek Harness itself.',
    completePersona: false,
    usesToolFsEdit: true,
    usesPersistentShell: false,
    usesPtcRegistry: false,
    usesCreatorTools: true,
    optimizations: Object.freeze({
      providerAwareIdentity: true,
      piEditPort: true,
      removeObservationTax: true,
      progressiveToolDisclosure: false,
    }),
  }),
])

export const HARNESS_GROUPS = Object.freeze([
  Object.freeze({
    id: 'agy-native',
    name: 'AGY Native',
    experimental: false,
    description: 'Original Antigravity harness, prompt, native tools, and ACP behavior unchanged. Baseline reference mode.',
    presets: Object.freeze([
      Object.freeze({
        presetId: 'agy-native',
        order: 10,
        name: 'AGY Native',
        description: 'Unmodified Antigravity harness, native prompt, native tools, and native ACP behavior (baseline control).',
        group: 'agy-native',
        dshNativeMode: null,
        experimental: false,
      }),
    ]),
  }),
  Object.freeze({
    id: 'dsh-native',
    name: 'DSH Native',
    experimental: false,
    description: 'All four DSH 0.2.3-alpha.3 native modes (Standard, PTC, Minimal, Creator) with thin AGY compatibility and scoped Pi edit / no-observation-tax / Standard-only progressive disclosure.',
    presets: Object.freeze(
      DSH_NATIVE_MODES.map((m) =>
        Object.freeze({
          presetId: m.presetId,
          order: m.upstreamOrder,
          name: m.label,
          description: m.description,
          group: 'dsh-native',
          dshNativeMode: m.id,
          upstreamPresetId: m.upstreamPresetId,
          canonical: true,
          experimental: false,
          optimizations: m.optimizations,
        }),
      ),
    ),
  }),
  Object.freeze({
    id: 'agy-optimized',
    name: 'AGY Optimized',
    experimental: false,
    description: 'AGY loop with additional guidance for editing and verification.',
    presets: Object.freeze([
      Object.freeze({
        presetId: 'agy-optimized-preview',
        order: 21,
        name: 'AGY Optimized',
        description: 'AGY loop with additional guidance for editing and verification.',
        group: 'agy-optimized',
        dshNativeMode: null,
        experimental: false,
      }),
    ]),
  }),
])

export const ALL_PRESETS = Object.freeze(
  HARNESS_GROUPS.flatMap((g) => g.presets),
)

const PRESET_BY_ID = new Map(ALL_PRESETS.map((p) => [p.presetId, p]))
PRESET_BY_ID.set('agy-optimized-e2', Object.freeze({
  presetId: 'agy-optimized-e2', order: 20, name: 'AGY Optimized (Experimental · Frozen E2)',
  description: 'Frozen E2 control.', group: 'agy-optimized', dshNativeMode: null,
  frozenArm: 'e2', experimental: true,
}))
for (const mode of DSH_NATIVE_MODES) {
  const canonical = PRESET_BY_ID.get(mode.presetId)
  PRESET_BY_ID.set(mode.legacyPresetId, Object.freeze({
    ...canonical, presetId: mode.legacyPresetId, canonical: false, compatibility: true,
  }))
}
const DSH_MODE_BY_ID = new Map(DSH_NATIVE_MODES.map((m) => [m.id, m]))

// Only for the new-session roster and implicit defaults. Explicit IDs, including
// the projection used by session resume, always resolve to their original rows.
export function newSessionPresetId(id) {
  if (id === 'agy-optimized-e2') return 'agy-optimized-preview'
  const preset = PRESET_BY_ID.get(id)
  return preset?.compatibility ? preset.upstreamPresetId : id
}

export function isValidPresetId(id) {
  return typeof id === 'string' && PRESET_BY_ID.has(id)
}

export function isAgyManagedPresetId(id) {
  const preset = getPresetDescriptor(id)
  return Boolean(preset && !preset.canonical)
}

export function getPresetDescriptor(presetId) {
  return PRESET_BY_ID.get(presetId)
}

export function getDshNativeMode(modeId) {
  return DSH_MODE_BY_ID.get(modeId)
}

/**
 * Parse a preset id or shorthand selector (e.g. 'agy-native', 'dsh-native:standard',
 * 'agy-dsh-standard', 'agy-optimized-e2', 'e2') into a canonical preset descriptor.
 */
export function parsePresetId(input) {
  if (typeof input !== 'string' || !input.trim()) {
    return PRESET_BY_ID.get('agy-native')
  }
  const key = input.trim().toLowerCase()
  if (PRESET_BY_ID.has(key)) return PRESET_BY_ID.get(key)
  if (key.startsWith('dsh-native:')) {
    const mode = key.slice('dsh-native:'.length)
    const mapped = mode
    if (PRESET_BY_ID.has(mapped)) return PRESET_BY_ID.get(mapped)
  }
  if (key === 'agy-optimized') return PRESET_BY_ID.get('agy-optimized-preview')
  if (key === 'e2' || key === 'experimental-e2') {
    return PRESET_BY_ID.get('agy-optimized-e2')
  }
  throw new Error(`agy2dsh: unknown harness preset "${input}" (valid: ${[...PRESET_BY_ID.keys()].join(', ')})`)
}
