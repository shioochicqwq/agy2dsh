import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { fixture, hello } from './fixtures/sqlite-seed.mjs'
import { AgyBridgeHost, BRIDGE_AGENT_NAME } from '../src/acp/agy-bridge-host.mjs'
import { one } from '../src/acp/protobuf.mjs'
import { promptText } from '../src/acp/prompt-projection.mjs'

const selection = { model: 'gemini-4-neon', provider: 'antigravity-acp' }
const configOptions = [{
  id: 'model', type: 'select', category: 'model', currentValue: selection.model,
  options: [{ name: 'Gemini', value: selection.model }],
}]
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

function bridge(t, { parked = false, unsupported = false } = {}) {
  const db = fixture(t)
  const prompts = [], loads = []
  const calls = [], cancels = [], pending = Promise.withResolvers()
  const tools = parked ? [{ name: 'acme_calc', description: 'Calculate', parameters: { type: 'object', properties: {} } }] : []
  const host = new AgyBridgeHost({
    geminiDir: db.cwd,
    startTransport: async opts => {
      const exit = Promise.withResolvers()
      return {
        exited: exit.promise,
        close: () => exit.resolve(0),
        connection: {
          initialize: async () => unsupported ? { ...hello, agentCapabilities: {} } : hello,
          newSession: async () => ({ sessionId: db.seed(BRIDGE_AGENT_NAME), configOptions }),
          loadSession: async ({ sessionId }) => { loads.push(sessionId); return { sessionId, configOptions } },
          closeSession: async () => ({}),
          setSessionConfigOption: async () => ({ configOptions }),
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
        },
      }
    },
    readCheckpoint: () => ({ steps: 1, generations: 1, executions: 1 }),
  })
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
