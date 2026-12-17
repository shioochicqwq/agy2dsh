import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readExistingDeepSeekLoopback, readNativeDeepSeekReference, verifyExistingOfficialDeepSeekDefault } from './fixtures/standard-native-deepseek-key.mjs'
import { createStandardFixture, makeStandardProductOverlay } from './fixtures/standard-product-probe.mjs'

const FAKE = 'sk-only-a-unit-fixture-value'
const mockParser = {
  renderFlatLayoutMigration(text) {
    return text.startsWith('DEEPSEEK_API_KEY:') ? 'version: 1\nrefs:\n  ' + text : undefined
  },
  parseCredentialsDocument(text) {
    const matches = [...text.matchAll(/^  DEEPSEEK_API_KEY: (.+)$/gm)]
    if (!text.startsWith('version: 1\nrefs:\n') || matches.length !== 1) {
      throw new Error('simulated original rejected content: ' + text)
    }
    return { refs: new Map([['DEEPSEEK_API_KEY', matches[0][1]]]) }
  },
}

test('the native vault handoff only selects the exact reference without creating sibling files', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-native-vault-unit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'vault')
  for (const fixture of ['DEEPSEEK_API_KEY: ' + FAKE, 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: ' + FAKE]) {
    writeFileSync(path, fixture, { mode: 0o600 })
    assert.equal(await readNativeDeepSeekReference(path, mockParser), FAKE)
    assert.equal(readFileSync(path, 'utf8'), fixture)
    assert.deepEqual(readdirSync(dir), ['vault'])
  }
  writeFileSync(path, 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: secret-a\n  DEEPSEEK_API_KEY: secret-b')
  await assert.rejects(readNativeDeepSeekReference(path, mockParser), error =>
    error.message === 'native DeepSeek reference unavailable' && !error.stack.includes('secret-a'))
  chmodSync(path, 0o640)
  await assert.rejects(readNativeDeepSeekReference(path, mockParser), { reason: 'credential-file-mode' })
})

test('private DSH child receives only the native env key and no secret is reported', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-native-key-child-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const native = join(dir, 'node_modules', '@deepseek-ai', 'dsh-credentials-local')
  mkdirSync(native, { recursive: true })
  writeFileSync(join(native, 'package.json'), JSON.stringify({
    type: 'module', version: '0.3.0-rc.2', exports: { '.': './main.mjs', './package.json': './package.json' },
  }))
  writeFileSync(join(native, 'main.mjs'), 'export const renderFlatLayoutMigration=' + mockParser.renderFlatLayoutMigration.toString().replace(/^renderFlatLayoutMigration/, 'function') +
    '\nexport const parseCredentialsDocument=' + mockParser.parseCredentialsDocument.toString().replace(/^parseCredentialsDocument/, 'function'))
  const cordis = join(dir, 'node_modules', '@deepseek-ai', 'cordis-plugin-include')
  mkdirSync(cordis, { recursive: true })
  writeFileSync(join(cordis, 'package.json'), JSON.stringify({ type: 'module', exports: './main.mjs' }))
  writeFileSync(join(cordis, 'main.mjs'), 'export const parseEntryYaml = JSON.parse')
  const endpoint = 'http://127.0.0.1:7333/team/deepseek'
  const active = join(dir, 'active.yaml')
  writeFileSync(active, JSON.stringify([{ id: 'llm-deepseek', config: { baseURL: endpoint } }]), { mode: 0o600 })
  const child = join(dir, 'dsh-web-fixture.mjs')
  writeFileSync(child, `if (process.env.DEEPSEEK_API_KEY !== ${JSON.stringify(FAKE)} ||
    process.env.AGY2DSH_STANDARD_PRIVATE_NATIVE_VAULT !== undefined ||
    process.env.AGY2DSH_STANDARD_PRIVATE_ACTIVE_WEB_PATCH !== undefined ||
    process.env.AGY2DSH_STANDARD_PRIVATE_ROUTE_KEY !== ${JSON.stringify(endpoint)} ||
    process.env.DEEPSEEK_BASE_URL !== undefined) process.exit(2);
    console.log('PRIVATE_ENV_OK');`)
  const vault = join(dir, 'vault')
  const legacy = 'DEEPSEEK_API_KEY: ' + FAKE
  writeFileSync(vault, legacy, { mode: 0o600 })
  const env = { ...process.env, AGY2DSH_STANDARD_PRIVATE_NATIVE_VAULT: vault,
    AGY2DSH_STANDARD_PRIVATE_ACTIVE_WEB_PATCH: active, DEEPSEEK_BASE_URL: 'https://example.invalid' }
  delete env.DEEPSEEK_API_KEY
  const result = spawnSync(process.execPath, ['--import',
    new URL('./fixtures/standard-native-deepseek-key.mjs', import.meta.url).href, child], { env, encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.equal(result.stdout, 'PRIVATE_ENV_OK\n')
  assert.equal(result.stderr, '')
  writeFileSync(child, `if (Object.hasOwn(process.env, 'DEEPSEEK_API_KEY') ||
    Object.hasOwn(process.env, 'AGY2DSH_STANDARD_PRIVATE_NATIVE_VAULT') ||
    Object.hasOwn(process.env, 'AGY2DSH_STANDARD_PRIVATE_ACTIVE_WEB_PATCH') ||
    Object.hasOwn(process.env, 'AGY2DSH_STANDARD_PRIVATE_ROUTE_KEY') ||
    Object.hasOwn(process.env, 'AGY2DSH_STANDARD_PRIVATE_NATIVE_VALIDATE_ONLY')) process.exit(2);
    console.log('VALIDATED_WITHOUT_INJECTION');`)
  const validateOnly = spawnSync(process.execPath, ['--import',
    new URL('./fixtures/standard-native-deepseek-key.mjs', import.meta.url).href, child], {
      env: { ...env, AGY2DSH_STANDARD_PRIVATE_NATIVE_VALIDATE_ONLY: '1' }, encoding: 'utf8',
    })
  assert.equal(validateOnly.status, 0)
  assert.equal(validateOnly.stdout, 'VALIDATED_WITHOUT_INJECTION\n')
  assert.equal(validateOnly.stderr, '')
  assert.equal(readFileSync(vault, 'utf8'), legacy)
  assert.ok(!Object.hasOwn(process.env, 'AGY2DSH_STANDARD_PRIVATE_NATIVE_VAULT'))
  assert.deepEqual(readdirSync(dir).sort(), ['active.yaml', 'dsh-web-fixture.mjs', 'node_modules', 'vault'])
})

test('fixture refuses inherited credentials from a DSH tool subprocess without printing them', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-standard-check-env-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = createStandardFixture(dir)
  writeFileSync(target, '{"phase":"stage-one"}')
  const env = { ...process.env, DEEPSEEK_API_KEY: FAKE }
  const unsafe = spawnSync(process.execPath, ['check.mjs', 'first'], { cwd: dir, env, encoding: 'utf8' })
  assert.equal(unsafe.status, 3)
  assert.equal(unsafe.stdout + unsafe.stderr, '')
  delete env.DEEPSEEK_API_KEY
  const safe = spawnSync(process.execPath, ['check.mjs', 'first'], { cwd: dir, env, encoding: 'utf8' })
  assert.equal(safe.status, 0)
  assert.equal(safe.stdout, 'FIXTURE_CHECK_OK\n')
})

test('in-memory Standard overlay uses the private configured route and never points the service at the source vault', () => {
  const dump = [
    '- id: agy2dsh',
    '  name: agy2dsh',
    '  config:',
    '    remote:',
    '      dshGoCompat: true',
    '- id: preset-standard',
    '  name: "@deepseek-ai/dsh-agent-preset"',
    '  config:',
    '    id: standard',
    '    plugins:',
    '      - id: compaction-basic',
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    '      - id: command-compact',
    "        name: '@deepseek-ai/dsh-command-compact'",
  ].join('\n')
  const overlay = makeStandardProductOverlay(dump, { stage: 'full', geminiDir: '/agy-root',
    credentials: '/private-native-vault', credentialsInMemory: true })
  assert.match(overlay, /baseURL: !!js process\.env\.AGY2DSH_STANDARD_PRIVATE_ROUTE_KEY\n    apiKeyEnv: DEEPSEEK_API_KEY/)
  assert.doesNotMatch(overlay, /api\.deepseek\.com/)
  assert.match(overlay, /id: credentials\n  config:\n    watch: false/)
  assert.doesNotMatch(overlay, /private-native-vault/)
})

test('active route allows only one exact static native loopback row and preserves its path and port', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-native-route-fixture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'synthetic-active-profile')
  const parseEntryYaml = JSON.parse
  const row = baseURL => ({ id: 'llm-deepseek', config: { baseURL } })
  const permitted = 'http://127.0.0.1:34567/custom/api/'
  writeFileSync(path, JSON.stringify([row(permitted)]), { mode: 0o600 })
  assert.equal(await readExistingDeepSeekLoopback(path, { parseEntryYaml }), permitted)
  const invalid = [
    [row('https://api.deepseek.com/anthropic')],
    [row('http://127.0.0.1:34567/token?secret=sentinel')],
    [row('http://127.0.0.1:34567/path#fragment')],
    [row('http://user:pass@127.0.0.1:34567/')],
    [row('http://127.0.0.1.example.net/path')],
    [row('http://0x7f000001/path')],
    [row('https://127.0.0.1:99999/path')],
    [row('/path')],
    [row('http://127.0.0.1:2333'), row('http://[::1]:7780/other')],
    [{ ...row(permitted), disabled: true }],
    [{ ...row(permitted), name: 'unrelated-provider' }],
    [{ ...row(permitted), config: { baseURL: permitted, apiKeyEnv: 'OTHER_KEY' } }],
  ]
  for (const entries of invalid) {
    writeFileSync(path, JSON.stringify(entries))
    await assert.rejects(readExistingDeepSeekLoopback(path, { parseEntryYaml }), error =>
      error.message === 'existing DeepSeek loopback configuration unavailable' && !error.stack.includes('sentinel'))
  }
  for (const [entries, reason] of [
    [[], 'route-root-id-missing'],
    [[row(permitted), row(permitted)], 'route-root-id-ambiguous'],
    [[{ id: 'llm-deepseek' }], 'route-config-type'],
    [[row(42)], 'route-base-url-type'],
    [[row('http://127.0.0.1.example.net/sentinel')], 'route-loopback-grammar'],
  ]) {
    writeFileSync(path, JSON.stringify(entries))
    await assert.rejects(readExistingDeepSeekLoopback(path, { parseEntryYaml }), error =>
      error.reason === reason && !error.stack.includes('sentinel'))
  }
  chmodSync(path, 0o666)
  await assert.rejects(readExistingDeepSeekLoopback(path, { parseEntryYaml }), { reason: 'route-patch-mode' })
})

test('explicit official-default mode composes native bundle, active profile and home layers and rejects any reroute', t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-official-route-fixture-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dir = join(home, 'profiles', 'web')
  mkdirSync(dir, { recursive: true })
  const active = join(dir, 'cordis.patch.yml')
  const homePatch = join(home, 'cordis.patch.yml')
  writeFileSync(active, '[]')
  writeFileSync(homePatch, '[]')
  const layers = [[{ bundle: true }], [{ profile: true }], [{ home: true }]]
  let config
  let skippedBundles = []
  const deps = {
    installAnchor: '/fixture/runtime/package.json',
    loadProfileDirectory(_, path) {
      assert.equal(path, dir)
      return { patchPath: active, skippedBundles, layers: [{ patches: layers[0] }], patches: layers[1] }
    },
    loadOverlayPatches(_, path) {
      assert.equal(path, homePatch)
      return layers[2]
    },
    composeEntries(actual) {
      assert.deepEqual(actual, layers)
      return [{ id:'llm-deepseek', name:'@deepseek-ai/dsh-llm-deepseek-api-key', config }]
    },
  }
  assert.equal(verifyExistingOfficialDeepSeekDefault(active, deps), 'https://api.deepseek.com/anthropic')
  config = { baseURL: 'http://127.0.0.1:9444/sentinel' }
  assert.throws(() => verifyExistingOfficialDeepSeekDefault(active, deps), { reason: 'route-native-default-not-effective' })
  config = { apiKeyEnv: 'OTHER_PROVIDER' }
  assert.throws(() => verifyExistingOfficialDeepSeekDefault(active, deps), { reason: 'route-api-key-reference' })
  config = undefined
  skippedBundles = [{ packageName:'known-incomplete' }]
  assert.throws(() => verifyExistingOfficialDeepSeekDefault(active, deps), { reason: 'route-native-compose-unavailable' })
})
