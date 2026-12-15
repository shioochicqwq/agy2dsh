import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture, hello } from './fixtures/sqlite-seed.mjs'
import { apply } from '../src/index.mjs'
import { AgyStateStore } from '../src/acp/state-store.mjs'
import { AgyBridgeHost, BRIDGE_AGENT_NAME } from '../src/acp/agy-bridge-host.mjs'
import { collectConversations } from '../src/acp/conversation-lifetime.mjs'
import { deleteConversation } from '../src/acp/conversation-store.mjs'
import { transcriptDigest } from '../src/acp/reconcile.mjs'
import { AgyAcpAgent } from '../src/dsh-plugin/acp-agent.mjs'
import { createAgyLlmAdapter } from '../src/dsh-plugin/llm-provider.mjs'
import { normalizeConfig } from '../src/config.mjs'

const model = 'gemini-4-neon'
const configOptions = [{ id: 'model', type: 'select', category: 'model', currentValue: model,
  options: [{ name: 'Gemini', value: model }] }]
const request = { sessionId: 'main', provider: 'antigravity-acp', model, messages: [{ role: 'user', content: 'next' }] }
const history = [{ role: 'user', content: 'past' }, { role: 'assistant', content: 'answer' }]

function runtime(t) {
  const f = fixture(t)
  const listeners = new Map()
  const effects = []
  const services = { sessions: new Map(), agents: new Map(), sessionPersistence: { async stat() {} } }
  const ctx = {
    get: key => services[key],
    on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name) },
    effect(setup) { effects.push(setup()) },
  }
  const config = { stateFile: join(f.cwd, 'state.json'), acp: { geminiDir: f.cwd, executable: '/unused' } }
  const api = services.agy2dsh = apply(ctx, config)
  const store = api.stateStore
  t.after(() => store.close())
  return { ...f, ctx, api, store, services, listeners, effects, config: normalizeConfig(config) }
}

// These worker fixtures have no physical DSH log. Test reference accounting
// directly here. The real deletion trigger is covered with rc.2 JSONL.
async function retireBindings(f, id) {
  assert.equal(f.store.delete(id), true)
  await collectConversations(f.store)
}

function native(f, { id = 'main', header, create = () => f.seed(), load, close } = {}) {
  const session = { id, header: { cwd: f.cwd, ...header }, snapshotEvents: () => [], deriveMessages: () => history, append() {} }
  return new AgyAcpAgent({ ctx: f.ctx, session, presetId: 'agy-native', stateStore: f.store, config: f.config,
    connect: () => ({ close() {}, shutdown() {}, async request(method, params) {
      if (method === 'initialize') return { ...hello, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, fork: {} } } }
      if (method === 'session/new' || method === 'session/fork') return { sessionId: create(), configOptions }
      if (method === 'session/load') return load ? load(params.sessionId) : { sessionId: params.sessionId, configOptions }
      if (method === 'session/close') return close?.(params.sessionId)
      return {}
    } }),
  })
}

function bridge(f, { exit, configure, forkStore, beforeReply, newSession, deleteStore } = {}) {
  return new AgyBridgeHost({ stateStore: f.store, geminiDir: f.cwd, forkStore, deleteStore,
    readCheckpoint: () => ({ steps: 1, generations: 1, executions: 1 }),
    startTransport: async ({ onUpdate }) => {
      const worker = Promise.withResolvers()
      return { exited: exit?.promise ?? worker.promise, close: () => worker.resolve(0), connection: {
        initialize: async () => hello,
        newSession: newSession ?? (async () => ({ sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions })),
        closeSession: async () => ({}),
        loadSession: async ({ sessionId }) => ({ sessionId, configOptions }),
        setSessionConfigOption: configure ?? (async () => ({ configOptions })),
        prompt: async ({ sessionId }) => {
          beforeReply?.(sessionId)
          onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } } })
          return { stopReason: 'end_turn' }
        },
      } }
    },
  })
}

test('Native keeps per-instance revisions and releases the last active lease only after worker close', async t => {
  const f = runtime(t)
  const old = native(f)
  await old._ensureConnected()
  const current = native(f)
  await current._ensureConnected()
  const path = f.file(current.nativeId)
  assert.ok(f.store.listResources('main').some(ref => ref.kind === 'current' && ref.owned))
  current.generation++
  current._persistState()
  assert.throws(() => old._persistState(), { code: 'AGY_STATE_CONFLICT' })
  assert.equal(f.store.get('main').generation, 2)
  f.store.delete('main')
  await old.dispose()
  assert.ok(existsSync(path))
  assert.throws(() => current._persistState(), { code: 'AGY_STATE_CONFLICT' })
  await current.dispose()
  assert.equal(existsSync(path), false)
})

test('Native rejects a stale rebind and collects the failed copy without deleting its referenced history', async t => {
  const f = runtime(t)
  const rival = new AgyStateStore(f.config.stateFile)
  t.after(() => rival.close())
  let candidate
  const agent = native(f, { load(sessionId) {
    candidate = sessionId
    rival.set('main', { generation: 4 }, { expectedRevision: rival.get('main').revision })
    return { sessionId, configOptions }
  } })
  const conn = await agent._ensureConnected()
  const original = agent.nativeId
  agent.nativeContextDirty = true
  await assert.rejects(agent._rebindCompactedSession(conn, new AbortController().signal), { code: 'AGY_STATE_CONFLICT' })
  assert.ok(candidate && candidate !== original)
  assert.equal(agent.nativeId, original)
  assert.equal(f.store.get('main').generation, 4)
  assert.equal(existsSync(f.file(candidate)), false)
  await agent.dispose()
  assert.ok(existsSync(f.file(original)))
})

test('A worker cannot substitute a user-owned empty seed for a fresh import, and rejected new seeds are reclaimed', async t => {
  const f = runtime(t)
  const existing = f.seed()
  const original = f.seed()
  let rejected
  const seeds = [original, existing]
  const agent = native(f, { create: () => seeds.shift() ?? (rejected = f.seed('unexpected-agent')) })
  const conn = await agent._ensureConnected()
  agent.nativeContextDirty = true
  const rebind = () => agent._rebindCompactedSession(conn, new AbortController().signal)
  await assert.rejects(rebind(), /distinct AGY seed/)
  assert.ok(existsSync(f.file(existing)))
  await assert.rejects(rebind(), /agent mismatch/)
  assert.equal(existsSync(f.file(rejected)), false)
  assert.equal(f.store.get('main').nativeId, original)
  await agent.dispose()
  assert.ok(existsSync(f.file(original)))
})

test('Native preserves pre-existing user history and pins the whole committed rotation and fork lineage', async t => {
  const f = runtime(t)
  const user = f.seed()
  const other = native(f, { id: 'user', create: () => user })
  await other._ensureConnected()
  await other.dispose()
  assert.equal(f.store.listResources('user')[0].owned, false)
  await retireBindings(f, 'user')
  assert.ok(existsSync(f.file(user)))

  const parent = native(f)
  const conn = await parent._ensureConnected()
  const old = parent.nativeId
  parent.nativeContextDirty = true
  await parent._rebindCompactedSession(conn, new AbortController().signal)
  const active = parent.nativeId
  parent.nativeCheckpoint = { conversationId: active, digest: transcriptDigest(history) }
  parent._persistState()
  await parent.dispose()
  assert.ok(f.store.listResources('main').some(r => r.kind === 'history' && r.nativeId === old))
  const child = native(f, { id: 'child', header: { parentSession: 'main', isSeeded: true } })
  await child._ensureConnected()
  await child.dispose()
  assert.ok(f.store.listResources('child').some(r => r.kind === 'fork' && r.nativeId === active))
  f.listeners.get('session/created')({ id: 'rewind', header: { parentSession: 'main', isSeeded: true } })
  await retireBindings(f, 'main')
  assert.equal(existsSync(f.file(old)), false)
  assert.ok(existsSync(f.file(active)))
  await retireBindings(f, 'child')
  assert.equal(existsSync(f.file(child.nativeId)), false)
  assert.ok(existsSync(f.file(active)))
  await retireBindings(f, 'rewind')
  assert.equal(existsSync(f.file(active)), false)
})

test('seeded tool material survives parent deletion without adopting other sources or arbitrary paths', async t => {
  const f = runtime(t)
  const nativeId = f.seed()
  const ref = { nativeId, step: 3, type: 'media', callId: 'read', messageId: 'file', attachmentId: 'normalized' }
  f.store.set('main', { nativeId, nativeReferences: [ref, { ...ref, messageId: 'omitted' }] }, {
    resources: [{ nativeId, geminiDir: f.cwd, owned: true, kind: 'current' }],
  })
  const event = id => ({ type: 'tool/result', data: { message: { id: 'file', toolCallId: 'read' }, meta: { agy: { nativeId: id } } } })
  f.listeners.get('session/created')({ id: 'child', header: { isSeeded: true },
    snapshotEvents: () => [event(nativeId), event(nativeId), event('../ignored')] })
  await retireBindings(f, 'main')
  assert.deepEqual(f.store.get('child').nativeReferences, [ref])
  assert.equal(f.store.listResources('child').length, 1)
  assert.ok(existsSync(f.file(nativeId)))
  await retireBindings(f, 'child')
  assert.equal(existsSync(f.file(nativeId)), false)
})

test('Bridge keeps replay points after disposal and through a regular rc.2 fork without a parent ID', async t => {
  const f = runtime(t)
  const host = bridge(f)
  const turn = await Array.fromAsync(host.stream({ ...request, messages: [...history, ...request.messages] }, { cwd: f.cwd }))
  const finish = turn.at(-1)
  assert.equal(finish.reason.kind, 'stop', JSON.stringify(finish))
  const id = host.conversationId
  const path = f.file(id)
  await host.dispose({ deleteOwned: true })
  assert.ok(existsSync(path))
  assert.equal(f.store.get('main').bridgeImport, null)
  assert.ok(f.store.listResources('main').some(ref => ref.owned && ref.kind === 'checkpoint' && ref.nativeId === id))
  const message = { role: 'assistant', source: { replayState: finish.replayState } }
  f.listeners.get('session/created')({ id: 'branch', header: { isSeeded: true }, deriveMessages: () => [],
    snapshotEvents: () => [{ type: 'assistant/message', data: { message } }] })
  await retireBindings(f, 'main')
  assert.ok(existsSync(path))
  await retireBindings(f, 'branch')
  assert.equal(existsSync(path), false)
})

test('Bridge cannot publish a candidate over a concurrent revision or delete files before worker exit', async t => {
  const f = runtime(t)
  const exit = Promise.withResolvers()
  let failed
  const host = bridge(f, { exit, configure: async ({ sessionId }) => {
    failed = sessionId
    f.store.set('main', { generation: 7 })
    return { configOptions }
  } })
  const turn = await Array.fromAsync(host.stream({ ...request, messages: [...history, ...request.messages] }, { cwd: f.cwd }))
  assert.equal(turn.at(-1).reason.kind, 'error')
  assert.ok(failed)
  assert.equal(f.store.get('main').generation, 7)
  assert.equal(f.store.get('main').bridgeImport, undefined)
  await collectConversations(f.store)
  assert.ok(existsSync(f.file(failed)))
  exit.resolve(0)
  await host.dispose()
  assert.equal(existsSync(f.file(failed)), false)
})

test('A stale Bridge reply cannot attach an unpublished checkpoint to the newer revision', async t => {
  const f = runtime(t)
  let stale
  const host = bridge(f, { beforeReply(id) {
    stale = id
    f.store.set('main', { generation: 8, bridgeImport: null }, {
      expectedRevision: f.store.get('main').revision, scope: 'bridge', resources: [],
    })
  } })
  const turn = await Array.fromAsync(host.stream({ ...request, messages: [...history, ...request.messages] }, { cwd: f.cwd }))
  assert.equal(turn.at(-1).reason.failure.code, 'AGY_STATE_CONFLICT')
  await host.dispose()
  assert.equal(f.store.get('main').generation, 8)
  assert.deepEqual(f.store.listResources('main'), [])
  assert.ok(stale)
  assert.equal(existsSync(f.file(stale)), false)
})

test('A cancelled creation that resolves after exit releases its own late handle', { timeout: 3000 }, async t => {
  const f = runtime(t)
  const started = Promise.withResolvers()
  const result = Promise.withResolvers()
  const removed = Promise.withResolvers()
  const host = bridge(f, {
    newSession: async () => { started.resolve(); return await result.promise },
    async deleteStore(...args) { await deleteConversation(...args); removed.resolve(args[1]) },
  })
  const cancel = new AbortController()
  const turn = Array.fromAsync(host.stream({ ...request, signal: cancel.signal }, { cwd: f.cwd }))
  await started.promise
  cancel.abort()
  await turn
  await host.dispose()
  const sessionId = f.seed(BRIDGE_AGENT_NAME)
  result.resolve({ sessionId, configOptions })
  assert.equal(await removed.promise, sessionId)
  assert.equal(existsSync(f.file(sessionId)), false)
})

for (const code of ['AGY_PREFIX_TRIM', 'AGY_UNVERIFIED_SERIALIZATION']) {
  test(`Bridge ${code} retires a live prefix and bypasses its checkpoint after restart`, async t => {
    const f = runtime(t)
    let reject = false
    const live = bridge(f, { beforeReply() {
      if (reject) throw Object.assign(new Error('serialization rejected'), { code })
    } })
    const first = await Array.fromAsync(live.stream(request, { cwd: f.cwd }))
    const replayState = first.at(-1).replayState
    const assistant = { role: 'assistant', content: [{ type: 'text', text: 'reply' }], source: { replayState } }
    const original = live.conversationId
    const messages = [...request.messages, assistant, { role: 'user', content: 'continue' }]
    const followUp = { ...request, messages }
    assert.equal(replayState.response.digest, transcriptDigest(messages.slice(0, -1)))
    reject = true
    const failed = await Array.fromAsync(live.stream(followUp, { cwd: f.cwd }))
    assert.equal(failed.at(-1).reason.failure.code, code)
    assert.equal(failed.some(c => c.type === 'text-delta'), false)
    await live.dispose()
    assert.equal(f.store.get('main').bridgeContextDirty, true)
    assert.equal(f.store.get('main').bridgeImport, null)
    assert.ok(existsSync(f.file(original)))
    let forks = 0
    const retry = bridge(f, { forkStore: () => { forks++; return f.seed(BRIDGE_AGENT_NAME) }, beforeReply(id) {
      assert.equal(f.store.get('main').bridgeContextDirty, true)
      assert.notEqual(id, original)
      const rows = f.withDb(id, db => db.prepare('SELECT step_type FROM steps ORDER BY idx').all())
      assert.deepEqual(rows.map(r => r.step_type), [14, 15])
    } })
    const recovered = await Array.fromAsync(retry.stream(followUp, { cwd: f.cwd }))
    assert.equal(recovered.at(-1).reason.kind, 'stop', recovered.at(-1).reason.failure?.message)
    assert.equal(forks, 0)
    assert.equal(f.store.get('main').bridgeContextDirty, false)
    assert.equal(f.store.get('main').bridgeImport, null)
    await retry.dispose()
    assert.ok(existsSync(f.file(original)))
  })
}

test('An interrupted Bridge import survives a restart, while an independent summary leaves no durable binding', async t => {
  const f = runtime(t)
  const before = bridge(f)
  const cancel = new AbortController()
  const set = f.store.set.bind(f.store)
  f.store.set = (key, patch, options) => {
    const saved = set(key, patch, options)
    if (patch.bridgeImport) cancel.abort()
    return saved
  }
  const input = { ...request, messages: [...history, ...request.messages] }
  await Array.fromAsync(before.stream({ ...input, signal: cancel.signal }, { cwd: f.cwd }))
  await before.dispose({ deleteOwned: true })
  const receipt = f.store.get('main').bridgeImport
  assert.ok(existsSync(f.file(receipt.conversationId)))
  f.store.set = set
  const resumed = bridge(f)
  const chunks = await Array.fromAsync(resumed.stream(input, { cwd: f.cwd }))
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(resumed.conversationId, receipt.conversationId)
  await resumed.dispose()
  let forked = false
  const revision = f.store.get('main').revision
  const summary = bridge(f, { forkStore: () => { forked = true; return f.seed(BRIDGE_AGENT_NAME) } })
  const plan = { kind: 'restore', conversationId: receipt.conversationId, replay: request.messages }
  const output = await Array.fromAsync(summary.stream({ ...input, purpose: 'compaction' }, { cwd: f.cwd, handoff: { plan } }))
  assert.equal(output.at(-1).reason.kind, 'stop')
  assert.equal(forked, false)
  const temporary = summary.conversationId
  assert.notEqual(temporary, receipt.conversationId)
  assert.ok(existsSync(f.file(temporary)))
  await summary.dispose({ deleteOwned: true })
  assert.equal(f.store.get('main').revision, revision)
  assert.equal(existsSync(f.file(temporary)), false)
  assert.ok(existsSync(f.file(receipt.conversationId)))
})

test('Detach retires the exact agent host and teardown waits for in-flight disposal and auxiliary hosts', async t => {
  const f = runtime(t)
  const disposals = []
  const old = Promise.withResolvers()
  let serial = 0
  const adapter = createAgyLlmAdapter({}, { ctx: f.ctx, enableLiveProbe: false, createHost() {
    const id = ++serial
    return { id, async *stream() { yield { type: 'text-delta', text: 'output' } },
      async dispose(options) { disposals.push([id, options.deleteOwned]); if (id === 1) await old.promise } }
  } })
  const open = async () => {
    const session = { id: 'main' }
    const agent = { session }
    f.services.sessions.set('main', session)
    f.services.agents.set('main', agent)
    await Array.fromAsync(adapter.stream(request))
    return agent
  }
  const first = await open()
  f.listeners.get('agent/disposed')({ agent: first })
  assert.equal(adapter.getSessionHost('main'), undefined)
  await open()
  f.listeners.get('session/disposed')(first.session)
  assert.equal(adapter.getSessionHost('main').id, 2)
  const auxiliary = adapter.stream({ ...request, purpose: 'title' })
  await auxiliary.next()
  let done = false
  const disposal = adapter.disposeAll().then(() => { done = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(done, false)
  old.resolve()
  await disposal
  await auxiliary.return()
  assert.deepEqual(disposals, [[1, false], [2, false], [3, true]])
  assert.equal(f.listeners.has('session/disposed'), false)
  await assert.rejects(Array.fromAsync(adapter.stream(request)), /disposed/)
})

test('An explicit request cannot delete unverified sessions and collection respects running jobs', async t => {
  const f = runtime(t)
  const id = f.seed()
  const resource = { nativeId: id, geminiDir: f.cwd, owned: true }
  f.store.set('main', { nativeId: id }, { resources: [resource] })
  await assert.rejects(f.api.releaseDeletedSession(), /session ID/)
  const release = () => f.api.releaseDeletedSession('main')
  const service = f.services.sessionPersistence
  delete f.services.sessionPersistence
  assert.equal(await release(), false)
  f.services.sessionPersistence = service
  service.stat = async () => ({ revision: 2 })
  assert.equal(await release(), false)
  service.stat = async () => { throw new Error('storage unavailable') }
  assert.equal(await release(), false)
  service.stat = async () => { f.services.sessions.set('main', {}) }
  assert.equal(await release(), false)
  assert.ok(f.store.get('main'))
  f.services.sessions.clear()
  service.stat = async () => undefined
  const dir = join(f.cwd, 'antigravity-cli', 'brain', id, '.system_generated', 'tasks')
  mkdirSync(dir, { recursive: true })
  const task = join(dir, 'one.json')
  writeFileSync(task, JSON.stringify({ status: 'running' }))
  assert.equal(await release(), false)
  await retireBindings(f, 'main')
  assert.ok(existsSync(f.file(id)))
  writeFileSync(task, JSON.stringify({ status: 'completed' }))
  await f.effects[0]()
  assert.equal(existsSync(f.file(id)), false)
  assert.throws(() => f.store.get('main'), /not open|closed/i)
})
