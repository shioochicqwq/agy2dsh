import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fixture, hello } from './fixtures/sqlite-seed.mjs'
import { AgyBridgeHost, BRIDGE_AGENT_NAME } from '../src/acp/agy-bridge-host.mjs'
import { transcriptDigest } from '../src/acp/reconcile.mjs'

const primary = Object.freeze({ provider: 'antigravity-acp', model: 'gemini-4-neon' })
const configOptions = [{ id: 'model', currentValue: primary.model, options: [{ value: primary.model }] }]
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const collect = async (stream) => {
  const out = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

function fakeTransport({ version = '1.6.0', newSession, loadSession, prompt } = {}) {
  return async ({ onUpdate }) => {
    const exit = Promise.withResolvers()
    return {
      exited: exit.promise,
      close: () => exit.resolve(0),
      mcpChannelMode: 'unified',
      connection: {
        initialize: async () => ({
          ...hello,
          agentInfo: { name: 'Antigravity ACP Server', version },
        }),
        newSession: async (params) => newSession
          ? newSession(params)
          : { sessionId: randomUUID(), configOptions },
        closeSession: async () => ({}),
        loadSession: async (params) => loadSession ? loadSession(params) : { sessionId: params.sessionId, configOptions },
        setSessionConfigOption: async () => ({ configOptions }),
        cancel: async () => {},
        prompt: async (params) => prompt ? prompt(params, onUpdate)
          : (() => {
              onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } })
              return { stopReason: 'end_turn' }
            })(),
      },
    }
  }
}

test('bridge rethrows schema incompatibility from forkStore with stage, agy version and original error', async (t) => {
  const f = fixture(t)
  const warnings = []
  const expectedArgs = []
  const oldUser = user('old question')
  const answer = { role: 'assistant', content: [{ type: 'text', text: 'old reply' }] }
  const digest = transcriptDigest([oldUser, answer])
  answer.source = {
    kind: 'model', provider: primary.provider, model: primary.model,
    replayState: { response: {
      type: 'antigravityCli',
      conversationId: randomUUID(),
      digest,
      checkpoint: { steps: 1, generations: 1, executions: 1 },
    } },
  }
  const host = new AgyBridgeHost({
    geminiDir: f.cwd,
    onWarn: (message) => warnings.push(message),
    readCheckpoint: () => ({ steps: 1, generations: 1, executions: 1 }),
    forkStore: (...args) => {
      expectedArgs.push(args)
      throw Object.assign(new Error('schema drift detected'), {
        code: 'AGY_SQLITE_SCHEMA_INCOMPATIBLE',
        stage: 'schema',
        agyVersion: '1.6.0',
        details: { stage: 'schema', agyVersion: '1.6.0', differences: [{ kind: 'column', table: 'steps', column: 'status' }] },
      })
    },
    startTransport: fakeTransport({ version: '1.6.0' }),
  })
  t.after(() => host.dispose())
  const chunks = await collect(host.stream({
    ...primary,
    messages: [oldUser, answer, user('new question')],
  }, { cwd: f.cwd }))
  const finish = chunks.at(-1)
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'AGY_SQLITE_SCHEMA_INCOMPATIBLE')
  assert.equal(finish.reason.failure.details.stage, 'schema')
  assert.equal(finish.reason.failure.details.agyVersion, '1.6.0')
  assert.match(finish.reason.failure.message, /stage=schema/)
  assert.match(finish.reason.failure.message, /agy=1\.6\.0/)
  assert.match(finish.reason.failure.message, /schema drift detected/)
  assert.equal(expectedArgs[0][5].agyVersion, '1.6.0')
  assert.ok(warnings.some((message) => /stage=schema/.test(message) && /schema drift detected/.test(message)))
})

test('bridge surfaces a session/load rejection immediately after import with stage session_load and current agy version', async (t) => {
  const f = fixture(t)
  const warnings = []
  const host = new AgyBridgeHost({
    geminiDir: f.cwd,
    onWarn: (message) => warnings.push(message),
    readCheckpoint: () => ({ steps: 1, generations: 1, executions: 1 }),
    startTransport: fakeTransport({
      version: '1.6.0',
      newSession: () => ({ sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions }),
      loadSession: async () => { throw new Error('load rejected by fixture') },
    }),
  })
  t.after(() => host.dispose())
  const chunks = await collect(host.stream({
    ...primary,
    messages: [user('first'), { role: 'assistant', content: [{ type: 'text', text: 'reply' }] }, user('second')],
  }, { cwd: f.cwd }))
  const finish = chunks.at(-1)
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'AGY_SESSION_LOAD_REJECTED')
  assert.equal(finish.reason.failure.details.stage, 'session_load')
  assert.equal(finish.reason.failure.details.agyVersion, '1.6.0')
  assert.match(finish.reason.failure.details.originalError, /load rejected by fixture/)
  assert.match(finish.reason.failure.message, /stage=session_load/)
  assert.match(finish.reason.failure.message, /agy=1\.6\.0/)
  assert.match(finish.reason.failure.message, /load rejected by fixture/)
  assert.ok(warnings.some((message) => /stage=session_load/.test(message) && /load rejected by fixture/.test(message)))
})

test('bridge rethrows protobuf incompatibility from import with stage protobuf and agy version', async (t) => {
  const f = fixture(t)
  const warnings = []
  const host = new AgyBridgeHost({
    geminiDir: f.cwd,
    onWarn: (message) => warnings.push(message),
    readCheckpoint: () => ({ steps: 1, generations: 1, executions: 1 }),
    startTransport: fakeTransport({
      version: '1.6.0',
      newSession: () => {
        const id = f.seed(BRIDGE_AGENT_NAME)
        f.withDb(id, db => db.prepare('UPDATE trajectory_metadata_blob SET data=?').run(Buffer.from([0xff])))
        return { sessionId: id, configOptions }
      },
    }),
  })
  t.after(() => host.dispose())
  const chunks = await collect(host.stream({
    ...primary,
    messages: [user('first'), { role: 'assistant', content: [{ type: 'text', text: 'reply' }] }, user('second')],
  }, { cwd: f.cwd }))
  const finish = chunks.at(-1)
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'AGY_SQLITE_PROTOBUF_INCOMPATIBLE')
  assert.equal(finish.reason.failure.details.stage, 'protobuf')
  assert.equal(finish.reason.failure.details.agyVersion, '1.6.0')
  assert.match(finish.reason.failure.details.originalError, /protobuf incompatible/)
  assert.match(finish.reason.failure.message, /stage=protobuf/)
  assert.match(finish.reason.failure.message, /agy=1\.6\.0/)
  assert.ok(warnings.some((message) => /stage=protobuf/.test(message)))
})
