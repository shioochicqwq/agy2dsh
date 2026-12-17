import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture, hello } from './fixtures/sqlite-seed.mjs'
import { AgyStateStore } from '../src/acp/state-store.mjs'
import { AgyAcpAgent } from '../src/dsh-plugin/acp-agent.mjs'
import { normalizeConfig } from '../src/config.mjs'
import { forkConversation, importConversation, readConversationCheckpoint, verifyImport } from '../src/acp/conversation-store.mjs'
import { checkStepBudget, prepareHistory, supportsImport, verifyStep, wrapInput } from '../src/acp/native-history.mjs'
import { fields, one, proto, replace } from '../src/acp/protobuf.mjs'
import { projectionBoundary, replayPrompt, transcriptDigest } from '../src/acp/reconcile.mjs'
import { planStepParts, stepMarker } from '../src/acp/step-chunks.mjs'

const user = content => ({ role: 'user', content })
const assistant = content => ({ role: 'assistant', content })
const call = id => ({ type: 'tool-call', id, name: 'read', arguments: '{"path":"/old/ws-prefix"}' })
const tool = (id, content) => ({ role: 'tool', toolCallId: id, toolName: 'read', content })
const text = ' /old/ws  /old/ws-prefix\n汉\u0000 '.repeat(1800)
const surface = [user('a'.repeat(110000)), assistant(text), user('b'.repeat(120000)), assistant('ok')]

test('strict AGY handshake, new input boundary and explicit per-step byte limits', async () => {
  assert.ok(supportsImport(hello))
  assert.ok(!supportsImport({ ...hello, agentCapabilities: {} }))
  assert.ok(!supportsImport({ ...hello, agentInfo: { ...hello.agentInfo, version: '1.5.29' } }))
  const input = user('continue')
  assert.deepEqual(projectionBoundary([...surface, input]), { history: surface, input: [input] })
  assert.throws(() => projectionBoundary(surface), /new input/)
  assert.equal((await prepareHistory(surface)).steps.length, 4)
  await assert.rejects(replayPrompt([...surface, input]), /conversation replay is/)
  checkStepBudget('tool', '汉'.repeat(16000))
  assert.throws(() => checkStepBudget('tool', '汉'.repeat(16001)), {
    code: 'AGY_STEP_TOO_LARGE', details: { role: 'tool', bytes: 48003, limit: 48000 },
  })
  for (const asRole of [user, assistant]) assert.equal((await prepareHistory([asRole('a'.repeat(190001))])).steps.length, 2)
})

test('UTF-8 grouping counts markers, role wrappers and wide ordinals, preserving every byte', async t => {
  const { seed, context } = fixture(t)
  const body = '中\u0000😀\r\n '.repeat(46001)
  const dense = planStepParts('tool', body, { messageId: 't' })
  assert.ok(dense.length > 10)
  assert.ok(dense.every((p, i) => p.partIndex === i && p.partCount === dense.length && p.body.isWellFormed() &&
    Buffer.byteLength(p.text) <= 48000))
  assert.equal(dense.map(p => p.body).join(''), body)
  assert.equal(planStepParts('user', 'x'.repeat(190000))[0].text.length, 190000)
  assert.throws(() => planStepParts('user', '\ud800'), /Unicode/)
  assert.throws(() => planStepParts('tool', body, { maxBytes: 100 }), { code: 'AGY_STEP_TOO_LARGE' })
  const messages = ['user', 'system', 'developer', 'assistant'].map(role => ({ role, content: body }))
  const history = await prepareHistory(messages)
  assert.equal(history.digest, transcriptDigest(messages))
  assert.equal(history.projection.groups.length, 4)
  for (const group of history.projection.groups) {
    const { role, parts } = group
    assert.ok(parts.length >= 3)
    const reconstructed = parts.map(({ partIndex, stepIndex }) => {
      const step = history.steps[stepIndex]
      assert.ok(Buffer.byteLength(step.text) <= 190000)
      const raw = step.text.replace(/^<(system|developer)-update>\n|\n<\/(system|developer)-update>$/g, '')
      const prefix = stepMarker({ ...group, partIndex })
      assert.ok(raw.startsWith(prefix))
      assert.equal(step.role, role)
      return raw.slice(prefix.length)
    }).join('')
    assert.equal(reconstructed, body)
  }
  const receipt = importConversation(context, history, seed())
  assert.deepEqual(verifyImport(context, receipt, history.digest), receipt)
  const corrupt = structuredClone(receipt)
  corrupt.projection.groups[0].parts.reverse()
  assert.throws(() => verifyImport(context, corrupt, history.digest), /matches its receipt/)
  const swapped = structuredClone(history)
  ;[swapped.steps[0], swapped.steps[1]] = [swapped.steps[1], swapped.steps[0]]
  assert.throws(() => importConversation(context, swapped, seed()), /mapping mismatch/)
  history.steps[0].text += '!'
  assert.throws(() => importConversation(context, history, seed()), /body mismatch/)
})

test('prompt prefix binds its unsent tail and rejects alternate layouts of the same message', async t => {
  const { seed, context } = fixture(t)
  const body = '☕🍨'.repeat(70000)
  const promptParts = planStepParts('user', body, { maxBytes: 189900, messageId: 'prompt' })
  const h = await prepareHistory([], undefined, { promptParts })
  assert.equal(h.digest, transcriptDigest([user(body)]))
  assert.deepEqual(h.steps.map(s => s.text), promptParts.slice(0, -1).map(p => p.text))
  assert.equal(h.projection.groups[0].parts.at(-1).dispatch, true)
  const receipt = importConversation(context, h, seed())
  assert.deepEqual(verifyImport(context, receipt, h.digest, h.projectionDigest), receipt)
  const other = await prepareHistory([], undefined, { promptParts: planStepParts('user', body) })
  assert.equal(other.digest, h.digest)
  assert.throws(() => verifyImport(context, receipt, h.digest, other.projectionDigest), /mismatch/)
  await assert.rejects(prepareHistory([], undefined, { promptParts: promptParts.slice(1) }), /marker mismatch/)
  await assert.rejects(prepareHistory([], undefined, { promptParts: promptParts.toReversed() }), /marker mismatch/)
  for (const role of ['developer', 'system']) {
    const roleParts = planStepParts(role, body, { maxBytes: 190000 - Buffer.byteLength(wrapInput(role, '')) })
    const roleHistory = await prepareHistory([], undefined, { promptParts: roleParts, promptRole: role })
    assert.equal(roleHistory.digest, transcriptDigest([{ role, content: body }]))
    assert.deepEqual(roleHistory.steps.map(s => s.text), roleParts.slice(0, -1).map(p => wrapInput(role, p.text)))
    assert.equal(importConversation(context, roleHistory, seed()).projection.groups[0].role, role)
    await assert.rejects(prepareHistory([], undefined, { promptParts: roleParts }), /marker mismatch/)
  }
})

test('chunked assistant retains one intact call batch, then all native results before error and tool continuations', async t => {
  const { seed, context } = fixture(t)
  const long = '🎨漢\t'.repeat(33000)
  const first = { ...call('a'), arguments: JSON.stringify({ text: 'x'.repeat(38000) }) }
  const messages = [assistant([{ type: 'text', text: long }, first]), assistant([call('b')]),
    { ...tool('b', long), isError: true }, tool('a', long), assistant('final')]
  const h = await prepareHistory(messages)
  assert.equal(h.projection.groups.length, 3)
  assert.deepEqual(h.steps.flatMap(s => s.calls?.map(c => c.id) ?? []), ['a', 'b'])
  const pos = h.steps.findIndex(s => s.calls?.length)
  assert.equal(h.steps[pos].calls[0].json, first.arguments)
  assert.ok(Buffer.byteLength(h.steps[pos].text + h.steps[pos].calls.map(c => c.id + c.name + c.json).join('')) <= 190000)
  assert.deepEqual(h.steps.slice(pos + 1, pos + 3).map(s => [s.type, s.call.id, s.error]), [[132, 'b', true], [132, 'a', false]])
  for (const group of h.projection.groups.slice(1)) {
    const chunks = group.parts.map(({ stepIndex, partIndex }) => {
      const step = h.steps[stepIndex]
      const prefix = stepMarker({ ...group, partIndex })
      assert.ok(step.text.startsWith(prefix) && Buffer.byteLength(step.text) <= 48000)
      if (partIndex) assert.ok(step.type === 15 && step.calls.length === 0)
      return step.text.slice(prefix.length)
    })
    assert.equal(chunks.join(''), long)
  }
  assert.equal(importConversation(context, h, seed()).checkpoint.steps, h.steps.length)
  const nearlyFull = { ...first, arguments: JSON.stringify({ text: 'x'.repeat(189850) }) }
  const constrained = await prepareHistory([assistant([{ type: 'text', text: '😀'.repeat(60) }, nearlyFull]), tool('a', 'done')])
  assert.deepEqual(constrained.steps.map(s => s.type), [15, 15, 132])
  assert.equal(constrained.steps[1].calls[0].json, nearlyFull.arguments)
  assert.ok(Buffer.byteLength(constrained.steps[1].text + nearlyFull.id + nearlyFull.name + nearlyFull.arguments) <= 190000)
  const oversized = { ...first, arguments: JSON.stringify({ text: 'x'.repeat(190001) }) }
  await assert.rejects(prepareHistory([assistant([oversized]), tool('a', 'ok')]), err =>
    err.code === 'AGY_STEP_TOO_LARGE' && err.details.reason === 'tool-call-batch' && err.details.bytes > 190000 &&
    !err.message.includes('xxxx') && !err.message.includes('Compact'))
})

test('protobuf edits preserve embedded strings, fixed fields, unknown and repeated siblings', () => {
  const extension = Buffer.from([0x51, 1, 2, 3, 4, 5, 6, 7, 8, 0x5d, 4, 5, 6, 7])
  const siblings = Buffer.concat([extension, proto([12, '/old/ws'], [12, '/old/ws-prefix'])])
  const original = proto([3, Buffer.concat([proto([1, '/old/ws']), siblings])])
  const value = one(replace(original, [3, 1], '/new/longer/ws'), 3)
  assert.equal(one(value, 1).toString(), '/new/longer/ws')
  assert.deepEqual(Buffer.concat(fields(value).slice(1).map(f => f.raw)), siblings)
  assert.throws(() => replace(value, [12], ''), /field 12/)
  for (const data of [[0], [128], [10, 6, 1], [11], [9, 0]]) assert.throws(() => fields(Buffer.from(data)), /protobuf/)
})

test('parallel results, attachments and errors are paired before native publication', async () => {
  const image = { type: 'image', attachment: { attachmentId: 'png', mediaType: 'image/png' } }
  const messages = [user([image]), assistant([call('a')]), assistant([call('b')]), tool('b', [image]),
    { ...tool('a', 'failed'), isError: true }, assistant([{ type: 'reasoning', text: 'private' }, call('c')]), tool('c', 'done')]
  const history = await prepareHistory(messages, async () => ({ data: 'YQ==', mimeType: 'image/png' }))
  assert.deepEqual(history.steps.map(s => [s.type, s.phase]), [[14,0],[15,0],[132,0],[132,0],[15,1],[132,1]])
  assert.deepEqual(history.steps[1].calls.map(c => c.id), ['a', 'b'])
  assert.equal(history.steps[2].images[0].data, 'YQ==')
  assert.ok(history.steps[3].error)
  assert.ok(!JSON.stringify(history.steps).includes('private'))
  assert.equal(projectionBoundary(messages).history, messages)
  await assert.rejects(prepareHistory(messages), /resolve retained image/)
  const open = assistant([call('a')])
  for (const invalid of [[open], [open, open], [open, tool('b','x')], [open, { ...tool('a','x'), toolName: 'edit' }],
    [open, user('x')], [open, assistant('ignored')], [user([{ type: 'video' }])],
    [assistant([{ ...call('x'), arguments: '[]' }])], [user([{ type: 'image', data: '???' }])]]) {
    await assert.rejects(prepareHistory(invalid))
  }
})

test('empty native seed, zero-generation receipt, dual field checks and completed fork are distinct', async t => {
  const { context, seed, withDb, file, uri } = fixture(t)
  const source = seed()
  const history = await prepareHistory(surface)
  const receipt = importConversation(context, history, source)
  const id = receipt.conversationId
  assert.notEqual(source, id)
  assert.equal(receipt.digest, transcriptDigest(surface))
  assert.deepEqual(verifyImport(JSON.parse(JSON.stringify(context)), receipt, history.digest), receipt)
  assert.throws(() => readConversationCheckpoint(context.cwd, id, history.digest), /completed/)
  assert.throws(() => forkConversation(context.cwd, id, receipt.checkpoint, history.digest), /completed/)
  assert.throws(() => verifyImport(context, receipt, transcriptDigest(surface.slice(1))), /mismatch/)
  assert.throws(() => verifyImport({ ...context, binding: {} }, receipt, history.digest), /no longer matches/)
  assert.throws(() => verifyImport({ ...context, cwd: '/' }, receipt, history.digest), /no longer matches/)
  const sidecar = file(id) + '.checkpoints'
  const saved = readFileSync(sidecar)
  writeFileSync(sidecar, '{}\n')
  assert.throws(() => verifyImport(context, receipt, history.digest), /no longer matches/)
  writeFileSync(sidecar, saved)
  withDb(id, db => {
    const row = db.prepare('SELECT * FROM steps WHERE idx=1').get()
    const verify = payload => verifyStep({ ...row, step_payload: payload }, history.steps[1], 1, receipt.trajectoryId, id, uri)
    for (const tag of [1, 8]) assert.throws(() => verify(replace(row.step_payload,[20,tag],'cut')), /assistant text/)
    assert.throws(() => verify(replace(row.step_payload,[5],'')), /identity/)
    db.exec('INSERT INTO gen_metadata(idx) VALUES (0); INSERT INTO executor_metadata(idx) VALUES (0)')
  })
  assert.throws(() => verifyImport(context, receipt, history.digest), /ungenerated/)
  const cp = readConversationCheckpoint(context.cwd, id, history.digest)
  assert.throws(() => forkConversation(context.cwd, id, cp, history.digest, undefined,
    { cwd: context.cwd, agent: 'agy2dsh-bridge' }), /agent mismatch/)
  const fork = forkConversation(context.cwd, id, cp, history.digest)
  withDb(fork, db => {
    const meta = db.prepare('SELECT * FROM trajectory_meta').get()
    assert.notEqual(meta.trajectory_id, receipt.trajectoryId)
    const blob = db.prepare('SELECT data FROM trajectory_metadata_blob').get().data
    assert.equal(one(blob, 6).toString(), fork)
    assert.equal(one(blob, 88).toString(), 'opaque extension')
    for (const row of db.prepare('SELECT * FROM steps').all()) verifyStep(row, history.steps[row.idx], row.idx, meta.trajectory_id, fork, uri)
  })
  withDb(source, db => assert.equal(db.prepare('SELECT count(*) n FROM steps').get().n, 0))
})

test('schema drift, workspace/agent mismatch and non-empty seeds never publish a partial store', async t => {
  const { context, withDb, dir, seed } = fixture(t)
  const history = await prepareHistory(surface)
  for (const mutation of ['PRAGMA user_version=2', 'CREATE TABLE unknown(x)', 'INSERT INTO parent_references(idx) VALUES(0)',
    'INSERT INTO gen_metadata(idx) VALUES(0)', "UPDATE trajectory_meta SET cascade_id='wrong'", 'UPDATE trajectory_metadata_blob SET data=randomblob(1)']) {
    const id = seed()
    withDb(id, db => db.exec(mutation))
    const before = readdirSync(dir)
    assert.throws(() => importConversation(context, history, id))
    assert.deepEqual(readdirSync(dir), before)
  }
  const id = seed()
  assert.throws(() => importConversation({ ...context, agent: 'other' }, history, id), /agent mismatch/)
  assert.throws(() => importConversation({ ...context, cwd: '/' }, history, id), /workspace mismatch/)
  assert.throws(() => importConversation(context, history, '../foreign'), /conversation id/)
})

test('Native compaction rollback, pre-prompt restart and stale receipt rebuild use only one new prompt', async t => {
  const { cwd, seed, withDb } = fixture(t)
  const state = join(cwd, 'state.json')
  const session = { id: 'test', header: { cwd }, snapshotEvents: () => [], deriveMessages: () => surface, append() {} }
  const prompts = [], loads = []
  const configOptions = [{ id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: 'gemini-4-neon',
    options: [{ name: 'Gemini', value: 'gemini-4-neon' }] }]
  let fault
  const open = () => new AgyAcpAgent({ ctx: {}, session, stateStore: new AgyStateStore(state), presetId: 'agy-native',
    config: normalizeConfig({ acp: { executable: '/unused', geminiDir: cwd } }),
    connect: opts => ({ close() {}, shutdown() {}, async request(method, params) {
      if (method === 'initialize') return hello
      if (method === 'session/new') return { sessionId: seed(), configOptions }
      if (method === 'session/load') {
        loads.push(params.sessionId)
        if (fault === 'disconnect') throw new Error('load failed')
        if (fault === 'abort') controller.abort()
        return { sessionId: params.sessionId, configOptions: fault === 'config' ? [] : configOptions }
      }
      if (method === 'session/prompt') {
        prompts.push(params)
        withDb(params.sessionId, db => db.exec('INSERT INTO gen_metadata(idx) VALUES (0); INSERT INTO executor_metadata(idx) VALUES (0)'))
        opts.onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } })
        return { stopReason: 'end_turn' }
      }
      return {}
    } }),
  })
  let agent = open()
  t.after(() => agent.dispose())
  const conn = await agent._ensureConnected()
  const old = agent.nativeId
  agent.nativeContextDirty = true
  let controller
  for (fault of ['disconnect', 'config', 'abort']) {
    controller = new AbortController()
    await assert.rejects(agent._rebindCompactedSession(conn, controller.signal), /Compacted history/)
    assert.equal(agent.nativeId, old)
    assert.equal(new AgyStateStore(state).get(session.id).nativeId, old)
  }
  fault = undefined
  await agent._rebindCompactedSession(conn, new AbortController().signal)
  const imported = agent.nativeId
  assert.notEqual(imported, old)
  await agent.dispose()
  agent = open()
  await agent._ensureConnected()
  assert.equal(loads.at(-1), imported)
  assert.equal(prompts.length, 0)
  await agent.dispose()
  withDb(imported, db => db.exec('UPDATE steps SET status=7 WHERE idx=0'))
  agent = open()
  agent.send('next')
  await agent.whenIdle()
  assert.notEqual(loads.at(-1), imported)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].prompt.map(p => p.text).join(''), 'next')
  agent.nativeContextDirty = true
  await agent._rebindCompactedSession(agent.conn, new AbortController().signal)
  const warm = agent.nativeId
  session.deriveMessages = () => surface.slice(0, 2)
  agent.send('edited')
  await agent.whenIdle()
  assert.notEqual(agent.nativeId, warm)
  withDb(agent.nativeId, db => assert.equal(db.prepare('SELECT count(*) n FROM steps').get().n, 2))
  assert.equal(prompts.length, 2)
  assert.equal(prompts[1].prompt.map(p => p.text).join(''), 'edited')
  const completed = agent.nativeId
  assert.equal(agent.nativeImport, null)
  assert.equal(agent.nativeCheckpoint.digest, transcriptDigest(surface.slice(0, 2)))
  session.deriveMessages = () => surface
  agent.send('added while idle')
  await agent.whenIdle()
  assert.notEqual(agent.nativeId, completed)
  withDb(agent.nativeId, db => assert.equal(db.prepare('SELECT count(*) n FROM steps').get().n, 4))
  assert.equal(prompts.length, 3)
  assert.equal(prompts[2].prompt.map(p => p.text).join(''), 'added while idle')
})
