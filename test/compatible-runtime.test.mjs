import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { agyPlatformKey, readBinaryVersion } from '../src/acp/agy-binary.mjs'
import { ensureBridgeAgentDefinition } from '../src/acp/agy-bridge-host.mjs'
import { BUILDS, prepareRuntime } from '../src/acp/compatible-runtime.mjs'
import { openInvocationHooks } from '../src/acp/invocation-hooks.mjs'
import { normalizeConfig, nativeCheckpointBinary } from '../src/config.mjs'

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'agy-product-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function sha(file) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(file)) hash.update(bytes)
  return hash.digest('hex')
}

test('automatic checkpoint interception requires no pin and an explicit off setting survives', () => {
  assert.equal(normalizeConfig().compactor.interceptNativeAutoCheckpoint, false)
  assert.equal(normalizeConfig().compactor.nativeCheckpointPolicy, 'ask')
  assert.equal(nativeCheckpointBinary(normalizeConfig()), undefined)
  assert.equal(normalizeConfig({ compactor: { interceptNativeAutoCheckpoint: true } }).compactor.interceptNativeAutoCheckpoint, true)
  assert.equal(normalizeConfig({ compactor: { interceptNativeAutoCheckpoint: false } }).compactor.interceptNativeAutoCheckpoint, false)
  assert.equal(normalizeConfig({ compactor: { nativeCheckpointPolicy: 'dsh-recompact' } }).compactor.nativeCheckpointPolicy, 'dsh-recompact')
  assert.equal(normalizeConfig({ compactor: { nativeCheckpointPolicy: 'keep-agy' } }).compactor.nativeCheckpointPolicy, 'keep-agy')
  assert.equal(normalizeConfig({ compactor: { nativeCheckpointPolicy: 'invalid-policy' } }).compactor.nativeCheckpointPolicy, 'ask')
})

test('worker keeps existing hooks, uses the same stores and leaves no global registration', async t => {
  const root = await scratch(t)
  const target = join(root, 'config', 'hooks.json')
  await mkdir(dirname(target))
  const body = JSON.stringify({ custom: { enabled: false } })
  await writeFile(target, body)
  const hooks = await openInvocationHooks({ geminiDir: root })
  const view = hooks.geminiDir
  try {
    const groups = JSON.parse(await readFile(join(view, 'config', 'hooks.json')))
    assert.equal(groups.custom.enabled, false)
    assert.equal(Object.values(groups).filter(h => h.PostToolUse && h.PreInvocation && h.Stop).length, 1)
    await writeFile(join(view, 'antigravity-cli', 'test'), 'ok')
    assert.equal(await readFile(join(root, 'antigravity-cli', 'test'), 'utf8'), 'ok')
  } finally { await hooks.close() }
  assert.equal(await readFile(target, 'utf8'), body)
  await assert.rejects(stat(view), { code: 'ENOENT' })
  const bridge = await ensureBridgeAgentDefinition(root)
  await writeFile(bridge, 'customized by the user')
  await assert.rejects(ensureBridgeAgentDefinition(root), { code: 'AGY_BRIDGE_CONFLICT' })
  assert.equal(await readFile(bridge, 'utf8'), 'customized by the user')
})

test('a corrupt release is rejected before execution or publication', async t => {
  if (!BUILDS[await agyPlatformKey()]) return t.skip('requires a supported platform')
  const dshHome = await scratch(t)
  const fetchImpl = async () => new Response('not a release')
  await assert.rejects(prepareRuntime({ dshHome, executable: process.execPath, fetchImpl }), { code: 'AGY_ARCHIVE_MISMATCH' })
})

const alternate = process.env.AGY2DSH_TEST_OTHER_CLI
test('real different AGY release: one download, offline restart, opt-out, tamper repair, unchanged original',
  { skip: !alternate, timeout: 360_000 }, async t => {
    const dshHome = await scratch(t)
    const pin = BUILDS[await agyPlatformKey()]
    const original = await sha(alternate)
    assert.notEqual(original, pin.original)
    const installed = readBinaryVersion(alternate, { disableAutoUpdate: true })
    assert.ok(installed && installed !== '1.5.28')
    let downloads = 0
    const options = { dshHome, executable: alternate, fetchImpl: (url, init) => {
      assert.equal(++downloads, 1)
      assert.equal(url, pin.url)
      return fetch(url, init)
    } }
    const [on, second] = await Promise.all([prepareRuntime(options), prepareRuntime(options)])
    assert.deepEqual(second, on)
    const time = (await stat(on.path)).mtimeMs
    const record = join(dirname(on.path), 'runtime.json')
    assert.deepEqual(JSON.parse(await readFile(record)), on)
    assert.equal(await sha(on.path), pin.dsh)
    const off = await prepareRuntime({ ...options, intercept: false })
    assert.equal(await sha(off.path), pin.original)
    assert.notEqual(on.path, off.path)
    assert.deepEqual(await prepareRuntime(options), on)
    assert.equal((await stat(on.path)).mtimeMs, time)
    await writeFile(on.path, 'damaged cache entry')
    assert.deepEqual(await prepareRuntime(options), on)
    assert.equal(await sha(on.path), pin.dsh)
    assert.equal(await sha(alternate), original)
    assert.equal(downloads, 1)
    console.log(JSON.stringify({ installed, original, selected: on.version, worker: on.sha256, off: off.sha256, downloads }))
  })
