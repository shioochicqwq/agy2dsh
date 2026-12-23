// Portable, credential-free package metadata and npm pack content check.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGY2DSH_VERSION, DSH_PINNED_VERSION, DSH_SUPPORTED_RANGE, isSupportedDshVersion } from '../src/version.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
assert.equal(manifest.name, 'agy2dsh')
assert.match(manifest.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
assert.equal(AGY2DSH_VERSION, manifest.version)
assert.equal(manifest.engines.dsh, '^0.3.0-rc.2 || 0.4.0-alpha.1')
assert.equal(DSH_SUPPORTED_RANGE, manifest.engines.dsh)
assert.equal(isSupportedDshVersion(DSH_PINNED_VERSION), true)
assert.equal(manifest.peerDependencies?.['@deepseek-ai/dsh'], DSH_SUPPORTED_RANGE)
assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
assert.ok(manifest.files.includes('src') && manifest.files.includes('locale') && manifest.files.includes('LICENSE'))
assert.equal(statSync(join(root, manifest.main)).isFile(), true)
assert.equal(statSync(join(root, manifest.bin.agy2dsh)).isFile(), true)
for (const [name, target] of Object.entries(manifest.exports)) {
  if (typeof target !== 'string') continue
  if (target.includes('*')) {
    assert.ok(target.endsWith('*.json') && existsSync(join(root, target.replace('*.json', 'en.json'))), `${name}: missing locale export`)
  } else assert.equal(statSync(join(root, target)).isFile(), true, `${name}: missing export ${target}`)
}
for (const required of ['README.md', 'LICENSE', 'NOTICE', 'cordis.patch.yml', 'bin/agy2dsh.mjs', 'src/index.mjs',
  'src/dsh-plugin/legacy-native-source.mjs', 'src/dsh-plugin/retention.mjs',
  'src/acp/native-import.mjs', 'src/acp/invocation-hooks.mjs', 'src/acp/agy-sandbox.mjs',
  'docs/architecture-scope.md', 'docs/install.md', 'docs/compatibility.md', 'docs/host-actions.md',
  'locale/en.json', 'locale/zh.json']) {
  const full = join(root, required)
  assert.equal(statSync(full).isFile(), true, `missing ${required}`)
}
const output = execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm',
  ['pack', '--dry-run', '--json', '--ignore-scripts'],
  { cwd: root, encoding: 'utf8', shell: process.platform === 'win32', env: { ...process.env, npm_config_loglevel: 'error' } })
// npm 11 emits an array, while npm 12 keys the report by package name.
const packReport = JSON.parse(output)
const packed = Array.isArray(packReport) ? packReport[0] : packReport[manifest.name]
assert.ok(packed, 'missing npm pack report for package')
assert.equal(packed.name, manifest.name)
assert.equal(packed.version, manifest.version)
const entries = packed.files.map(file => file.path)
assert.ok(entries.includes('package.json') && entries.includes('src/index.mjs') && entries.includes('bin/agy2dsh.mjs'))
assert.ok(entries.includes('cordis.patch.yml') && entries.includes('LICENSE') && entries.includes('NOTICE'))
assert.ok(entries.includes('docs/architecture-scope.md') && entries.includes('src/dsh-plugin/legacy-native-source.mjs'))
const patchText = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
assert.ok(!/agent-loop\b[\s\S]*disabled:\s*true/.test(patchText), 'cordis.patch.yml must not disable stock agent-loop')
assert.ok(!/agy2dsh-agent-factory|dsh-agent-preset|profile-fs/.test(patchText), 'cordis.patch.yml must not bundle presets or agent-factory')
for (const entry of entries) {
  assert.ok(!entry.startsWith('/') && !entry.split('/').includes('..'), `unsafe pack entry ${entry}`)
  assert.equal(statSync(join(root, entry)).isFile(), true, `pack entry does not exist: ${entry}`)
  assert.ok(!/^(?:test|delivery|\.github|node_modules|\.git)\//.test(entry), `local-only entry packed: ${entry}`)
  assert.ok(!/\.(?:tgz|db|exe|py|log|zstd)$/i.test(entry), `unexpected artifact packed: ${entry}`)
  assert.ok(!/(?:^|\/)(?:token|credentials?)(?:\.|$)/i.test(entry), `credential-like entry packed: ${entry}`)
}
console.log(JSON.stringify({ package: packed.name, version: packed.version, files: packed.entryCount, unpackedSize: packed.unpackedSize, ok: true }))
