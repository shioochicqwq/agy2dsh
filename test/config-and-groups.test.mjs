import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALL_PRESETS,
  DSH_NATIVE_MODES,
  HARNESS_GROUPS,
  parsePresetId,
} from '../src/harness-groups.mjs'
import {
  DSH_PINNED_VERSION,
  normalizeConfig,
  resolveEffectiveSessionPolicy,
} from '../src/config.mjs'
import {
  FROZEN_E2_MCP_TOOLS,
  FROZEN_E2_NATIVE_TOOLS,
  renderFrozenE2AgentMarkdown,
} from '../src/e2/frozen-e2.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

test('defines exactly 3 harness groups with all 6 presets and Experimental Frozen E2', () => {
  assert.deepEqual(HARNESS_GROUPS.map((g) => g.id), ['agy-native', 'dsh-native', 'agy-optimized'])
  assert.equal(HARNESS_GROUPS[0].experimental, false)
  assert.equal(HARNESS_GROUPS[1].experimental, false)
  assert.equal(HARNESS_GROUPS[2].experimental, true)

  assert.deepEqual(
    ALL_PRESETS.map((p) => p.presetId),
    [
      'agy-native',
      'agy-dsh-standard',
      'agy-dsh-ptc',
      'agy-dsh-minimal',
      'agy-dsh-cordis',
      'agy-optimized-e2',
    ],
  )
})

test('DSH Native enumerates ALL upstream DSH 0.2.3-alpha.3 presets', () => {
  const candidates = [
    process.env.AGY2DSH_DSH_ALPHA3_DIR,
    join(homedir(), '.local/lib/dsh-runtimes/0.2.3-alpha.3/app'),
    join(homedir(), '.cache/agy2dsh-dsh-alpha3'),
  ].filter(Boolean)
  const alpha3PresetsDir = candidates
    .map((dir) => `${dir}/node_modules/@deepseek-ai/dsh-web-app/presets`)
    .find((p) => existsSync(p))
  if (alpha3PresetsDir) {
    const upstreamIds = readdirSync(alpha3PresetsDir)
      .filter((f) => f.endsWith('.patch.yml'))
      .map((f) => f.replace(/\.patch\.yml$/, ''))
      .sort()
    const agy2dshIds = DSH_NATIVE_MODES.map((m) => m.upstreamPresetId).sort()
    assert.deepEqual(agy2dshIds, upstreamIds)
  } else {
    assert.deepEqual(DSH_NATIVE_MODES.map((m) => m.id), ['standard', 'ptc', 'minimal', 'cordis'])
  }
})

test('Frozen E2 is strictly E2 (never E4) and clearly labeled Experimental', () => {
  assert.deepEqual(FROZEN_E2_NATIVE_TOOLS, ['read_file'])
  assert.deepEqual(FROZEN_E2_MCP_TOOLS, ['edit', 'write', 'bash', 'job_list', 'job_output', 'job_kill'])
  assert.ok(!FROZEN_E2_MCP_TOOLS.includes('exec_command'))
  assert.ok(!FROZEN_E2_MCP_TOOLS.includes('write_stdin'))
  const md = renderFrozenE2AgentMarkdown()
  assert.match(md, /Experimental/i)
  assert.match(md, /tools: \[read_file\]/)
  assert.match(md, /excludeDefaultComponents: true/)
  assert.ok(!md.includes('exec_command'))
})

test('orthogonal config distinguishes AGY Native pure baseline vs explicit overrides', () => {
  const cfg = normalizeConfig()
  assert.equal(cfg.dshPinnedVersion, DSH_PINNED_VERSION)
  assert.equal(cfg.dshPinnedVersion, '0.2.3-alpha.3')

  const pure = resolveEffectiveSessionPolicy(cfg, { presetId: 'agy-native' })
  assert.equal(pure.baseline.isPureNativeBaseline, true)
  assert.deepEqual(pure.baseline.explicitOverrides, [])
  assert.equal(pure.compactor.mode, 'native')
  assert.equal(pure.compactor.enabled, false)
  assert.equal(pure.permissionPreset, 'workspace-write')

  const overridden = resolveEffectiveSessionPolicy(cfg, {
    presetId: 'agy-native',
    compactorMode: 'external',
    permissionPreset: 'danger-full-access',
  })
  assert.equal(overridden.baseline.isPureNativeBaseline, false)
  assert.deepEqual(overridden.baseline.explicitOverrides, [
    'compactor:external',
    'permission:danger-full-access',
  ])
  assert.equal(overridden.compactor.enabled, true)
})

test('parsePresetId resolves canonical IDs and shorthands cleanly', () => {
  assert.equal(parsePresetId('agy-native').presetId, 'agy-native')
  assert.equal(parsePresetId('dsh-native:standard').presetId, 'agy-dsh-standard')
  assert.equal(parsePresetId('dsh-native:ptc').presetId, 'agy-dsh-ptc')
  assert.equal(parsePresetId('dsh-native:minimal').presetId, 'agy-dsh-minimal')
  assert.equal(parsePresetId('dsh-native:cordis').presetId, 'agy-dsh-cordis')
  assert.equal(parsePresetId('e2').presetId, 'agy-optimized-e2')
  assert.throws(() => parsePresetId('e4'), /unknown harness preset/)
})

test('package.json and cordis.patch.yml pin DSH 0.2.3-alpha.3 and declare all 6 presets', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.engines.dsh, '0.2.3-alpha.3')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')

  const yml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.match(yml, /includeHarnessIdentity:\s*false/)
  assert.match(yml, /id:\s*fs-observation-policy[\s\S]{0,60}disabled:\s*true/)
  for (const id of ['agy-native', 'agy-dsh-standard', 'agy-dsh-ptc', 'agy-dsh-minimal', 'agy-dsh-cordis', 'agy-optimized-e2']) {
    assert.ok(yml.includes(`id: ${id}`), `missing preset ${id} in cordis.patch.yml`)
  }
  // Progressive disclosure plugin mounted ONLY on standard preset
  const progMatches = yml.match(/agy2dsh\/progressive-tools/g) || []
  assert.equal(progMatches.length, 1, 'progressive-tools must be mounted ONLY in Standard')
})
