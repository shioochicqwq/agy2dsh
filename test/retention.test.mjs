import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { compactableSpan, estimateContent, planRetention } from '../src/dsh-plugin/retention.mjs'
import { openAgyAcp } from '../src/acp/agy-acp.mjs'
import { proto } from '../src/acp/protobuf.mjs'
import { fixture } from './fixtures/sqlite-seed.mjs'

test('prices pending content, cached usage, local overhead, provider output and configured pressure separately', () => {
  const usage = Object.freeze({ input: 16000, cacheRead: 4000, output: 100, total: 20100 })
  const boundary = { usage, overheadTokens: 5000, maxContextTokens: 22000, classification: 'full' }
  const price = patch => planRetention({ boundary, contextWindow: 100000, output: 4096,
    policy: { thresholdRatio: .8, headroomTokens: 1000 }, history: 9000, pending: 0, delta: 0, ...patch })
  assert.equal(price().unsafe, false)
  assert.equal(price({ delta: 2000 }).unsafe, true)
  assert.equal(price({ pending: 2000 }).rebuild, true)
  assert.equal(price({ pending: 9000 }).needsSummary, true)
  assert.equal(price({ contextWindow: 24000 }).unsafe, true)
  assert.equal(price({ boundary: null, history: 10000 }).local, Infinity)
  assert.equal(price({ boundary: { classification: 'unexpected' } }).unsafe, true)
  assert.equal(price({ boundary: { classification: 'checkpoint' } }).unsafe, false)
  assert.equal(price({ policy: { thresholdRatio: .5, headroomTokens: 60000 } }).threshold, 35904)
  const text = { type: 'text', text: 'a'.repeat(400) }
  const framing = estimateContent([{ type: 'text', text: '' }])
  assert.equal(estimateContent([text, { type: 'reasoning', text: 'private' }]), 100 + framing)
  const image = { type: 'image', attachment: { width: 512, height: 384, bytes: 8_000_000 } }
  assert.equal(estimateContent([image], 'gemini-4-hydrogen'), 1120 + framing)
  assert.equal(usage.total, 20100)
})

test('only visible nodes are eligible and an active user and newest batch stay independent', () => {
  const user = id => ({ id, role: 'user', content: [{ type: 'text', text: id }] })
  const pair = id => [{ role: 'assistant', content: [{ type: 'tool-call', id }] },
    { role: 'tool', toolCallId: id, content: [{ type: 'text', text: 'settled' }] }]
  const events = [user('withdrawn'), { role: 'system' }, user('old'), user('current'), ...pair('x'), ...pair('y')]
  const session = { surface: { nodes: [1, 2, 3, 4, 5, 6, 7] }, eventAt: i => events[i], deriveEventMessage: m => m }
  assert.deepEqual(compactableSpan(session, { retain: 1 }, 'current', ['y']), { start: 2, end: 2 })
  assert.equal(compactableSpan(session, { retain: 30000, fresh: 100, local: 500 }, 'current', ['y']), undefined)
  assert.deepEqual(compactableSpan(session, { retain: 30000, fresh: 501, local: 500 }, 'current', ['y']), { start: 2, end: 2 })
  events[2].source = { kind: 'compact-checkpoint' }
  assert.deepEqual(compactableSpan(session, { retain: 1 }, 'current', ['y']), { start: 4, end: 5 })
  assert.deepEqual(compactableSpan(session, { retain: 30000, fresh: 501, local: 500 }, 'current', ['y']), { start: 4, end: 5 })
  assert.equal(compactableSpan(session, { retain: 1 }, 'current', ['x', 'y']), undefined)
  assert.throws(() => compactableSpan(session, { retain: 0 }, 'withdrawn'), /active branch/)
  assert.throws(() => compactableSpan(session, { measurement: { nodes: [] } }, 'current'), /changed/)
  session.surface.nodes.splice(3, 1)
  assert.throws(() => compactableSpan(session, { retain: 1 }, 'current'), /Unpaired/)
})

for (const mode of ['guarded', 'quoted', 'unverified', 'original']) {
  test(`ACP executor budget receipt before end_turn, ${mode}`, async t => {
    const db = fixture(t), id = db.seed('test')
    const message = 'agent executor error: generating and executing: serializing trajectory: agent max token limit error: truncation without checkpoint'
    if (mode !== 'unverified') db.withDb(id, store => store.prepare('INSERT INTO steps(idx,step_type,status,step_payload) VALUES(0,?,3,?)')
      .run(mode === 'quoted' ? 15 : 17, proto([24, proto([3, proto([2, message])])])) )
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() })
    const updates = []
    const acp = openAgyAcp({ cwd: db.cwd, executable: '/unused', spawnChild: () => child, guardPrefix: mode !== 'original',
      geminiDir: db.cwd, onUpdate: params => updates.push(params) })
    const request = acp.request('session/prompt', { sessionId: id, prompt: [] })
    const update = { sessionId: id, update: { sessionUpdate: 'agent_message_chunk', messageId: 'step-0',
      content: { type: 'text', text: `\n⚠ ${message}\n` } } }
    child.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: update }) + '\n')
    child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } }) + '\n')
    if (mode === 'guarded' || mode === 'unverified') {
      await assert.rejects(request, { code: mode === 'guarded' ? 'AGY_PREFIX_TRIM' : 'AGY_UNVERIFIED_SERIALIZATION', stopReason: 'end_turn' })
      assert.deepEqual(updates, [])
    } else {
      assert.equal((await request).stopReason, 'end_turn')
      assert.deepEqual(updates, [update])
    }
    child.emit('close', 0)
    await acp.finished
  })
}
