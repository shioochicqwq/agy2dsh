import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGY2DSH_VERSION } from '../src/version.mjs'
import {
  ALL_PRESETS,
  DSH_NATIVE_MODES,
  HARNESS_GROUPS,
  isAgyManagedPresetId,
  isRetiredAgyPresetId,
  newSessionPresetId,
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

test('offers five product modes, preserving exact historical identities outside the picker', () => {
  assert.deepEqual(HARNESS_GROUPS.map((g) => g.id), ['agy-native', 'dsh-native'])
  assert.equal(HARNESS_GROUPS[0].experimental, false)
  assert.equal(HARNESS_GROUPS[1].experimental, false)
  assert.equal(parsePresetId('agy-optimized-preview').name, 'AGY Optimized')
  assert.equal(parsePresetId('agy-optimized').presetId, 'agy-optimized-preview')
  assert.equal(parsePresetId('agy-optimized-e2').experimental, true)
  for (const presetId of ['agy-optimized-e2', 'agy-optimized-preview']) {
    assert.equal(isRetiredAgyPresetId(presetId), true)
    assert.equal(parsePresetId(presetId).compatibility, true)
    assert.equal(newSessionPresetId(presetId), 'agy-native')
    const settings = Object.freeze({ defaultPreset: presetId })
    const cfg = normalizeConfig(settings)
    assert.equal(cfg.defaultPreset, 'agy-native')
    assert.equal(resolveEffectiveSessionPolicy(cfg).presetId, 'agy-native')
    assert.equal(resolveEffectiveSessionPolicy(cfg, { presetId }).presetId, presetId)
  }
  for (const mode of DSH_NATIVE_MODES) {
    assert.equal(parsePresetId(mode.legacyPresetId).presetId, mode.legacyPresetId)
    assert.equal(newSessionPresetId(mode.legacyPresetId), mode.id)
    assert.equal(normalizeConfig({ defaultPreset: mode.legacyPresetId }).defaultPreset, mode.id)
  }
  for (const id of [undefined, 'agy-dsh-custom', 'agy-optimized-extra', 'agy-optimized', 'e2', 'chat', 'acme']) {
    assert.equal(isRetiredAgyPresetId(id), false)
    assert.equal(newSessionPresetId(id), id)
  }

  assert.deepEqual(
    ALL_PRESETS.map((p) => p.presetId),
    [
      'agy-native',
      'standard',
      'ptc',
      'minimal',
      'cordis',
    ],
  )
})

test('DSH Native covers the four coding presets and leaves upstream chat untouched', () => {
  const candidates = [
    process.env.AGY2DSH_DSH_DIR,
    join(homedir(), '.local/lib/dsh-runtimes/0.3.0-rc.2/app'),
    join(homedir(), '.cache/agy2dsh-dsh-0.3.0-rc.2'),
  ].filter(Boolean)
  const presetsDir = candidates
    .flatMap(dir => [dir, join(dir, 'node_modules/@deepseek-ai/dsh')])
    .map(dir => join(dir, 'node_modules/@deepseek-ai/dsh-web-app/presets'))
    .find((p) => existsSync(p))
  if (presetsDir) {
    const upstreamIds = readdirSync(presetsDir)
      .filter((f) => f.endsWith('.patch.yml'))
      .map((f) => f.replace(/\.patch\.yml$/, ''))
      .sort()
    const agy2dshIds = DSH_NATIVE_MODES.map((m) => m.upstreamPresetId).sort()
    assert.deepEqual([...agy2dshIds, 'chat'].sort(), upstreamIds)
    assert.equal(isAgyManagedPresetId('chat'), false)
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

test('product modes share DSH compaction while the E2 control stays frozen', () => {
  const cfg = normalizeConfig({ compactor: {
    summarizationProvider: 'deepseek', summarizationModel: 'deepseek-flash',
    fallbackProvider: 'deepseek-official', fallbackModel: 'deepseek-flash',
  } })
  assert.equal(cfg.dshPinnedVersion, DSH_PINNED_VERSION)
  assert.equal(cfg.compactor.summarizationProvider, 'deepseek')
  assert.equal(cfg.compactor.summarizationModel, 'deepseek-flash')
  assert.equal(cfg.compactor.fallbackProvider, 'deepseek-official')
  assert.equal(cfg.compactor.fallbackModel, 'deepseek-flash')
  // A fallback route is a pair: half a route means "unset", not a broken request.
  const half = normalizeConfig({ compactor: { fallbackProvider: 'deepseek-official' } })
  assert.equal(half.compactor.fallbackProvider, '')
  assert.equal(half.compactor.fallbackModel, '')
  assert.equal(normalizeConfig({}).compactor.fallbackProvider, '')
  for (const presetId of ['agy-native', 'standard', 'agy-optimized-preview']) {
    assert.equal(resolveEffectiveSessionPolicy(cfg, { presetId }).compactor.mode, 'dsh')
  }
  const frozen = resolveEffectiveSessionPolicy(cfg, { presetId: 'agy-optimized-e2' })
  assert.equal(frozen.compactor.mode, 'frozen-native')
  assert.equal(frozen.compactor.enabled, false)
  assert.equal(frozen.compactor.nativeAutoCompactOverride, '')
})

test('parsePresetId resolves canonical IDs and shorthands cleanly', () => {
  assert.equal(parsePresetId('agy-native').presetId, 'agy-native')
  assert.equal(parsePresetId('dsh-native:standard').presetId, 'standard')
  assert.equal(parsePresetId('dsh-native:ptc').presetId, 'ptc')
  assert.equal(parsePresetId('dsh-native:minimal').presetId, 'minimal')
  assert.equal(parsePresetId('dsh-native:cordis').presetId, 'cordis')
  assert.equal(parsePresetId('e2').presetId, 'agy-optimized-e2')
  assert.throws(() => parsePresetId('e4'), /unknown harness preset/)
})

test('package.json and cordis.patch.yml pin DSH 0.3.0-rc.2 and declare compatible presets', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.version, '0.3.0')
  assert.equal(AGY2DSH_VERSION, pkg.version)
  assert.equal(pkg.engines.dsh, '0.3.0-rc.2')
  assert.equal(pkg.engines.dsh, DSH_PINNED_VERSION)
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh'], DSH_PINNED_VERSION)
  assert.equal(pkg.engines.node, '^24.22.3 || >=26.13.1')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.ok(pkg.files.includes('docs/*.md'))
  assert.ok(pkg.description.includes(DSH_PINNED_VERSION))
  for (const lang of ['en', 'zh']) {
    const { meta } = JSON.parse(readFileSync(join(ROOT, 'locale', lang + '.json'), 'utf8'))
    assert.ok(meta.description.includes(DSH_PINNED_VERSION), lang)
    assert.doesNotMatch(meta.description, /Optimized|Experimental|E2/, lang)
  }

  const yml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.doesNotMatch(yml, /includeHarnessIdentity/)
  assert.doesNotMatch(yml, /id:\s*fs-observation-policy/)
  for (const id of ['agy-native', 'agy-dsh-standard', 'agy-dsh-ptc', 'agy-dsh-minimal', 'agy-dsh-cordis', 'agy-optimized-e2', 'agy-optimized-preview']) {
    assert.ok(yml.includes(`id: ${id}`), `missing preset ${id} in cordis.patch.yml`)
  }
  assert.match(yml, /^- id: preset-standard$/m)
  assert.match(yml, /^- id: preset-ptc$/m)
  assert.match(yml, /^- id: preset-cordis$/m)
  assert.match(yml, /^- id: preset-minimal$/m)
})
