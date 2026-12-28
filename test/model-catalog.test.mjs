import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { apply as applyRoot } from '../src/index.mjs'
import { AGY_PROVIDER_ID as provider, isSupportedDshVersion, normalizeConfig } from '../src/config.mjs'
import { deriveModelEfforts } from '../src/acp/agy-protocol-adapter.mjs'
import { nativeTokenPath } from '../src/acp/agy-auth.mjs'
import { AgyStateStore } from '../src/acp/state-store.mjs'
import { conversationStorePath } from '../src/acp/conversation-store.mjs'
import { apply, createAgyLlmAdapter, probeAgyModelCatalog, toDshLlmModels } from '../src/dsh-plugin/llm-provider.mjs'
import { createHostActionHandler, hostActionPolicy } from '../src/webui/host-actions.mjs'

const neon = 'gemini-4-neon'
const claude = 'claude-sonnet-5-5'
const route = { provider }


test('ACP catalog orders thinking levels without changing current or default effort', () => {
  const nativeOrder = ['high', 'xhigh', 'medium', 'low']
  const availableModels = nativeOrder.map(id => ({ modelId: `${neon}-${id}` }))
  const inactive = deriveModelEfforts({ baseModelId: neon, availableModels, currentModelId: claude })
  assert.deepEqual(inactive.efforts.map(e => e.id), ['low', 'medium', 'high', 'xhigh'])
  assert.equal(inactive.defaultEffort, 'high')

  const effortOption = { currentValue: 'medium', options: [{ value: 'medium', name: 'Native Medium' }] }
  const active = deriveModelEfforts({ baseModelId: neon, availableModels, currentModelId: neon, effortOption })
  assert.deepEqual(active.efforts.map(e => e.id), ['low', 'medium', 'high', 'xhigh'])
  assert.equal(active.efforts[1].name, 'Native Medium')
  assert.equal(active.defaultEffort, 'medium')
})

test('ACP thought_level fallback orders known levels and preserves custom options', () => {
  const options = ['high', 'custom', 'xhigh', 'medium', 'low'].map(value => ({ value, name: value }))
  const effortOption = { currentValue: 'high', options }
  const result = deriveModelEfforts({ baseModelId: neon, currentModelId: neon, effortOption })
  assert.deepEqual(result.efforts.map(e => e.id), ['low', 'custom', 'medium', 'high', 'xhigh'])
  assert.equal(result.defaultEffort, 'high')
  assert.equal(options[0].value, 'high')
})

function isolated(t) {
  const root = mkdtempSync(join(tmpdir(), 'agy-catalog-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return normalizeConfig({ stateFile: join(root, 'state.db'), acp: { executable: '/fixture/agy', geminiDir: root } })
}

function catalog(ids = [neon, claude]) {
  return { sessionId: 'probe', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: ids[0],
    options: ids.map(value => ({ value, name: value })) }] }
}

function transport(newSession, { image = true, close } = {}) {
  return options => ({
    async request(method) {
      if (method === 'initialize') return { protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.28' }, agentCapabilities: { promptCapabilities: { image } } }
      if (method === 'session/new') return newSession(options)
      assert.equal(method, 'session/close')
    },
    close,
    async shutdown() {},
  })
}

test('image pricing needs an AGY model and stays synchronous before and after multimodal discovery', async t => {
  let probes = 0
  const adapter = createAgyLlmAdapter(isolated(t), {
    enableLiveProbe: true,
    connect: transport(() => { probes++; return catalog([neon]) }),
  })
  t.after(() => adapter.disposeAll())
  for (const model of [undefined, '', '   ', 123]) assert.equal(adapter.imageRequestPricing(provider, model), undefined)
  assert.equal(adapter.imageRequestPricing(undefined, neon), undefined)
  const image = { type: 'image', attachment: { attachmentId: 'sha256:' + 'a'.repeat(64),
    width: 800, height: 600, bytes: 2048, mediaType: 'image/png' } }
  const price = () => adapter.imageRequestPricing(provider, neon).priceImages([image])
  const before = price()
  assert.deepEqual(before, [{ visualTokens: 1120, text: '' }])
  assert.equal(probes, 0)
  const discovered = await adapter.discoverModels(route)
  assert.deepEqual(discovered.map(m => m.id), [neon])
  assert.deepEqual(price(), before)
  assert.equal(probes, 1)
})

test('catalog probes retire only their own stores after close or confirmed worker exit', async t => {
  const config = isolated(t)
  const { geminiDir, appDataDir } = config.acp
  const stateStore = new AgyStateStore(config.stateFile)
  t.after(() => stateStore.close())
  for (const mode of ['fresh', 'existing', 'referenced', 'delayed']) {
    const sessionId = randomUUID()
    const path = conversationStorePath(geminiDir, sessionId, appDataDir)
    mkdirSync(dirname(path), { recursive: true })
    if (mode === 'existing') writeFileSync(path, 'existing')
    const exit = Promise.withResolvers()
    const connect = options => {
      const base = transport(() => {
        if (mode !== 'existing') writeFileSync(path, 'created')
        if (mode === 'referenced') stateStore.retain('branch', { nativeId: sessionId, geminiDir, appDataDir })
        return { ...catalog(), sessionId }
      })(options)
      return { ...base, finished: exit.promise, async request(method) {
        if (method === 'session/close' && mode === 'delayed') throw new Error('disconnected')
        return base.request(method)
      } }
    }
    const result = await probeAgyModelCatalog({ ...config.acp, stateStore, connect })
    assert.equal(result.models.length, 2)
    assert.equal(existsSync(path), mode !== 'fresh')
    exit.resolve()
    if (mode === 'delayed') {
      for (let i = 0; i < 100 && existsSync(path); i++) await new Promise(resolve => setTimeout(resolve, 5))
      assert.equal(existsSync(path), false)
    }
  }
})

test('discovery and exact lookup share per-model observations, estimates and unknown capabilities', async t => {
  const windows = new Map([[neon, 128_000]])
  const ctx = { get: key => key === 'agy2dsh' ? { contextWindowForModel: id => windows.get(id) } : undefined }
  let probes = 0
  const adapter = createAgyLlmAdapter(isolated(t), {
    ctx,
    connect: transport(({ onUpdate }) => {
      probes++
      onUpdate({ sessionId: 'probe', update: { sessionUpdate: 'usage_update', size: 96_000 } })
      onUpdate({ sessionId: 'unrelated', update: { sessionUpdate: 'usage_update', size: 1 } })
      return catalog([claude, neon, 'gemini-4-carbon', 'future-model', neon, ''])
    }, { image: false }),
  })
  const discovered = await adapter.discoverModels(route)
  // gemini-4-carbon uses the 512k prior with original-mode 90% headroom (460_800).
  assert.deepEqual(discovered.map(m => m.contextWindow), [96_000, 128_000, 460_800, 230_400])
  for (const entry of discovered) {
    const resolved = await adapter.resolveModel(provider, entry.id)
    assert.equal(resolved.context?.contextWindow, entry.contextWindow)
    assert.deepEqual(resolved.inputModalities, ['text'])
    assert.deepEqual(entry.inputModalities, resolved.inputModalities)
  }
  assert.deepEqual(adapter.catalogStatus(), { source: 'live', count: 4, observed: 2, estimated: 2, lastCall: 'unknown' })
  assert.deepEqual(await adapter.resolveModel(provider, 'claude-unlisted'), { provider, id: 'claude-unlisted', name: 'claude-unlisted', context: { contextWindow: 180_000 } })
  windows.set('claude-unlisted', 8_192)
  assert.deepEqual((await adapter.prepareCall(provider, 'claude-unlisted')).model,
    { provider, id: 'claude-unlisted', name: 'claude-unlisted', context: { contextWindow: 8_192 } })
  assert.equal(probes, 1)
  windows.set(neon, 64_000)
  assert.equal((await adapter.resolveModel(provider, neon)).context.contextWindow, 64_000)
  assert.equal((await adapter.discoverModels(route))[1].contextWindow, 64_000)
  await assert.rejects(adapter.discoverModels({ provider: 'unrelated', apiKey: 'not-used' }), /requires the antigravity-acp route/)
  assert.equal(probes, 2)
})

test('empty or rejected ACP listings only produce marked, retryable selector entries and sanitized errors', async t => {
  const config = isolated(t)
  assert.deepEqual(toDshLlmModels([]), [])
  assert.equal(await probeAgyModelCatalog({ ...config.acp, connect: transport(() => catalog([])) }), null)
  for (const [error, issue] of [[null, 'empty'], [{ code: 'agy-auth-required' }, 'auth'], [{ status: 403 }, 'denied'],
    [{ status: 429 }, 'quota-or-rate-limit'], [{ code: 'QUOTA' }, 'quota'], [{ code: 'RATE_LIMIT' }, 'rate-limit'], [{}, 'failed']]) {
    let probes = 0
    const events = []
    const adapter = createAgyLlmAdapter(config, { ctx: { emit: (...args) => events.push(args) }, connect: transport(() => {
      if (++probes >= 3) return catalog([claude])
      if (error) throw Object.assign(new Error('sensitive upstream diagnostic'), error)
      return catalog([])
    }) })
    const fallback = await adapter.listModels()
    assert.equal(fallback.length, 3)
    assert.ok(fallback.every(m => m.badge.tone === 'warning' && m.badge.text.zh.includes('未验证')))
    await assert.rejects(adapter.discoverModels(route), { message: `AGY model discovery failed (${issue})` })
    assert.deepEqual(adapter.catalogStatus(), { source: 'fallback', count: 3, estimated: 3, observed: 0, issue, lastCall: 'unknown' })
    const [model] = await adapter.listModels()
    assert.equal(model.id, claude)
    assert.equal(model.badge, undefined)
    // Claude uses the 200k prior with original-mode 90% headroom (180_000).
    assert.equal((await adapter.resolveModel(provider, claude)).context.contextWindow, 180_000)
    assert.equal(probes, 3)
    assert.deepEqual(events, [['llm/models-updated', provider]])
    assert.equal(adapter.catalogStatus().issue, undefined)
  }
})

test('an unavailable CLI and a failed working copy are separate from ACP authentication', async t => {
  const config = isolated(t)
  for (const [code, issue] of [['AGY_MISSING', 'missing'], ['EACCES', 'runtime']]) {
    const service = { prepareRuntime: async () => { throw Object.assign(new Error('sensitive'), { code }) } }
    const adapter = createAgyLlmAdapter(config, { ctx: { get: key => key === 'agy2dsh' ? service : undefined } })
    assert.ok((await adapter.listModels())[0].badge)
    assert.equal(adapter.catalogStatus().issue, issue)
  }
})

test('terminal login, configuration changes and explicit discovery replace a live cache immediately', async t => {
  const config = isolated(t)
  const file = nativeTokenPath(config.acp)
  mkdirSync(dirname(file), { recursive: true })
  let probes = 0
  const adapter = createAgyLlmAdapter(config, { connect: transport(() => catalog([`revision-${++probes}`])) })
  const id = async () => (await adapter.listModels())[0].id
  assert.equal(await id(), 'revision-1')
  writeFileSync(file, '{}')
  assert.deepEqual(await Promise.all([id(), id()]), ['revision-2', 'revision-2'])
  config.acp.executable = '/fixture/updated'
  assert.equal(await id(), 'revision-3')
  assert.equal((await adapter.discoverModels(route))[0].id, 'revision-4')
  assert.equal(await id(), 'revision-4')
})

test('successful listings expire after five minutes and notify selectors on renewal', async t => {
  let now = Date.now(), probes = 0
  t.mock.method(Date, 'now', () => now)
  const events = []
  const adapter = createAgyLlmAdapter(isolated(t), { ctx: { emit: (...args) => events.push(args) },
    connect: transport(() => catalog([`revision-${++probes}`])) })
  assert.equal((await adapter.listModels())[0].id, 'revision-1')
  now += 299_999
  assert.equal((await adapter.listModels())[0].id, 'revision-1')
  now++
  assert.equal((await adapter.listModels())[0].id, 'revision-2')
  assert.deepEqual(events, [['llm/models-updated', provider]])
})

test('concurrent consumers share a probe, cancellation is local, invalidated results cannot overwrite a newer listing', async t => {
  const started = Promise.withResolvers(), held = Promise.withResolvers()
  let probes = 0, closed = 0
  const adapter = createAgyLlmAdapter(isolated(t), { connect: transport(() => {
    if (++probes === 1) { started.resolve(); return held.promise }
    return catalog(['fresh'])
  }, { close: () => { closed++ } }) })
  const first = adapter.listModels()
  await started.promise
  const cancelled = new AbortController()
  const attached = Promise.withResolvers()
  const original = cancelled.signal.addEventListener.bind(cancelled.signal)
  t.mock.method(cancelled.signal, 'addEventListener', (...args) => {
    original(...args)
    attached.resolve()
  })
  const second = adapter.discoverModels(route, cancelled.signal)
  await attached.promise
  cancelled.abort()
  await assert.rejects(second, { name: 'AbortError' })
  assert.equal(closed, 0)
  adapter.invalidateCache()
  assert.equal(closed, 1)
  assert.equal((await adapter.listModels())[0].id, 'fresh')
  held.resolve(catalog(['old']))
  await assert.rejects(first, { name: 'AbortError' })
  assert.equal((await adapter.listModels())[0].id, 'fresh')
  assert.equal(probes, 2)
})

test('a model catalog probe retains the auxiliary process slot until shutdown', { timeout: 2000 }, async t => {
  const start = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const config = isolated(t)
  config.acp.maxConcurrentAuxiliary = 1
  let startedAux = false
  const adapter = createAgyLlmAdapter(config, {
    connect: transport(() => { start.resolve(); return finish.promise }),
    createHost: () => ({
      async *stream() { startedAux = true; yield { type: 'finish', reason: { kind: 'stop' } } },
      async dispose() {},
    }),
  })
  t.after(() => { finish.resolve(catalog()); return adapter.disposeAll() })
  const probe = adapter.discoverModels(route)
  await start.promise
  const aux = Array.fromAsync(adapter.stream({ provider, model: neon, purpose: 'title',
    messages: [{ role: 'user', content: 'hello' }] }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(startedAux, false)
  finish.resolve(catalog())
  await probe
  assert.equal((await aux).at(-1).reason.kind, 'stop')
  assert.equal(startedAux, true)
})

test('a cancelled sole reader closes the probe and a fresh listing retains the last observed size when ACP omits it', async t => {
  const started = Promise.withResolvers(), held = Promise.withResolvers()
  let probes = 0, closed = 0
  const adapter = createAgyLlmAdapter(isolated(t), { connect: transport(({ onUpdate }) => {
    if (++probes === 1) { started.resolve(); return held.promise }
    if (probes === 2) onUpdate({ sessionId: 'probe', update: { sessionUpdate: 'usage_update', size: 128_000 } })
    return catalog()
  }, { close: () => { closed++; held.resolve(catalog(['stale'])) } }) })
  const controller = new AbortController()
  const first = adapter.discoverModels(route, controller.signal)
  await started.promise
  controller.abort()
  await assert.rejects(first, { name: 'AbortError' })
  assert.equal(closed, 1)
  assert.equal((await adapter.discoverModels(route))[0].contextWindow, 128_000)
  assert.equal((await adapter.discoverModels(route))[0].contextWindow, 128_000)
  assert.equal(probes, 3)
})

test('Host login, config changes and AGY call diagnostics are independent of cached login and listing success', async t => {
  const config = isolated(t)
  const events = [], listeners = new Map()
  const root = applyRoot({ on: (event, fn) => listeners.set(event, fn), emit: (...args) => events.push(args) }, config)
  t.after(() => root.stateStore.close())
  let probes = 0
  const adapter = createAgyLlmAdapter(config, {
    ctx: { get: key => key === 'agy2dsh' ? root : undefined },
    connect: transport(() => { probes++; return catalog() }),
    createHost: () => ({
      async *stream() { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA', status: 429, message: 'sensitive' } } } },
      async dispose() {},
    }),
  })
  const unbind = root.bindModelCatalog(adapter)
  await adapter.listModels()
  await Array.fromAsync(adapter.stream({ sessionId: 'test', provider, model: neon, messages: [] }))
  const origin = 'https://test.invalid'
  const handler = createHostActionHandler(() => config, {
    policy: hostActionPolicy({ AGY2DSH_WEB_ACTION_ORIGIN: origin, AGY2DSH_WEB_ACTIONS: 'login' }),
    inspectBinary: async () => ({ found: true, path: 'sensitive' }),
    sqliteStatus: () => ({ state: 'verified', agyVersion: '1.5.31' }), catalogStatus: root.catalogStatus, refreshModels: root.refreshModels,
    inspectAuth: async () => ({ status: 'authenticated', email: 'sensitive' }), interactive: () => true, login: async () => {},
  })
  const action = async action => (await handler(new Request(origin, { method: 'POST', body: JSON.stringify({ action }),
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Agy2dsh-Action': '1' } }))).json()
  const status = await action('status')
  assert.doesNotMatch(JSON.stringify(status), /sensitive/)
  assert.equal(status.auth, 'authenticated')
  assert.equal(status.sqlite.state, 'verified')
  assert.equal(status.catalog.source, 'live')
  assert.equal(status.catalog.lastCall, 'quota')
  assert.equal(probes, 1)
  root.reportModelOutcome(neon, { kind: 'error', error: { code: 'RATE_LIMIT' } })
  assert.equal((await action('status')).catalog.lastCall, 'rate-limit')
  root.reportModelOutcome(neon, { kind: 'completed' })
  assert.equal((await action('status')).catalog.lastCall, 'success')
  root.observeContextWindow(neon, 128_000)
  assert.deepEqual(await action('login'), { ok: true })
  assert.equal(root.contextWindowForModel(neon), undefined)
  assert.equal(root.catalogStatus().source, 'idle')
  assert.equal(root.catalogStatus().lastCall, 'unknown')
  await adapter.listModels()
  listeners.get('loader/volatile-update')([['acp', 'mcpChannelMode']])
  await adapter.listModels()
  assert.equal(probes, 3)
  assert.deepEqual(events, [['llm/models-updated', provider], ['llm/models-updated', provider]])
  unbind()
  assert.equal(root.catalogStatus().source, 'idle')
  await adapter.disposeAll()
})

const manifest = [process.env.AGY2DSH_DSH_DIR, join(homedir(), '.local/lib/dsh-runtimes/0.4.0-rc.1/app')]
  .filter(Boolean).map(root => join(root, 'node_modules/@deepseek-ai/dsh/package.json')).find(existsSync)

async function createRuntime(t) {
  const host = createRequire(manifest)
  const dshVersion = host(manifest).version
  assert.equal(isSupportedDshVersion(dshVersion), true, `unsupported DSH ${dshVersion}`)
  const load = module => import(pathToFileURL(host.resolve(`@deepseek-ai/${module}`)).href)
  const { Context } = await load('cordis')
  const { LlmRuntime } = await load('dsh-llm')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  return ctx
}

test('pinned 0.4 RC1 LlmRuntime keeps offline catalog membership and rejects unverified explicit discovery', { skip: !manifest }, async t => {
  const ctx = await createRuntime(t)
  let bound
  ctx.provide('agy2dsh', { bindModelCatalog(adapter) { bound = adapter; return () => { bound = undefined } } })
  const saved = process.env.AGY2DSH_DISABLE_LIVE_PROBE
  process.env.AGY2DSH_DISABLE_LIVE_PROBE = '1'
  try { apply(ctx, isolated(t)) } finally {
    if (saved === undefined) delete process.env.AGY2DSH_DISABLE_LIVE_PROBE
    else process.env.AGY2DSH_DISABLE_LIVE_PROBE = saved
  }
  const [first] = await ctx.llm.listModels(provider)
  assert.equal(bound?.catalogStatus().issue, 'disabled')
  assert.equal(first.badge.tone, 'warning')
  assert.equal(await ctx.llm.isModelInCatalog(provider, neon), true)
  assert.equal((await ctx.llm.resolveModelInfo(provider, neon)).badge, undefined)
  assert.deepEqual((await ctx.llm.resolveModelInfo(provider, 'unknown-model')).context, { contextWindow: 230_400 })
  await assert.rejects(ctx.llm.discoverModels('agy2dsh', route), /disabled/)
  assert.equal((await ctx.llm.listModels(provider)).length, 3)
})

test('pinned 0.4 RC1 remote discovery and resolution both return the ACP-observed window', { skip: !manifest }, async t => {
  const ctx = await createRuntime(t)
  const adapter = createAgyLlmAdapter(isolated(t), { ctx, connect: transport(({ onUpdate }) => {
    onUpdate({ sessionId: 'probe', update: { sessionUpdate: 'usage_update', size: 128_000 } })
    return catalog()
  }) })
  ctx.llm.registerAdapter([provider], adapter)
  ctx.llm.registerModelDiscovery('agy2dsh', adapter.discoverModels)
  const [first] = await ctx.llm.remoteDiscoverModels('agy2dsh', route, new AbortController().signal)
  assert.equal(first.contextWindow, 128_000)
  assert.equal((await ctx.llm.resolveModelInfo(provider, first.id)).context.contextWindow, first.contextWindow)
  await adapter.disposeAll()
})

test('createModelCatalog localMaxFor stays strictly scoped to each model without cross-model fallback', async () => {
  const { createModelCatalog } = await import('../src/dsh-plugin/model-catalog.mjs')
  const catalog = createModelCatalog({
    enabled: false,
    fallback: [],
    readConfig: () => ({ acp: {} }),
    load: async () => ({ models: [] }),
    shared: () => undefined,
    changed: () => {},
  })
  catalog.observeLocalMax('claude-sonnet-4-6', 128_000)
  assert.equal(catalog.localMaxFor('claude-sonnet-4-6'), 128_000)
  assert.equal(catalog.observedLocalMaxFor('claude-sonnet-4-6'), 128_000)
  assert.equal(catalog.observedLocalMaxFor('gemini-4-neon'), undefined)
  assert.equal(catalog.localMaxFor('gemini-4-neon', { includePrior: false }), undefined)
  assert.equal(catalog.localMaxFor('gemini-4-neon'), 512_000, 'unobserved model uses its own prior, never another model observation')
  assert.equal(catalog.localMaxFor('gemini-3.1-pro'), 256_000)
  assert.equal(catalog.localMaxFor(undefined), undefined)
})
