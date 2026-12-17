import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { fixture, hello } from './fixtures/sqlite-seed.mjs'
import { AgyStateStore } from '../src/acp/state-store.mjs'
import { AgyBridgeHost, BRIDGE_AGENT_NAME } from '../src/acp/agy-bridge-host.mjs'
import { AgyAcpAgent } from '../src/dsh-plugin/acp-agent.mjs'
import { normalizeConfig } from '../src/config.mjs'
import { one } from '../src/acp/protobuf.mjs'
import { projectPrompt, promptText } from '../src/acp/prompt-projection.mjs'
import { transcriptDigest } from '../src/acp/reconcile.mjs'
import { markGeneration } from '../src/acp/dsh-generation.mjs'

const selection = { model: 'gemini-4-neon', provider: 'antigravity-acp' }
const configOptions = [{ id: 'model', type: 'select', category: 'model', currentValue: selection.model,
  options: [{ name: 'Gemini', value: selection.model }] }]
const user = content => ({ role: 'user', content })
const text = 'START ' + 'abcd\n汉🚦'.repeat(36_000) + ' END'
const update = sessionId => ({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } })
const hash = value => createHash('sha256').update(value).digest('hex')

function verifyParts({ withDb }, { sessionId, prompt }, original) {
  const prefix = withDb(sessionId, db => db.prepare('SELECT step_payload FROM steps WHERE step_type=14 ORDER BY idx').all()
    .map(row => one(one(row.step_payload, 19), 2).toString()).filter(s => s.startsWith('[agy2dsh:')))
  const parts = [...prefix, promptText(prompt)]
  assert.ok(parts.length >= 2)
  let group
  const body = parts.map((s, index) => {
    assert.ok(Buffer.byteLength(s) <= 190_000)
    const match = /^\[agy2dsh:v1 role=user group=(\w+) partIndex=(\d+) partCount=(\d+)\]\n/.exec(s)
    assert.ok(match)
    group ??= match[1]
    assert.deepEqual(match.slice(1), [group, String(index), String(parts.length)])
    return s.slice(match[0].length)
  }).join('')
  assert.equal(hash(body), hash(original))
  return parts.length
}

function native(t, prior = []) {
  const db = fixture(t)
  const { cwd, seed } = db
  const events = [], prompts = [], loads = [], compact = []
  const store = new AgyStateStore(join(cwd, 'state.json'))
  const session = { id: 'native', header: { cwd }, snapshotEvents: () => events,
    append: (type, data) => events.push({ type, data }),
    deriveMessages: () => [...prior, ...events.flatMap(({ type, data }) => type === 'user/message' ? [data]
      : ['assistant/message','tool/result','developer/message'].includes(type) ? [data.message] : [])] }
  const control = {}
  const agent = new AgyAcpAgent({ ctx: { get: key => key === 'sessions' ? { flush: async () => {} } : key === 'compaction' ? {
    config: { auto: control.auto },
    compactIfNeeded: async (_, trigger) => { compact.push(trigger) },
  } : undefined }, session, stateStore: store, presetId: 'agy-native', options: selection,
  config: normalizeConfig({ acp: { executable: '/unused', geminiDir: cwd } }),
  connect: opts => ({ close() {}, shutdown() {}, notify() {}, async request(method, params) {
    if (method === 'initialize') return control.unsupported ? { ...hello, agentInfo: { ...hello.agentInfo, version: '1.5.27' } } : hello
    if (method === 'session/new') return { sessionId: seed(opts.agent), configOptions }
    if (method === 'session/load') {
      loads.push(params.sessionId)
      if (control.failure === 'load') throw new Error('candidate load failed')
      if (control.failure === 'cancel') agent.cancel()
      return { sessionId: params.sessionId, configOptions: control.failure === 'config' ? [] : configOptions }
    }
    if (method === 'session/prompt') {
      prompts.push(params)
      if (control.tool && prompts.length === 1) return control.tool(opts, params)
      await control.onPrompt?.()
      opts.onUpdate(update(params.sessionId))
      return { stopReason: 'end_turn' }
    }
    return {}
  } }),
  })
  t.after(async () => { await agent.dispose(); store.close() })
  const run = async value => {
    agent.send(value)
    await agent.whenIdle()
    return events.findLast(e => e.type === 'turn/end').data.reason
  }
  return { db, agent, control, events, prompts, loads, compact, session, store, run }
}

for (const mode of ['exact', 'split', 'unconfirmed', 'load', 'cancel', 'mismatch']) {
  test(`Native current tool boundary without auto compaction: ${mode}`, { timeout: 4_000 }, async t => {
    const { agent, control, compact, prompts, events, loads, run, store, session } = native(t)
    const full = '汉'.repeat(16_000) + (mode === 'exact' ? '' : 'x')
    const old = Promise.withResolvers()
    const ready = Promise.withResolvers()
    const tool = { id: 'native-id', name: 'mcp_test_large' }
    let executions = 0, stops = 0, group
    control.auto = false
    control.failure = mode
    control.tool = (opts, { sessionId }) => {
      executions++
      const send = update => opts.onUpdate({ sessionId, update: { toolCallId: tool.id, name: tool.name, ...update } })
      send({ sessionUpdate: 'tool_call', status: 'in_progress', rawInput: {} })
      send({ sessionUpdate: 'tool_call_update', status: 'failed', rawOutput: full })
      ready.resolve({ tools: [mode === 'mismatch' ? { ...tool, id: 'unrelated' } : tool] })
      return old.promise
    }
    agent.stepBarrier = () => ({
      reached: ready.promise,
      terminate() { stops++; old.resolve({ stopReason: 'end_turn' }) },
      retire: () => mode !== 'unconfirmed',
      release() { old.resolve({ stopReason: 'end_turn' }) },
    })
    control.onPrompt = () => { group = store.get(session.id).nativeImport?.projection.groups.find(g => g.callId === tool.id) }
    const reason = await run('execute once')
    const failed = ['load', 'unconfirmed', 'cancel'].includes(mode)
    assert.equal(reason.kind, failed ? mode === 'cancel' ? 'aborted' : 'error' : 'completed')
    assert.equal(stops, Number(mode !== 'exact' && mode !== 'mismatch'))
    assert.equal(prompts.length, mode === 'split' ? 2 : 1)
    if (failed) {
      assert.equal(agent.nativeContextDirty, true)
      assert.equal(loads.length, mode === 'unconfirmed' ? 0 : 1)
      control.failure = undefined
      agent.stepBarrier = undefined
      assert.equal((await run('continue')).kind, 'completed')
    }
    if (mode === 'split' || failed) {
      assert.equal(group.partCount, 2)
      assert.equal(group.sha256, hash(full))
      assert.equal(group.isError, true)
    }
    assert.equal(executions, 1)
    assert.equal(events.filter(e => e.type === 'tool/call').length, 1)
    assert.equal(events.filter(e => e.type === 'tool/result').length, 1)
    assert.deepEqual(compact, [])
  })
}

test('an ACP usage update without a size cannot inherit another model’s context window', async t => {
  const { agent, events, run } = native(t)
  await run('ok')
  const usage = data => agent._onAcpUpdate({ sessionId: agent.nativeId, update: { sessionUpdate: 'usage_update', ...data } })
  const contexts = () => events.filter(e => e.type === 'request/context').map(e => e.data)
  usage({ size: 128000 })
  usage({ used: 20 })
  agent.binding = { ...agent.binding, model: 'another' }
  usage({ used: 10 })
  assert.deepEqual(contexts(), [{ ...selection, contextWindow: 128000 }])
  usage({ used: 11, size: 32000 })
  assert.deepEqual(contexts().at(-1), { ...selection, model: 'another', contextWindow: 32000 })
})

test('a single long Native turn imports all prefix steps, dispatches once, and keeps one DSH user event', async t => {
  const { db, events, loads, prompts, run, session, store, control } = native(t)
  let receipt
  control.onPrompt = () => { receipt = store.get(session.id).nativeImport }
  assert.deepEqual(await run(text), { kind: 'completed' })
  assert.equal(loads.length, 1)
  assert.equal(prompts.length, 1)
  const count = verifyParts(db, prompts[0], text)
  assert.ok(count > 2)
  const users = events.filter(e => e.type === 'user/message')
  assert.equal(users.length, 1)
  assert.deepEqual(events.find(e => e.type === 'assistant/message').data.message.source, { kind: 'model', ...selection })
  assert.equal(hash(users[0].data.content[0].text), hash(text))
  assert.equal(receipt.digest, transcriptDigest([user(text)]))
  assert.equal(receipt.projection.groups[0].parts.length, count)
  assert.equal(receipt.projection.groups[0].parts.at(-1).dispatch, true)
  assert.equal(store.get(session.id).nativeImport, null)
})

for (const failure of ['load', 'cancel', 'config', 'unsupported']) {
  test(`rejected long input never poisons the next short Native turn (${failure})`, async t => {
    const { agent, control, run, session, prompts, compact } = native(t)
    control.failure = failure
    control.unsupported = failure === 'unsupported'
    const reason = await run('x'.repeat(300000))
    assert.equal(reason.kind, failure === 'cancel' ? 'aborted' : 'error')
    if (control.unsupported) {
      assert.equal(reason.error.code, 'AGY_STEP_TOO_LARGE')
      assert.deepEqual(reason.error.details, { role: 'user', bytes: 300000, limit: 190000 })
    }
    assert.equal(prompts.length, 0)
    assert.equal(session.deriveMessages().length, 0)
    assert.equal(compact.length, 0)
    assert.equal(agent.nativeContextDirty, false)
    control.failure = null
    assert.deepEqual(await run('ok'), { kind: 'completed' })
    assert.equal(prompts.length, 1)
    assert.equal(promptText(prompts[0].prompt), 'ok')
  })
}

test('an import receipt binds the entire pending message including images and whitespace blocks', async t => {
  const { control, run, session, store, prompts } = native(t)
  const message = user([{ type: 'text', text }, { type: 'text', text: ' \r\n' }, { type: 'image', mediaType: 'image/png', data: 'eA==' }])
  let receipt
  control.onPrompt = () => { receipt = store.get(session.id).nativeImport }
  assert.deepEqual(await run(message), { kind: 'completed' })
  assert.equal(receipt.digest, transcriptDigest([message]))
  assert.equal(prompts[0].prompt.filter(b => b.type === 'image').length, 1)
  assert.ok(promptText(prompts[0].prompt).endsWith(' \r\n'))
})

test('a malformed image in a long prompt cannot poison a subsequent import', async t => {
  const { prompts, run, session } = native(t)
  const reason = await run(user([{ type: 'text', text }, { type: 'image', mediaType: 'image/png', data: 'bad==' }]))
  assert.equal(reason.kind, 'error')
  assert.equal(session.deriveMessages().length, 0)
  assert.equal(prompts.length, 0)
  assert.deepEqual(await run(user('ok')), { kind: 'completed' })
  assert.equal(promptText(prompts[0].prompt), 'ok')
})

test('a live oversized steer waits for the safe boundary and is delivered exactly once', async t => {
  const { db, agent, control, prompts, events, run } = native(t)
  control.onPrompt = () => { control.onPrompt = null; agent.steer(text) }
  assert.deepEqual(await run('first'), { kind: 'completed' })
  assert.equal(prompts.length, 2)
  assert.notEqual(prompts[0].sessionId, prompts[1].sessionId)
  verifyParts(db, prompts[1], text)
  assert.deepEqual(events.filter(e => e.type === 'user/message').map(e => hash(e.data.content[0].text)), [hash('first'), hash(text)])
})

test('a private DSH generation marker and attachment travel only with the final physical part', () => {
  const turn = { external: { marker: 'agy2dsh-turn-' + 'x'.repeat(36) } }
  const image = { type: 'image', data: 'eA==', mimeType: 'image/png' }
  const value = 'x'.repeat(189_990)
  const { promptParts, prompt } = projectPrompt([{ type: 'text', text: value }, image], 'id', Buffer.byteLength(promptText(markGeneration([], turn))))
  assert.equal(promptParts.length, 2)
  assert.equal(promptParts.map(p => p.body).join(''), value)
  assert.equal(prompt[1], image)
  assert.ok(Buffer.byteLength(promptText(markGeneration(prompt, turn))) <= 190_000)
  assert.ok(!promptParts[0].text.includes(turn.external.marker))
})

function bridge(t, { parked = false, unsupported = false } = {}) {
  const db = fixture(t)
  const prompts = [], loads = []
  const calls = [], cancels = [], pending = Promise.withResolvers()
  const tools = parked ? [{ name: 'acme_calc', description: 'Calculate', parameters: { type: 'object', properties: {} } }] : []
  const host = new AgyBridgeHost({ geminiDir: db.cwd, startTransport: async opts => {
    const exit = Promise.withResolvers()
    return { exited: exit.promise, close: () => exit.resolve(0), connection: {
      initialize: async () => unsupported ? { ...hello, agentCapabilities: {} } : hello,
      newSession: async () => ({ sessionId: db.seed(BRIDGE_AGENT_NAME), configOptions }),
      loadSession: async ({ sessionId }) => { loads.push(sessionId); return { sessionId, configOptions } },
      closeSession: async () => ({}), setSessionConfigOption: async () => ({ configOptions }),
      cancel: async ({ sessionId }) => { cancels.push(sessionId); pending.resolve({ stopReason: 'cancelled' }) },
      prompt: async params => {
        prompts.push(params)
        if (parked && prompts.length === 1) {
          queueMicrotask(() => {
            opts.onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', title: 'mcp_ide-tools_acme_calc' } })
            calls.push(opts.onCall('acme_calc', {}, params.sessionId))
          })
          return pending.promise
        }
        opts.onUpdate(update(params.sessionId))
        return { stopReason: 'end_turn' }
      },
    } }
  }, readCheckpoint: () => ({ steps: 1, generations: 1, executions: 1 }) })
  t.after(() => host.dispose())
  const stream = messages => Array.fromAsync(host.stream({ ...selection, messages, tools }, { cwd: db.cwd }))
  const run = async messages => (await stream(messages)).at(-1)
  return { db, prompts, loads, run, calls, cancels, stream }
}

test('an unsupported worker reports a single overlong step separately from full replay', async t => {
  const { prompts, run } = bridge(t, { unsupported: true })
  const result = await run([user(text)])
  assert.equal(result.reason.failure.code, 'AGY_STEP_TOO_LARGE')
  assert.equal(result.reason.failure.details.bytes, Buffer.byteLength(text))
  assert.equal(prompts.length, 0)
  assert.equal((await run([user('ok')])).reason.kind, 'stop')
})

test('a parked multimodal result exceeding 48 KB imports one pair and resumes without a second tool call', { timeout: 8000 }, async t => {
  const { db, stream, run, calls, prompts, loads } = bridge(t, { parked: true })
  const request = user('use the calculator')
  const first = await stream([request])
  const call = first.find(c => c.type === 'block-end' && c.block.type === 'tool-call')?.block
  assert.equal(first.at(-1).reason.kind, 'tool-calls')
  const reply = { role: 'assistant', content: [call], source: { kind: 'model', ...selection, replayState: first.at(-1).replayState } }
  // Multimodal (image + >48 KB text) forces SQLite history import; text-only >10 KiB spills hot.
  const outcome = await run([request, reply, {
    role: 'tool',
    toolCallId: call.id,
    content: [{ type: 'text', text }, { type: 'image', data: 'iVBORw0KGgo=', mediaType: 'image/png' }],
    isError: false,
  }])
  assert.deepEqual(outcome.reason, { kind: 'stop' })
  assert.equal(calls.length, 1)
  assert.equal(prompts.length, 2)
  assert.notEqual(prompts[0].sessionId, prompts[1].sessionId)
  assert.deepEqual(loads, [prompts[1].sessionId])
  assert.match(promptText(prompts[1].prompt), /recorded tool results/)
  const rows = db.withDb(loads[0], conn => conn.prepare('SELECT step_type FROM steps ORDER BY idx').all())
  assert.equal(rows.filter(row => row.step_type === 132).length, 1)
  assert.ok(rows.filter(row => row.step_type === 15).length > 2)
})

for (const role of ['developer', 'system']) {
  test(`a trailing ${role} input preserves wrapping and counts its bytes in each part`, async t => {
    const { db, run, prompts } = bridge(t)
    const payload = `  ${text}\r\n`
    const response = await run([user('before'), { role, content: payload }])
    assert.equal(response.reason.kind, 'stop')
    assert.equal(prompts.length, 1)
    const parts = db.withDb(prompts[0].sessionId, conn => conn.prepare('SELECT step_payload FROM steps WHERE step_type=14 ORDER BY idx').all()
      .map(row => one(one(row.step_payload, 19), 2).toString()).filter(s => s.startsWith(`<${role}-update>`)))
    parts.push(promptText(prompts[0].prompt))
    assert.ok(parts.length > 2)
    const body = parts.map((part, index) => {
      assert.ok(part.startsWith(`<${role}-update>\n[agy2dsh:v1 role=${role} `))
      assert.ok(Buffer.byteLength(part) <= 190000)
      assert.ok(part.includes(`partIndex=${index} partCount=${parts.length}]\n`))
      return part.slice(part.indexOf(']\n') + 2, -`\n</${role}-update>`.length)
    }).join('')
    assert.equal(hash(body), hash(payload))
  })
}

test('Bridge fresh and resume project each oversized logical request once without serializing the transcript', async t => {
  const { db, prompts, loads, run } = bridge(t)
  const first = user('x'.repeat(300000))
  const result = await run([first])
  assert.deepEqual(result.reason, { kind: 'stop' })
  assert.equal(prompts.length, 1)
  verifyParts(db, prompts[0], first.content)
  const reply = { role: 'assistant', content: 'ok', source: { replayState: result.replayState } }
  assert.deepEqual((await run([first, reply, user(text)])).reason, { kind: 'stop' })
  assert.equal(loads.length, 2)
  assert.equal(prompts.length, 2)
  const rows = db.withDb(prompts[1].sessionId, conn => conn.prepare('SELECT count(*) AS n FROM steps').get().n)
  assert.ok(rows >= 5)
  assert.ok(promptText(prompts[1].prompt).endsWith(' END'))
  assert.ok(!promptText(prompts[1].prompt).includes('conversation-checkpoint'))
})

test('unrepresentable tool arguments keep their structured step error and cannot reach the model', async t => {
  const { prompts, loads, run } = bridge(t)
  const value = JSON.stringify({ body: text })
  const call = { type: 'tool-call', id: 'c', name: 'read', arguments: value }
  const response = await run([user('history'), { role: 'assistant', content: [call] },
    { role: 'tool', toolCallId: 'c', content: 'already completed' }, user('continue')])
  assert.equal(response.reason.failure.code, 'AGY_STEP_TOO_LARGE')
  assert.equal(response.reason.failure.details.role, 'assistant')
  assert.ok(response.reason.failure.details.bytes >= Buffer.byteLength(value))
  assert.equal(prompts.length, 0)
  assert.equal(loads.length, 0)
})
