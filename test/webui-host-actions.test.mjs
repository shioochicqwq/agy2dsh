import test from 'node:test'
import assert from 'node:assert/strict'
import { createHostActionHandler, hostActionPolicy } from '../src/webui/host-actions.mjs'
import { profiledFsOptions, mountProfileFilesystem } from '../src/dsh-native/profile-fs.mjs'
import { normalizeConfig } from '../src/config.mjs'

const origin = 'https://test.example'
const policy = hostActionPolicy({AGY2DSH_WEB_ACTION_ORIGIN: origin, AGY2DSH_WEB_ACTIONS: 'version,install,update,login'})
const request = (data, headers = {}, method = 'POST') => new Request(origin + '/api/agy2dsh.host-actions', {
  method,
  headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Agy2dsh-Action': '1', ...headers },
  ...(method === 'GET' ? {} : { body: JSON.stringify(data) }),
})
const config = () => normalizeConfig({ acp: { executable: '/trusted/agy', geminiDir: '/trusted/config' } })

test('the settings diagnostics response omits account metadata, paths and tokens', async () => {
  let versionProbes = 0
  const noActions = hostActionPolicy({})
  const handler = createHostActionHandler(config, {
    policy: noActions,
    inspectBinary: async ({ readVersion }) => {
      versionProbes += Number(readVersion === true)
      return { found: true, source: 'config', version: null, path: '/trusted/agy' }
    },
    inspectAuth: async () => ({ status: 'authenticated', tokenFile: 'secret', email: 'secret', accountId: 'secret' }),
  })
  const r = await handler(request({action:'status'}))
  assert.equal(r.status, 200)
  const safe = await r.json()
  assert.deepEqual(safe, {
    ok: true,
    binary: { found: true, source: 'config', version: null },
    auth: 'authenticated',
    mcp: { configured: 'auto', detected: 'unknown' },
    actions: { install: false, update: false, login: false },
  })
  assert.equal(versionProbes, 0)
  assert.equal((await handler(request({action:'login'}))).status, 403)
  assert.equal(r.headers.get('cache-control'), 'no-store')
})

test('host actions use a fixed origin, explicit allowlist and no injected arguments', async () => {
  const invocations = []
  let source = null
  let tty = false
  const handler = createHostActionHandler(config, {
    policy, interactive: () => tty,
    inspectBinary: async (opts) => {
      assert.equal(opts.executable, '/trusted/agy')
      return { found: Boolean(source), source, path: source ? '/trusted/agy' : null, version: source ? 'agy 1.5.26' : null }
    },
    inspectAuth: async () => ({status: 'unauthenticated'}),
    preflight: async (dir) => invocations.push(['space', dir]),
    update: async (dir, {force}) => { invocations.push(['update', dir, force]); source = 'managed'; return { version: '1.5.26', installed: true } },
    login: async ({ executable, geminiDir }) => { invocations.push(['login', executable, geminiDir]) },
  })
  assert.equal((await handler(request({action:'install'}, {Origin:'https://other.example'}))).status, 403)
  assert.equal((await handler(request({action:'install', arguments:['-x']}))).status, 400)
  assert.equal((await handler(request({action:'install'}, {'Sec-Fetch-Site':'cross-site'}))).status, 403)
  assert.equal((await handler(request({}, {}, 'GET'))).status, 403)
  assert.equal(invocations.length, 0)
  assert.equal((await handler(request({action:'install'}))).status, 200)
  assert.equal((await handler(request({action:'install'}))).status, 409, 'no second copy of an installed executable')
  assert.equal((await handler(request({action:'update'}))).status, 200)
  assert.equal((await handler(request({action:'login'}))).status, 409, 'no pseudo-terminal or OAuth handoff on headless host')
  tty = true
  assert.equal((await handler(request({action:'login'}))).status, 200)
  assert.deepEqual(invocations.map(call=>[call[0],call[2]]), [
    ['space',undefined],['update',false],['space',undefined],['update',true],['login','/trusted/config'],
  ])
  assert.equal((await (await handler(request({action:'status'}))).json()).mcp.detected, 'unified')
})

test('unsafe origins are not accepted; safe loopback HTTP can be enabled', () => {
  for (const bad of ['*','https://example.org/path','http://example.org','https://a:b@example.org','https://example.org/']) {
    assert.equal(hostActionPolicy({AGY2DSH_WEB_ACTION_ORIGIN:bad, AGY2DSH_WEB_ACTIONS:'login'}).actions.size, 0)
  }
  assert.equal(hostActionPolicy({AGY2DSH_WEB_ACTION_ORIGIN:'http://127.0.0.1:3311',AGY2DSH_WEB_ACTIONS:'login,shell'}).actions.size, 1)
})

test('Pi, stock or external edit mounts never accidentally disable stock apply_patch', () => {
  const upstream = { name: 'tool-fs' }
  // Stock DSH mode (default) always mounts stock tool-fs with edit:true and applyPatch:true
  for (const name of ['pi','stock','external']) {
    const mounted = []
    const { enhancements } = normalizeConfig({ enhancements: { fileEditBackend: name } })
    assert.equal(enhancements.useStockDshMode, true)
    mountProfileFilesystem({plugin: (...args) => mounted.push(args)}, upstream, enhancements.fileEditBackend, enhancements)
    assert.deepEqual(mounted[0], [upstream, {edit:true, applyPatch:true}])
    assert.deepEqual(profiledFsOptions(name, enhancements), mounted[0][1])
    assert.equal(mounted.length, 1)
  }
  // Custom mode: `pi` keeps stock edit mounted globally (per-agent overlay handles AGY sessions),
  // while `external` disables stock edit and pins applyPatch:true.
  for (const name of ['pi','stock','external']) {
    const mounted = []
    const { enhancements } = normalizeConfig({ enhancements: { useStockDshMode: false, fileEditBackend: name } })
    mountProfileFilesystem({plugin: (...args) => mounted.push(args)}, upstream, enhancements.fileEditBackend, enhancements)
    assert.deepEqual(mounted[0], [upstream, {edit: name !== 'external', applyPatch: true}])
    assert.deepEqual(profiledFsOptions(name, enhancements), mounted[0][1])
    assert.equal(mounted.length, 1)
  }
})
