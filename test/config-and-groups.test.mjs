import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGY2DSH_VERSION } from '../src/version.mjs'
import {
  AGY_PROVIDER_ID,
  DSH_PINNED_VERSION,
  DSH_SUPPORTED_RANGE,
  isSupportedDshVersion,
  normalizeConfig,
} from '../src/config.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

test('normalizeConfig normalizes pure Provider settings and safely ignores retired preset/edit/scope keys', () => {
  const cfg = normalizeConfig({
    defaultPreset: 'agy-native',
    enhancements: { useStockDshMode: false, fileEditBackend: 'pi' },
    acp: { standardAutoDefer: true, mcpChannelMode: 'unified', nativeInvocationHooks: true },
    prompt: { identity: { enabled: false } },
    permission: { defaultPreset: 'read-only', sandbox: { enabled: true, extraWritable: ['/tmp/extra', ''] } },
    compactor: {
      summarizationProvider: 'deepseek',
      summarizationModel: 'deepseek-flash',
      summarizationScope: 'all',
      fallbackEnabled: false,
      fallbackProvider: 'deepseek-official',
      fallbackModel: 'deepseek-flash',
      interceptNativeAutoCheckpoint: true,
      nativeAutoCompactOverride: '85%',
      nativeCheckpointExecutable: '/opt/agy',
      nativeCheckpointSha256: 'ABCD',
      nativeCheckpointPolicy: 'dsh-recompact',
    },
  })
  assert.equal(cfg.dshPinnedVersion, DSH_PINNED_VERSION)
  assert.equal(cfg.dshSupportedRange, DSH_SUPPORTED_RANGE)
  assert.equal('defaultPreset' in cfg, false)
  assert.equal('enhancements' in cfg, false)
  assert.equal('standardAutoDefer' in cfg.acp, false)
  assert.equal('summarizationProvider' in cfg.compactor, false)
  assert.equal('summarizationModel' in cfg.compactor, false)
  assert.equal('summarizationScope' in cfg.compactor, false)
  assert.equal(cfg.acp.mcpChannelMode, 'unified')
  assert.equal(cfg.acp.nativeInvocationHooks, true)
  assert.equal(cfg.prompt.identity.enabled, false)
  assert.equal(cfg.permission.defaultPreset, 'read-only')
  assert.equal(cfg.permission.sandbox.enabled, true)
  assert.deepEqual(cfg.permission.sandbox.extraWritable, ['/tmp/extra'])
  assert.equal(cfg.compactor.fallbackEnabled, false)
  assert.equal(cfg.compactor.fallbackProvider, 'deepseek-official')
  assert.equal(cfg.compactor.fallbackModel, 'deepseek-flash')
  assert.equal('interceptNativeAutoCheckpoint' in cfg.compactor, false)
  assert.equal('nativeAutoCompactOverride' in cfg.compactor, false)
  assert.equal('nativeCheckpointExecutable' in cfg.compactor, false)
  assert.equal('nativeCheckpointSha256' in cfg.compactor, false)
  assert.equal(cfg.compactor.nativeCheckpointPolicy, 'dsh-recompact')

  // Half a fallback route normalizes to unset rather than a broken route.
  const half = normalizeConfig({ compactor: { fallbackProvider: 'deepseek-official' } })
  assert.equal(half.compactor.fallbackProvider, '')
  assert.equal(half.compactor.fallbackModel, '')
  assert.equal(normalizeConfig({}).compactor.fallbackProvider, '')
  assert.equal(normalizeConfig({}).compactor.nativeCheckpointPolicy, 'ask')
  assert.equal('interceptNativeAutoCheckpoint' in normalizeConfig({ compactor: { interceptNativeAutoCheckpoint: true } }).compactor, false)
})

test('package.json, locale, and cordis.patch.yml support DSH 0.3 RCs and the pinned 0.4 preview as a pure Provider plugin', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.version, AGY2DSH_VERSION)
  assert.equal(pkg.engines.dsh, '^0.3.0-rc.2 || 0.4.0-alpha.1')
  assert.equal(pkg.engines.dsh, DSH_SUPPORTED_RANGE)
  assert.equal(DSH_PINNED_VERSION, '0.3.0-rc.2')
  assert.equal(isSupportedDshVersion('0.3.0-rc.2'), true)
  assert.equal(isSupportedDshVersion('0.3.0-rc.3'), true)
  assert.equal(isSupportedDshVersion('0.3.0-rc.4'), true)
  assert.equal(isSupportedDshVersion('0.3.0-rc.5'), true)
  assert.equal(isSupportedDshVersion('0.3.0'), true)
  assert.equal(isSupportedDshVersion('0.3.0-alpha.1'), false)
  assert.equal(isSupportedDshVersion('0.2.3-alpha.3'), false)
  assert.equal(isSupportedDshVersion('0.4.0-alpha.1'), true)
  assert.equal(isSupportedDshVersion('0.4.0-alpha.2'), false)
  assert.equal(isSupportedDshVersion('0.4.0'), false)
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh'], DSH_SUPPORTED_RANGE)
  assert.equal(pkg.engines.node, '^24.22.3 || >=26.13.1')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.ok(pkg.files.includes('docs/*.md'))
  assert.ok(pkg.description.includes('0.3.0-rc.2'))
  assert.ok(pkg.description.includes('rc.3'))
  assert.ok(pkg.description.includes('rc.4'))
  assert.ok(pkg.description.includes('rc.5'))
  assert.ok(pkg.description.includes('0.4.0-alpha.1'))
  assert.equal(AGY_PROVIDER_ID, 'antigravity-acp')
  for (const removedExport of ['./agent-factory', './compaction', './compact-command', './profile-fs', './pi-edit', './progressive-tools']) {
    assert.equal(removedExport in pkg.exports, false, `unexpected removed export ${removedExport}`)
  }
  for (const lang of ['en', 'zh']) {
    const { meta } = JSON.parse(readFileSync(join(ROOT, 'locale', lang + '.json'), 'utf8'))
    assert.ok(meta.description.includes('0.3.0-rc.2'), lang)
    assert.ok(meta.description.includes('rc.3'), lang)
    assert.ok(meta.description.includes('rc.4'), lang)
    assert.ok(meta.description.includes('rc.5'), lang)
    assert.ok(meta.description.includes('0.4.0-alpha.1'), lang)
    assert.doesNotMatch(meta.description, /AGY Native|Optimized|Experimental|E2/, lang)
  }

  const yml = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.match(yml, /id:\s*agy2dsh\b/)
  assert.match(yml, /id:\s*agy2dsh-llm-provider\b/)
  assert.doesNotMatch(yml, /id:\s*agent-loop\b/)
  assert.doesNotMatch(yml, /agy2dsh-agent-factory/)
  assert.doesNotMatch(yml, /dsh-agent-preset/)
  assert.doesNotMatch(yml, /includeHarnessIdentity|fs-observation-policy/)
})
