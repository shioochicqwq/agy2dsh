import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { AgyStateStore } from '../src/acp/state-store.mjs'
import { AgyAcpAgent } from '../src/dsh-plugin/acp-agent.mjs'
import { normalizeConfig } from '../src/config.mjs'
import { conversationStorePath, forkConversation, importConversation, readConversationCheckpoint, verifyImport } from '../src/acp/conversation-store.mjs'
import { checkStepBudget, prepareHistory, supportsImport, verifyStep } from '../src/acp/native-history.mjs'
import { fields, one, proto, replace } from '../src/acp/protobuf.mjs'
import { projectionBoundary, replayPrompt, transcriptDigest } from '../src/acp/reconcile.mjs'

// Exact empty DDL from session/new, AGY 1.5.28. No stored conversations.
const ddl = [
  ...['battle_mode_infos', 'executor_metadata', 'parent_references'].map(name =>
    'CREATE TABLE `' + name + '` (`idx` integer,`data` blob,PRIMARY KEY (`idx`))'),
  'CREATE TABLE `gen_metadata` (`idx` integer,`data` blob,`size` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`))',
  'CREATE TABLE `steps` (`idx` integer,`step_type` integer NOT NULL DEFAULT 0,`status` integer NOT NULL DEFAULT 0,`has_subtrajectory` numeric NOT NULL DEFAULT false,`metadata` blob,`error_details` blob,`permissions` blob,`task_details` blob,`render_info` blob,`step_payload` blob,`step_format` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`))',
  'CREATE INDEX `idx_steps_status` ON `steps`(`status`)',
  'CREATE INDEX `idx_steps_step_type` ON `steps`(`step_type`)',
  'CREATE TABLE `trajectory_meta` (`trajectory_id` text,`cascade_id` text,`trajectory_type` integer,`source` integer,PRIMARY KEY (`trajectory_id`))',
  'CREATE TABLE `trajectory_metadata_blob` (`id` text DEFAULT "main",`data` blob,PRIMARY KEY (`id`))',
  'PRAGMA user_version=1',
].join(';')
const hello = { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.28' },
  agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } }
const user = content => ({ role: 'user', content })
const assistant = content => ({ role: 'assistant', content })
const call = id => ({ type: 'tool-call', id, name: 'read', arguments: '{"path":"/old/ws-prefix"}' })
const tool = (id, content) => ({ role: 'tool', toolCallId: id, toolName: 'read', content })
const text = ' /old/ws  /old/ws-prefix\n汉\u0000 '.repeat(1800)
const surface = [user('a'.repeat(110000)), assistant(text), user('b'.repeat(120000)), assistant('ok')]

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-sqlite-test-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const context = { geminiDir: cwd, cwd, binding: { model: 'm', effort: undefined } }
  const file = id => conversationStorePath(cwd, id)
  const uri = pathToFileURL(cwd).href
  const dir = join(cwd, 'antigravity-cli', 'conversations')
  mkdirSync(dir, { recursive: true })
  function withDb(id, fn) {
    const db = new DatabaseSync(file(id))
    try { return fn(db) } finally { db.close() }
  }
  function seed() {
    const id = randomUUID()
    withDb(id, db => {
      db.exec(ddl)
      db.prepare('INSERT INTO trajectory_meta VALUES(?,?,4,17)').run(randomUUID(), id)
      db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES(?)').run(proto(
        [1, proto([1, uri])], [3, randomUUID()], [4, proto([7, 'settings'])], [6, id], [7, uri], [88, 'opaque extension']))
    })
    return id
  }
  return { cwd, context, uri, dir, file, withDb, seed }
}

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
  assert.throws(() => checkStepBudget('tool', '汉'.repeat(16001)), /48003 bytes/)
  for (const asRole of [user, assistant]) await assert.rejects(prepareHistory([asRole('a'.repeat(190001))]), /190001 bytes/)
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
    [open, user('x')], [open, assistant('ignored')], [open, tool('a','x'.repeat(48001))], [user([{ type: 'video' }])],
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
