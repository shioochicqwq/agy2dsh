import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import vm from 'node:vm'
import { importHostModule } from '../src/node-runtime.mjs'
import { AgyStateStore } from '../src/acp/state-store.mjs'
import { collectConversations } from '../src/acp/conversation-lifetime.mjs'
import { conversationStorePath } from '../src/acp/conversation-store.mjs'
import { prepareHistory, writeHistory } from '../src/acp/native-history.mjs'
import { hasNativeGaps } from '../src/acp/native-sources.mjs'
import {
  importNativeSession,
  projectNativeStepsToEvents,
  resolveSessionCreateRequest,
  scanNativeSessions,
} from '../src/acp/native-import.mjs'
import { proto } from '../src/acp/protobuf.mjs'
import { createHostActionHandler, hostActionPolicy } from '../src/webui/host-actions.mjs'
import { normalizeConfig } from '../src/config.mjs'
import { fixture } from './fixtures/sqlite-seed.mjs'

const sha256File = (filePath) => createHash('sha256').update(readFileSync(filePath)).digest('hex')

async function loadDshModule(specifier) {
  try {
    return await importHostModule(specifier)
  } catch {
    const dshApp = [
      process.env.AGY2DSH_DSH_DIR,
      process.env.DSH_INSTALL_DIR,
      join(homedir(), '.local/lib/dsh-runtimes/0.3.0-rc.2/app'),
      join(homedir(), '.cache/agy2dsh-dsh-0.3.0-rc.2'),
    ].find((dir) => dir && existsSync(join(dir, 'package.json')))
    if (!dshApp) throw new Error(`DSH 0.3.0-rc.2 runtime not found for ${specifier}`)
    const req = createRequire(join(dshApp, 'package.json'))
    return await import(pathToFileURL(req.resolve(specifier)).href)
  }
}

test('native import reserves a single empty system head for assistant-first history, but not for empty history', () => {
  assert.deepEqual(projectNativeStepsToEvents({
    steps: [{ idx: 0, type: 14, text: '  ' }, { idx: 1, type: 101, text: 'Not imported' }],
  }), { events: [], turns: 0 })

  const { events, turns } = projectNativeStepsToEvents({
    steps: [{ idx: 0, type: 15, text: 'Imported reply' }, { idx: 1, type: 14, text: 'Next question' }],
  })
  const surface = events.filter(([, , options]) => options?.surfaceOp)
  assert.equal(turns, 2)
  assert.deepEqual(events.slice(0, 2), [['turn/start', { turn: 1 }], ['step/start', { turn: 1, step: 1 }]])
  assert.deepEqual(surface.map(([type]) => type), ['system/message', 'assistant/message', 'user/message'])
  assert.deepEqual(surface[0][1].message.content, [])
  assert.equal(surface[1][1].message.content[0].text, 'Imported reply')
  assert.equal(surface[2][1].content[0].text, 'Next question')
  assert.ok(events.filter(([type]) => type === 'turn/end').every(([, data]) => data.reason.kind === 'completed'))
})

test('native session creation matches 0.4 workspace environments and retains 0.3 path fallback', async (t) => {
  const f = fixture(t)
  const cwd = f.cwd
  const current = {
    async findByMainDirectory(directory) {
      assert.equal(directory, cwd)
      return [{ id: 'workspace-04', defaultEnvironmentId: 'env-04' }]
    },
    list() { throw new Error('0.4 native-import must not inspect legacy workspace paths') },
  }
  const ctx = registry => ({ get: name => name === 'workspaceRegistry' ? registry : undefined })
  assert.deepEqual(
    await resolveSessionCreateRequest(ctx(current), { cwd, presetId: 'standard' }),
    { workspaceId: 'workspace-04', agentPreset: 'standard' },
  )
  assert.deepEqual(
    await resolveSessionCreateRequest(ctx({ list: () => [{ id: 'workspace-03', path: cwd }] }), { cwd }),
    { workspaceId: 'workspace-03' },
  )
  assert.deepEqual(
    await resolveSessionCreateRequest(ctx({ findByMainDirectory: async () => [] }), { cwd }),
    { cwd },
  )
  assert.deepEqual(
    await resolveSessionCreateRequest(ctx({ findByMainDirectory: async () => { throw new Error('unavailable') } }), { cwd }),
    { cwd },
  )
})

async function populateNativeConversation(f, {
  agent = '',
  messages = [
    { role: 'user', content: 'Inspect the repository layout and summarize key modules.' },
    { role: 'assistant', content: [{ type: 'text', text: 'Let me inspect package.json.' }, { type: 'tool-call', id: 'call_1', name: 'view_file', arguments: '{"path":"package.json"}' }] },
    { id: 'res_1', role: 'tool', toolName: 'view_file', toolCallId: 'call_1', content: [{ type: 'text', text: '{"name":"demo-repo","version":"1.0.0"}' }] },
    { role: 'assistant', content: 'The repository is demo-repo v1.0.0.' },
  ],
  usage = { input: 1200, output: 300, cacheRead: 500 },
  maxContextTokens = 256000,
  estimatedTokensUsed = 1800,
  checkpoint = null,
} = {}) {
  const nativeId = f.seed(agent)
  const history = await prepareHistory(messages)
  const trajectoryId = randomUUID()
  const ctx = { ...f.context, nativeId }
  f.withDb(nativeId, (db) => {
    writeHistory(db, history, { cwd: f.cwd, agent }, nativeId, trajectoryId)
    let startStepIndex = 0
    let ordinal = -1
    if (checkpoint) {
      const cpIdx = db.prepare('SELECT coalesce(max(idx)+1, 0) AS n FROM steps').get().n
      const cpMeta = proto([20, proto([1, trajectoryId], [2, cpIdx], [4, nativeId])])
      const cpBody = [30, proto(
        [4, checkpoint.intent ?? 'Continue task'],
        [5, checkpoint.summary],
        [10, checkpoint.title ?? 'Checkpoint Title'],
        [11, 0],
        [12, cpIdx],
      )]
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, 23, 3, ?, ?)')
        .run(cpIdx, cpMeta, proto([1, 23], [4, 3], [5, cpMeta], cpBody))
      if (checkpoint.followUpUser) {
        const nextIdx = cpIdx + 1
        const nextMeta = proto([20, proto([1, trajectoryId], [2, nextIdx], [4, nativeId])])
        db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, 14, 3, ?, ?)')
          .run(nextIdx, nextMeta, proto([1, 14], [4, 3], [5, nextMeta], [19, proto([2, checkpoint.followUpUser], [3, proto([1, checkpoint.followUpUser])])]))
      }
      startStepIndex = cpIdx
      ordinal = 0
    }
    const usageBlob = proto([2, usage.input], [3, usage.output], [5, usage.cacheRead])
    const windowBlob = proto([1, estimatedTokensUsed], [4, maxContextTokens])
    const minusOne = Buffer.from('10ffffffffffffffffff01', 'hex')
    const chat = Buffer.concat([
      proto([1, startStepIndex], [10, windowBlob]),
      ordinal === -1 ? minusOne : proto([2, ordinal]),
    ])
    const header = proto([1, 'system'], [3, 1465], [9, chat], [17, proto([2, usageBlob])])
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?)').run(proto([1, header], [3, proto([6, 65536])]))
    db.prepare('INSERT INTO executor_metadata (idx, data) VALUES (0, ?)').run(Buffer.from([1]))
  })
  return { nativeId, trajectoryId, filePath: f.file(nativeId) }
}

async function createRealDshSession({ cwd, presetId }) {
  const { Session, validateSessionLog } = await loadDshModule('@deepseek-ai/dsh-session-store')
  const { ArraySessionData } = await loadDshModule('@deepseek-ai/dsh-session-data')
  const { buildSessionHeader, checkSessionLog } = await loadDshModule('@deepseek-ai/dsh-session')
  const id = `ses_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const header = buildSessionHeader(id, { cwd, agentPreset: presetId })
  const log = checkSessionLog(id, header, [], 0, 'snapshot')
  const data = new ArraySessionData(log, {
    getState: () => undefined,
    listStates: () => [],
  })
  const session = Session.fromData(data, { mode: 'create' })
  const validateLog = (events) => validateSessionLog(header, events, 0)
  return { session, sessionId: id, validateSessionLog: validateLog }
}

// A normal continuation admits preset instructions after the imported
// history; native persisted-log restore is stricter than live Session.append.
async function appendContinuationAndRestore(session, turn) {
  const { restoreReleasedV4Artifact } = await loadDshModule('@deepseek-ai/dsh-session-format-v3-to-v4')
  const { KNOWN_SESSION_EVENT_TYPES } = await loadDshModule('@deepseek-ai/dsh-session')
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  session.append('system/message', {
    turn, step: 1,
    message: {
      id: `msg_${randomUUID()}`,
      role: 'system',
      source: { kind: 'system-prompt', sections: [{ name: 'fixture', order: 0, state: 'active', contentIndex: 0 }] },
      content: [{ type: 'text', text: 'Preset instructions for the continuation.' }],
    },
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return restoreReleasedV4Artifact({
    header: { ...session.header, delegationDepth: session.header.delegationDepth ?? 0 },
    inheritedEventCount: 0,
    events: session.snapshotEvents(),
  }, KNOWN_SESSION_EVENT_TYPES)
}

function createFakeAcpConnector() {
  const calls = []
  const connect = () => {
    let notificationHandler = null
    return {
      onNotification(fn) { notificationHandler = fn },
      onRequest() {},
      onClose() {},
      async request(method, params) {
        calls.push({ method, params })
        if (method === 'initialize') {
          return {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.28' },
            agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
          }
        }
        if (method === 'session/load') {
          return {
            sessionId: params.sessionId,
            configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] }],
          }
        }
        if (method === 'session/set_config_option') {
          return { configOptions: [{ id: 'model', currentValue: params.value, options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] }] }
        }
        if (method === 'session/prompt') {
          notificationHandler?.({
            method: 'session/update',
            params: {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Continued from loaded native session.' } },
            },
          })
          return { stopReason: 'end_turn' }
        }
        if (method === 'session/close') return {}
        throw new Error(`Unexpected ACP RPC: ${method}`)
      },
      respond() {},
      close() {},
      async shutdown() {},
      finished: Promise.resolve(),
    }
  }
  return { connect, calls }
}

test('scanNativeSessions extracts metadata read-only, sorts by activity, and skips corrupt/empty/incompatible/plugin stores', async (t) => {
  const f = fixture(t)
  const store = new AgyStateStore(join(f.cwd, 'state', 'sessions.json'))
  t.after(() => store.close())

  // 1. Two valid native AGY conversations with different mtimes
  const older = await populateNativeConversation(f, {
    messages: [
      { role: 'user', content: 'First older conversation prompt' },
      { role: 'assistant', content: 'Older reply' },
    ],
    usage: { input: 400, output: 100, cacheRead: 50 },
    maxContextTokens: 128000,
  })
  const newer = await populateNativeConversation(f, {
    messages: [
      { role: 'user', content: 'Newest conversation about database migrations' },
      { role: 'assistant', content: 'Sure, let us inspect the schema.' },
    ],
    usage: { input: 2000, output: 500, cacheRead: 1000 },
    maxContextTokens: 256000,
  })
  const tOld = new Date('2026-01-01T10:00:00Z')
  const tNew = new Date('2026-01-02T10:00:00Z')
  utimesSync(older.filePath, tOld, tOld)
  utimesSync(newer.filePath, tNew, tNew)

  // 2. Empty (0-step) store — should be skipped
  f.seed('')
  // 3. Plugin-owned bridge agent store — should be skipped
  await populateNativeConversation(f, { agent: 'agy2dsh-bridge' })
  // 4. Plugin-owned optimized agent store — should be skipped
  await populateNativeConversation(f, { agent: 'agy-optimized-preview' })
  // 5. Already tracked in AgyStateStore — should be skipped
  const tracked = await populateNativeConversation(f)
  store.set('ses_existing', { nativeId: tracked.nativeId }, {
    resources: [{ geminiDir: f.cwd, nativeId: tracked.nativeId, owned: true, kind: 'current' }],
  })
  // 6. Corrupt SQLite file — should be skipped
  writeFileSync(join(f.dir, `${randomUUID()}.db`), 'not a valid sqlite database')
  // 7. Incompatible schema (user_version = 99) — should be skipped
  const badSchemaId = randomUUID()
  const badDb = new DatabaseSync(join(f.dir, `${badSchemaId}.db`))
  badDb.exec('CREATE TABLE foo (id INTEGER); PRAGMA user_version = 99;')
  badDb.close()
  // 8. Non-UUID filename and symlink escaping directory — should be skipped
  writeFileSync(join(f.dir, 'not-a-uuid.db'), 'junk')
  const outsideFile = join(f.cwd, 'outside.db')
  writeFileSync(outsideFile, readFileSync(newer.filePath))
  symlinkSync(outsideFile, join(f.dir, `${randomUUID()}.db`))

  const olderShaBefore = sha256File(older.filePath)
  const newerShaBefore = sha256File(newer.filePath)

  const list = scanNativeSessions({ geminiDir: f.cwd, stateStore: store })
  assert.equal(list.length, 2)
  assert.equal(list[0].nativeId, newer.nativeId)
  assert.equal(list[1].nativeId, older.nativeId)

  assert.equal(list[0].title, 'Newest conversation about database migrations')
  assert.equal(list[0].cwd, f.cwd)
  assert.equal(list[0].steps, 2)
  assert.deepEqual(list[0].usage, { input: 2000, output: 500, cacheRead: 1000, total: 3500 })
  assert.equal(list[0].maxContextTokens, 256000)
  assert.equal(list[0].imported, null)

  assert.equal(list[1].title, 'First older conversation prompt')
  assert.deepEqual(list[1].usage, { input: 400, output: 100, cacheRead: 50, total: 550 })

  // Original DBs untouched byte-for-byte
  assert.equal(sha256File(older.filePath), olderShaBefore)
  assert.equal(sha256File(newer.filePath), newerShaBefore)
})

test('pure Provider import is read-only, preserves source SHA-256, projects DSH format v4 history on default preset, blocks duplicates, and frees the source marker on delete', async (t) => {
  const f = fixture(t)
  const stateFile = join(f.cwd, 'state', 'sessions.json')
  const store = new AgyStateStore(stateFile)
  t.after(() => store.close())

  const src = await populateNativeConversation(f)
  const sourceShaBefore = sha256File(src.filePath)
  const config = normalizeConfig({
    stateFile,
    acp: { geminiDir: f.cwd, executable: '/bin/true' },
  })

  let liveSession
  let validateLogFn

  const imported = await importNativeSession({
    ctx: { get(name) {
      return name === 'agentDefaultModel'
        ? { currentSelection: () => ({ provider: 'antigravity-acp', model: 'gemini-4-hydrogen', reasoningEffort: 'high' }) }
        : undefined
    } },
    config,
    stateStore: store,
    sourceNativeId: src.nativeId,
    createSession: async ({ cwd, presetId }) => {
      assert.equal(presetId, undefined, 'default import should delegate preset choice to DSH default preset')
      const created = await createRealDshSession({ cwd: cwd || f.cwd, presetId: 'standard' })
      liveSession = created.session
      validateLogFn = created.validateSessionLog
      return { session: liveSession, agent: null, sessionId: created.sessionId, presetId: 'standard' }
    },
  })

  // Source DB SHA-256 is byte-identical
  assert.equal(sha256File(src.filePath), sourceShaBefore)
  assert.equal(imported.presetId, 'standard')
  assert.equal(imported.mode, 'dsh-bridge')
  assert.equal('adoptedNativeId' in imported, false)
  assert.equal(imported.projectedMessages, 2)

  // No persistent native copy is created; the source remains the only store.
  assert.deepEqual(readdirSync(f.dir).filter((name) => name.endsWith('.db')), [`${src.nativeId}.db`])
  assert.equal(store.listResources(imported.sessionId).length, 0)

  // Verify live projection first, then verify the released V4 restore gate.
  const snapshot = liveSession.snapshotEvents()
  validateLogFn(snapshot)
  const derived = liveSession.deriveMessages()
  assert.equal(derived.length, 2)
  assert.equal(derived[0].role, 'user')
  assert.equal(derived[1].role, 'assistant')
  const assistantText = derived[1].content.map((b) => b.text).join('\n')
  assert.match(assistantText, /\[AGY tool: view_file/)
  assert.match(assistantText, /demo-repo/)
  assert.match(assistantText, /The repository is demo-repo v1\.0\.0\./)
  const selectionEvent = snapshot.findLast((e) => e.type === 'model/selection')
  assert.equal(selectionEvent?.data?.provider, 'antigravity-acp')
  assert.equal(selectionEvent.data.model, 'gemini-4-hydrogen')
  assert.equal(selectionEvent.data.reasoningEffort, 'high')
  const surface = snapshot.filter((event) => event.surfaceOp)
  assert.deepEqual(surface.map((event) => event.type), ['system/message', 'user/message', 'assistant/message'])
  assert.deepEqual(surface[0].data.message.content, [])
  assert.deepEqual(surface[0].data.message.source, { kind: 'system-prompt', sections: [] })
  await appendContinuationAndRestore(liveSession, 2)

  // Duplicate import is blocked and scan shows imported badge
  await assert.rejects(
    () => importNativeSession({ config, stateStore: store, sourceNativeId: src.nativeId }),
    (err) => err.code === 'AGY_ALREADY_IMPORTED',
  )
  const scannedAfter = scanNativeSessions({ geminiDir: f.cwd, stateStore: store })
  assert.equal(scannedAfter.length, 1, 'source stays visible with imported marker')
  assert.equal(scannedAfter[0].nativeId, src.nativeId)
  assert.equal(scannedAfter[0].imported?.dshSessionId, imported.sessionId)

  // Deleting the imported DSH session frees imported_sources and leaves the native source untouched
  assert.equal(store.delete(imported.sessionId), true)
  const swept = await collectConversations(store)
  assert.equal(swept.collected, 0)
  assert.equal(existsSync(conversationStorePath(f.cwd, src.nativeId)), true)
  assert.equal(existsSync(src.filePath), true, 'original native AGY store must never be removed')
  assert.equal(sha256File(src.filePath), sourceShaBefore)
  assert.equal(store.getImportedSource(src.nativeId), undefined, 'source can be imported again after deleting the DSH session')
})

test('DSH bridge mode import (standard) folds native AGY tool records into readable summaries and keeps source untouched', async (t) => {
  const f = fixture(t)
  const stateFile = join(f.cwd, 'state', 'sessions.json')
  const store = new AgyStateStore(stateFile)
  t.after(() => store.close())

  const src = await populateNativeConversation(f)
  const sourceShaBefore = sha256File(src.filePath)
  const config = normalizeConfig({ stateFile, acp: { geminiDir: f.cwd } })

  let liveSession
  let validateLogFn
  const imported = await importNativeSession({
    config,
    stateStore: store,
    sourceNativeId: src.nativeId,
    presetId: 'standard',
    createSession: async ({ cwd, presetId }) => {
      const created = await createRealDshSession({ cwd: cwd || f.cwd, presetId })
      liveSession = created.session
      validateLogFn = created.validateSessionLog
      return { session: liveSession, agent: null, sessionId: created.sessionId }
    },
  })

  assert.equal(sha256File(src.filePath), sourceShaBefore)
  assert.equal(imported.presetId, 'standard')
  assert.equal(imported.mode, 'dsh-bridge')
  assert.equal(store.get(imported.sessionId), undefined, 'must not attach AgyAcpAgent native state to DSH bridge session')
  assert.equal(store.getImportedSource(src.nativeId)?.presetId, 'standard')

  // Validate DSH format v4 log & ensure no native tool-call / tool/result protocol blocks leak into DSH bridge transcript
  const events = liveSession.snapshotEvents()
  validateLogFn(events)
  const derived = liveSession.deriveMessages()
  assert.equal(derived.some((m) => m.role === 'tool'), false)
  assert.equal(derived.some((m) => m.content.some((b) => b.type === 'tool-call')), false)
  const assistantMsg = derived.find((m) => m.role === 'assistant')
  assert.ok(assistantMsg)
  const assistantText = assistantMsg.content.map((b) => b.text).join('\n')
  assert.match(assistantText, /\[AGY tool: view_file/)
  assert.match(assistantText, /demo-repo/)
  const selectionEvent = events.findLast((e) => e.type === 'model/selection')
  assert.equal(selectionEvent?.data?.provider, 'antigravity-acp')
})

test('checkpointed native AGY conversations project the checkpoint summary and post-checkpoint turns', async (t) => {
  const f = fixture(t)
  const stateFile = join(f.cwd, 'state', 'sessions.json')
  const store = new AgyStateStore(stateFile)
  t.after(() => store.close())

  const src = await populateNativeConversation(f, {
    checkpoint: {
      title: 'Auth refactor checkpoint',
      summary: 'Completed JWT middleware refactor; remaining task is updating login tests.',
      followUpUser: 'Now update login tests.',
    },
  })
  const config = normalizeConfig({ stateFile, acp: { geminiDir: f.cwd } })

  const scanned = scanNativeSessions({ geminiDir: f.cwd, stateStore: store })
  assert.equal(scanned[0].hasCheckpoint, true)

  let liveSession
  let validateLogFn
  await importNativeSession({
    config,
    stateStore: store,
    sourceNativeId: src.nativeId,
    createSession: async ({ cwd, presetId }) => {
      const created = await createRealDshSession({ cwd: cwd || f.cwd, presetId: presetId || 'standard' })
      liveSession = created.session
      validateLogFn = created.validateSessionLog
      return { session: liveSession, agent: null, sessionId: created.sessionId, presetId: 'standard' }
    },
  })

  validateLogFn(liveSession.snapshotEvents())
  const derived = liveSession.deriveMessages()
  assert.equal(derived.length, 2)
  assert.match(derived[0].content[0].text, /Auth refactor checkpoint/)
  assert.match(derived[0].content[0].text, /JWT middleware refactor/)
  assert.equal(derived[1].content[0].text, 'Now update login tests.')
  assert.equal(liveSession.snapshotEvents().find((event) => event.surfaceOp)?.type, 'system/message')
  await appendContinuationAndRestore(liveSession, 3)
})

test('host-actions enforces strict validation, read-only gating, and safe sanitized output for native session import', async () => {
  const origin = 'https://test.example'
  const validId = randomUUID()
  const config = () => normalizeConfig({ acp: { executable: '/trusted/agy', geminiDir: '/secret/home/.gemini' } })
  let writable = true
  const importCalls = []

  const handler = createHostActionHandler(config, {
    policy: hostActionPolicy({}),
    isWritable: () => writable,
    listNativeSessions: () => [{
      nativeId: validId,
      title: 'Test session',
      preview: 'Preview text',
      cwd: '/secret/home/work/project',
      cwdLabel: '…/work/project',
      steps: 6,
      updatedAt: '2026-06-01T12:00:00.000Z',
      usage: { input: 10, output: 5, cacheRead: 0, total: 15 },
      maxContextTokens: 128000,
      estimatedTokensUsed: 15,
      hasCheckpoint: false,
      imported: null,
      secretFieldThatMustBeStripped: 'DO_NOT_LEAK',
    }],
    importNativeSession: async ({ nativeId, presetId }) => {
      importCalls.push({ nativeId, presetId })
      return {
        sessionId: 'ses_created_1',
        presetId: presetId || 'standard',
        mode: 'dsh-bridge',
        title: 'Test session',
        sourceNativeId: nativeId,
        projectedMessages: 4,
        steps: 6,
        storePath: '/secret/home/.gemini/antigravity-cli/conversations/should-not-leak.db',
      }
    },
  })

  const req = (data, headers = {}) => new Request(`${origin}/api/agy2dsh.host-actions`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Agy2dsh-Action': '1', ...headers },
    body: JSON.stringify(data),
  })

  // Missing header / cross-site rejected
  assert.equal((await handler(req({ action: 'list-native-sessions' }, { 'Sec-Fetch-Site': 'cross-site' }))).status, 403)
  assert.equal((await handler(req({ action: 'list-native-sessions', extra: true }))).status, 400)

  // Valid list returns sanitized summary without raw cwd or secret fields
  const listedRes = await handler(req({ action: 'list-native-sessions' }))
  assert.equal(listedRes.status, 200)
  const listedBody = await listedRes.json()
  assert.equal(listedBody.ok, true)
  assert.equal(listedBody.sessions.length, 1)
  assert.equal('cwd' in listedBody.sessions[0], false)
  assert.equal('secretFieldThatMustBeStripped' in listedBody.sessions[0], false)
  assert.equal(listedBody.sessions[0].cwdLabel, '…/work/project')

  // Reject invalid UUID, path traversal, retired/invalid preset, and unexpected keys
  assert.equal((await handler(req({ action: 'import-native-session', nativeId: '../etc/passwd' }))).status, 400)
  assert.equal((await handler(req({ action: 'import-native-session', nativeId: validId, presetId: 'agy-native' }))).status, 400)
  assert.equal((await handler(req({ action: 'import-native-session', nativeId: validId, presetId: 'bad preset!' }))).status, 400)
  assert.equal((await handler(req({ action: 'import-native-session', nativeId: validId, geminiDir: '/evil' }))).status, 400)

  // Read-only deployment blocks import but allows listing
  writable = false
  assert.equal((await handler(req({ action: 'list-native-sessions' }))).status, 200)
  const roRes = await handler(req({ action: 'import-native-session', nativeId: validId }))
  assert.equal(roRes.status, 403)
  assert.equal((await roRes.json()).code, 'read-only-deployment')
  assert.equal(importCalls.length, 0)

  // Writable deployment succeeds and strips internal paths
  writable = true
  const okRes = await handler(req({ action: 'import-native-session', nativeId: validId, presetId: 'ptc' }))
  assert.equal(okRes.status, 200)
  const okBody = await okRes.json()
  assert.equal(okBody.ok, true)
  assert.equal(okBody.session.sessionId, 'ses_created_1')
  assert.equal(okBody.session.presetId, 'ptc')
  assert.equal('storePath' in okBody.session, false)
  assert.deepEqual(importCalls, [{ nativeId: validId, presetId: 'ptc' }])
})

test('WebUI NativeImportSection scans sessions, imports on user default preset without preset picker, and disables controls when read-only', async () => {
  const validId = randomUUID()
  const calls = []
  let importedState = null

  const state = []
  let index = 0
  let manifest
  let page
  let injectedProps
  const primitives = [
    'SettingsForm', 'Switch', 'Button', 'Menu', 'Tooltip',
    'IconChevronDownOutlineRegular', 'IconWarningOutlineRegular', 'IconRefreshOutlineRegular',
  ]
  const components = Object.fromEntries(primitives.map((x) => [x, x]))
  const react = {
    Fragment: Symbol.for('react.fragment'),
    createElement: (type, p, ...children) => ({ type, props: p ?? {}, children }),
    useEffect() {},
    useId: () => 'test-id',
    useSyncExternalStore: (_sub, get) => get(),
    useState(init) {
      const i = index++
      return [i in state ? state[i] : init, (v) => { state[i] = typeof v === 'function' ? v(i in state ? state[i] : init) : v }]
    },
  }
  vm.runInNewContext(readFileSync(new URL('../src/webui/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: (m) => { manifest = m } } },
  })
  const mod = manifest.factory((id) =>
    id === 'react' ? react : id === '@deepseek-ai/dsh-client-ui-primitives/client' ? components : assert.fail(id),
  )
  let writable = true
  const form = {
    subscribe: () => () => {},
    getSnapshot: () => ({ status: 'ready', value: {}, base: {}, writable, revision: 1 }),
    mutate: async () => true,
  }
  const ctx = {
    locale: { register: () => () => {} },
    remote: { models: { catalog: async () => ({ ok: true, value: { groups: [] } }) }, settings: { openSettingsDocument: async () => ({ ok: true }) }, $on: () => () => {} },
    on: () => () => {},
    configForms: { get: () => form, whileServed: (_ids, fn) => fn() },
    slots: {
      inject: (_n, fn) => fn(),
      register: (s, p) => { page = p; injectedProps = s.inject(); return () => {} },
    },
    effect: (fn) => fn(),
  }
  mod.apply(ctx)
  injectedProps.hostAction = async (action, payload) => {
    calls.push({ action, payload })
    if (action === 'list-native-sessions') {
      return {
        ok: true,
        writable,
        sessions: [{
          nativeId: validId,
          title: 'Legacy AGY chat',
          preview: 'Legacy AGY chat',
          cwdLabel: '~/repo',
          steps: 4,
          updatedAt: '2026-06-01T10:00:00.000Z',
          usage: { input: 500, output: 200, cacheRead: 0, total: 700 },
          maxContextTokens: 256000,
          hasCheckpoint: false,
          imported: importedState,
        }],
      }
    }
    if (action === 'import-native-session') {
      importedState = { dshSessionId: 'ses_new_99', presetId: 'standard', importedAt: '2026-06-01T10:01:00.000Z' }
      return {
        ok: true,
        session: { sessionId: 'ses_new_99', presetId: 'standard', mode: 'dsh-bridge', title: 'Legacy AGY chat' },
      }
    }
    return { ok: true, binary: { found: true }, auth: 'authenticated', mcp: { detected: 'unified' }, actions: {} }
  }

  const walk = (node, visit) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const x of node) walk(x, visit); return }
    visit(node)
    if (node.props) for (const [k, v] of Object.entries(node.props)) if (k !== 'children' && v && typeof v === 'object') walk(v, visit)
    if (node.children) walk(node.children, visit)
  }
  const findAll = (root, pred) => { const out = []; walk(root, (n) => { if (pred(n)) out.push(n) }); return out }
  const expand = (node) => {
    if (!node || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node.type === 'function') {
      const childProps = { ...node.props, children: node.children.length === 1 ? node.children[0] : node.children }
      return expand(node.type(childProps))
    }
    const nextProps = {}
    for (const [k, v] of Object.entries(node.props ?? {})) {
      nextProps[k] = (k === 'control' || k === 'action' || k === 'anchor') ? expand(v) : v
    }
    return { ...node, props: nextProps, children: (node.children ?? []).map(expand) }
  }
  const render = () => { index = 0; return expand(page({ ...injectedProps, t: (k) => k })) }

  // 1. Initial render: find Scan button and click it
  let view = render()
  const scanBtn = findAll(view, (n) => n.type === 'Button' && n.children.includes('importScan'))[0]
  assert.ok(scanBtn)
  await scanBtn.props.onClick()

  // 2. After scan: session row appears with Import button
  view = render()
  const importBtn = findAll(view, (n) => n.type === 'Button' && n.children.includes('importButton'))[0]
  assert.ok(importBtn)
  await importBtn.props.onClick()

  // 3. After import: banner displays created sessionId & button is replaced by imported badge
  view = render()
  assert.ok(calls.some((c) => c.action === 'import-native-session' && c.payload?.nativeId === validId && c.payload?.presetId === undefined))
  const banner = findAll(view, (n) => n.type === 'div' && n.props?.role === 'status' && n.children.some((c) => String(c).includes('ses_new_99')))[0]
  assert.ok(banner)
  assert.equal(findAll(view, (n) => n.type === 'Button' && n.children.includes('importButton')).length, 0)

  // 4. Read-only mode disables preset picker and import buttons
  writable = false
  importedState = null
  view = render()
  const refreshBtn = findAll(view, (n) => n.type === 'Button' && n.children.includes('refresh'))[0]
  await refreshBtn.props.onClick()
  view = render()
  const roImportBtn = findAll(view, (n) => n.type === 'Button' && n.children.includes('importButton'))[0]
  assert.equal(roImportBtn.props.disabled, true)
})

test('AgyStateStore upgrades cleanly from v3 to v4 and interrupted tool-calls are safely closed on import', async (t) => {
  const f = fixture(t)
  const stateFile = join(f.cwd, 'state-v3', 'sessions.json')
  const dbPath = `${stateFile}.sqlite`
  mkdirSync(join(f.cwd, 'state-v3'), { recursive: true })
  // Simulate an existing v3 AgyStateStore database before upgrade
  const legacy = new DatabaseSync(dbPath)
  legacy.exec(`
    CREATE TABLE metadata (migration TEXT NOT NULL);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT);
    CREATE TABLE resources (key TEXT PRIMARY KEY, nativeId TEXT NOT NULL COLLATE NOCASE, geminiDir TEXT NOT NULL, appDataDir TEXT NOT NULL, owned INTEGER NOT NULL, collector INTEGER);
    CREATE INDEX by_native ON resources(nativeId);
    CREATE TABLE bindings (session TEXT NOT NULL, scope TEXT NOT NULL, kind TEXT NOT NULL, resource TEXT NOT NULL REFERENCES resources(key), PRIMARY KEY(session, scope, kind, resource));
    CREATE INDEX by_resource ON bindings(resource);
    CREATE TABLE history (session TEXT NOT NULL, nativeId TEXT NOT NULL COLLATE NOCASE, PRIMARY KEY(session, nativeId));
    CREATE INDEX by_history ON history(nativeId);
    CREATE TABLE leases (token TEXT PRIMARY KEY, pid INTEGER NOT NULL, kind TEXT NOT NULL, resource TEXT NOT NULL REFERENCES resources(key));
    CREATE INDEX by_lease ON leases(resource);
    CREATE TABLE session_origins (id TEXT PRIMARY KEY, source TEXT, serial INTEGER NOT NULL, createdAt INTEGER, rootIdentity TEXT, artifact TEXT);
    CREATE INDEX by_origin ON session_origins(source);
    CREATE TABLE session_mounts (id TEXT NOT NULL, instance TEXT NOT NULL, pid INTEGER NOT NULL, PRIMARY KEY(id, instance));
    CREATE TABLE model_limits (model TEXT PRIMARY KEY, localMaxContextTokens INTEGER NOT NULL, updatedAt TEXT NOT NULL);
    INSERT INTO metadata VALUES ('absent');
    PRAGMA application_id = ${0x41475932};
    PRAGMA user_version = 3;
  `)
  legacy.close()

  const store = new AgyStateStore(stateFile)
  t.after(() => store.close())
  assert.equal(store.listImportedSources().size, 0)

  // Build a native conversation whose final assistant tool-call was interrupted without a 132 result
  const srcId = f.seed('')
  const trajectoryId = randomUUID()
  f.withDb(srcId, (db) => {
    db.prepare('UPDATE trajectory_meta SET trajectory_id=? WHERE cascade_id=?').run(trajectoryId, srcId)
    const m0 = proto([20, proto([1, trajectoryId], [2, 0], [4, srcId])])
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (0, 14, 3, ?, ?)')
      .run(m0, proto([1, 14], [4, 3], [5, m0], [19, proto([2, 'Run diagnostics'], [3, proto([1, 'Run diagnostics'])])]))
    const m1 = proto([20, proto([1, trajectoryId], [2, 1], [4, srcId])])
    const danglingCall = proto([1, 'call_interrupted'], [2, 'run_command'], [3, '{"cmd":"ls"}'])
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (1, 15, 3, ?, ?)')
      .run(m1, proto([1, 15], [4, 3], [5, m1], [20, proto([1, 'Running command...'], [7, danglingCall])]))
  })

  const config = normalizeConfig({ stateFile, acp: { geminiDir: f.cwd, executable: '/bin/true' } })
  let liveSession
  let validateLogFn
  await importNativeSession({
    config,
    stateStore: store,
    sourceNativeId: srcId,
    createSession: async ({ cwd, presetId }) => {
      const created = await createRealDshSession({ cwd: cwd || f.cwd, presetId: presetId || 'standard' })
      liveSession = created.session
      validateLogFn = created.validateSessionLog
      return { session: liveSession, agent: null, sessionId: created.sessionId, presetId: 'standard' }
    },
  })

  validateLogFn(liveSession.snapshotEvents())
  const derived = liveSession.deriveMessages()
  assert.equal(hasNativeGaps({ messages: derived }), false)
  assert.equal(derived.length, 2)
  const summaryText = derived[1].content.map((b) => b.text).join('\n')
  assert.match(summaryText, /run_command/)
  assert.match(summaryText, /interrupted/)
})
