import test from 'node:test'
import assert from 'node:assert/strict'
import { AgyAcpAgent } from '../src/dsh-plugin/acp-agent.mjs'
import { createToolTracker, normalizeAcpUsage } from '../src/acp/agy-protocol-adapter.mjs'
import { prepareHistory } from '../src/acp/native-history.mjs'
import { normalizeConfig } from '../src/config.mjs'

const text = text => ({ type: 'text', text })
const image = (data, mimeType = 'image/png') => ({ type: 'image', mimeType, data })
const wrap = content => ({ type: 'content', content })
const first = image('YWJj')
const second = image('ZGU=', 'image/webp')
const route = { provider: 'routed', model: 'current' }

test('ACP usage is flattened to DSH TokenUsage so projections never receive NaN', () => {
  const usage = normalizeAcpUsage({
    inputTokens: 10273, outputTokens: 32, cachedReadTokens: 0, cachedWriteTokens: 0,
    thoughtTokens: 25, totalTokens: 10305,
  }, 'gemini-4-hydrogen')
  assert.deepEqual(usage, {
    inputTokens: 10273, outputTokens: 32, cacheReadTokens: 0, cacheWriteTokens: 0,
    reasoningTokens: 25, totalTokens: 10305,
  })
  assert.equal('messageUsage' in usage, false)
  assert.equal('turnUsage' in usage, false)
  for (const value of Object.values(usage)) assert(Number.isFinite(value))
})

function fixture(t) {
  const events = [], state = new Map(), writes = [], probes = []
  const session = {
    id: 'images', header: {}, requestHeader: () => ({ config: route }),
    append(type, data, options) { events.push({ type, data, ...options }) },
    snapshotEvents: () => events,
    deriveMessages: () => events.filter(e => e.surfaceOp).map(e => e.data.message),
  }
  const services = {
    llm: { resolveModelInfo(...args) { probes.push(args); return { inputModalities: ['text', 'image'] } } },
    attachments: {
      async saveImages(batch) {
        writes.push(batch)
        return batch.map(({ mediaType }, i) => ({ attachmentId: 'attachment-' + i, mediaType }))
      },
    },
  }
  const open = () => {
    const agent = new AgyAcpAgent({
      ctx: { get: key => services[key] }, session, stateStore: state, presetId: 'agy-native',
      config: normalizeConfig(), connect() { throw new Error('unexpected ACP connection') },
    })
    t.after(() => agent.dispose())
    return agent
  }
  const agent = open()
  const send = async (content, { status = 'completed', rawOutput, name = 'read_file' } = {}) => {
    const turn = { acceptingUpdates: true, selectedModel: { provider: 'old', model: 'other' },
      turn: 1, step: 1, toolTracker: createToolTracker(), updateTail: Promise.resolve() }
    agent._activeTurn = turn
    const update = change => agent._onAcpUpdate({ sessionId: agent.nativeId, update: { toolCallId: 'read', ...change } })
    update({ sessionUpdate: 'tool_call', name, status: 'in_progress' })
    update({ sessionUpdate: 'tool_call_update', status, content, rawOutput })
    await turn.updateTail
    agent._activeTurn = null
    return { turn, result: events.findLast(e => e.type === 'tool/result')?.data }
  }
  return { session, agent, open, services, state, send, writes, probes }
}

test('ACP admits an ordered image batch on the actual request route and keeps text positions', async t => {
  const { agent, send, writes, probes } = fixture(t)
  agent.activeAbort = new AbortController()
  const { result, turn } = await send([text('before'), wrap(first), text('between'), second, text('after')])
  assert.deepEqual(probes, [[route.provider, route.model, agent.activeAbort.signal]])
  assert.deepEqual(writes, [[{ mediaType: 'image/png', data: Buffer.from('abc') },
    { mediaType: 'image/webp', data: Buffer.from('de') }]])
  assert.deepEqual(result.message.content, [text('before'),
    { type: 'image', attachment: { attachmentId: 'attachment-0', mediaType: first.mimeType } }, text('between'),
    { type: 'image', attachment: { attachmentId: 'attachment-1', mediaType: second.mimeType } }, text('after')])
  assert.equal(result.meta.unresolvedAcpImages, undefined)
  assert.equal(turn.error, undefined)
  assert.equal(agent.historyIncomplete, false)
})

test('malformed image blocks remain images through ACP parsing and reject the whole result batch before storage', async t => {
  for (const invalid of [image('AA==', 'image/svg+xml'), { type: 'image', data: 'YXNk' },
    image(''), image('ZGU'), image('ZGU=\n'), image('ZGV='), image('---_'), image(42)]) {
    const { send, writes, probes } = fixture(t)
    const { result } = await send([wrap(first), text('between'), wrap(invalid)])
    assert.deepEqual(writes, [])
    assert.deepEqual(probes, [])
    const [a, b, c] = result.message.content
    assert.match(a.text, /image unavailable: .*another image in the same result was invalid/)
    assert.deepEqual(b, text('between'))
    assert.match(c.text, /image unavailable: .*(declared media type|not canonical base64)/)
    assert.deepEqual(result.meta.unresolvedAcpImages.map(p => p.data), [first.data, invalid.data])
    assert.equal(result.message.isError, false)
  }
})

test('MCP image blocks in rawOutput are not exposed as JSON or stored twice', async t => {
  const rawOutput = { content: [text('receipt'), first, first, text('end')], nested: { count: 1 } }
  for (const content of [undefined, rawOutput.content.map(wrap), [wrap(text('receipt')), wrap(text('end'))]]) {
    const { send, writes } = fixture(t)
    const { result } = await send(content, { rawOutput })
    assert.equal(writes.length, 1)
    assert.equal(writes[0].length, 2)
    assert.deepEqual(result.meta.agy.rawOutput, rawOutput)
    assert.doesNotMatch(JSON.stringify(result.message), /YWJj/)
    assert.deepEqual(result.message.content.map(p => p.text ?? p.attachment.attachmentId),
      ['receipt', 'attachment-0', 'attachment-1', 'end', '{"nested":{"count":1}}'])
  }
})

test('model capability, cancellation and unavailable attachment service fail closed without failing the turn', async t => {
  for (const cause of ['text-only', 'unresolved', 'unverified', 'aborted', 'no store']) {
    const { services, agent, send, writes } = fixture(t)
    if (cause === 'text-only') services.llm.resolveModelInfo = () => ({ inputModalities: ['text'] })
    if (cause === 'unresolved') delete services.llm
    if (cause === 'unverified') services.llm.resolveModelInfo = () => { throw new Error('private detail') }
    if (cause === 'aborted') {
      agent.activeAbort = new AbortController()
      agent.activeAbort.abort()
    }
    if (cause === 'no store') delete services.attachments
    const { result, turn } = await send([first])
    assert.deepEqual(writes, [])
    assert.match(result.message.content[0].text, /image unavailable/)
    assert.doesNotMatch(JSON.stringify(result.message), /private detail|YWJj/)
    assert.equal(turn.error, undefined)
    assert.equal(agent.historyIncomplete, false)
  }
})

test('storage refusal degrades the batch, retains recovery data and permits maintenance and switching after reopen', async t => {
  const { send, services, agent, open, state, session } = fixture(t)
  services.attachments.saveImages = () => { throw new Error('private backend detail') }
  const { result, turn } = await send([wrap(first), text('unchanged'), wrap(second)])
  assert.deepEqual(result.meta.unresolvedAcpImages.map(p => p.data), [first.data, second.data])
  assert.equal(result.meta.agy.status, 'completed')
  assert.equal(result.error, undefined)
  assert.equal(result.message.isError, false)
  assert.equal(turn.error, undefined)
  assert.equal(result.message.content[1].text, 'unchanged')
  for (const index of [0, 2]) assert.match(result.message.content[index].text, /image unavailable: .*durable image storage/)
  assert.doesNotMatch(JSON.stringify(result.message), /private backend detail|YWJj|ZGU=/)
  assert.equal(agent.historyIncomplete, false)
  agent._persistState()
  assert.equal(state.get(session.id).historyIncomplete, false)
  await agent.dispose()
  const reopened = open()
  assert.equal(await reopened.runMaintenance(() => 'ran'), 'ran')
  const next = { selectedModel: { provider: 'another', model: 'model' } }
  await reopened._prepareProjection(next, new AbortController().signal)
  assert.equal((await prepareHistory(next.retained)).steps.at(-1).images.length, 0)
})

test('a missing retained attachment only fails its read and remains available for retry', async t => {
  const { agent, session, send, services } = fixture(t)
  await send([wrap(first)])
  const before = structuredClone(session.deriveMessages())
  services.attachments.readImage = () => { throw new Error('missing attachment') }
  const replay = () => prepareHistory(session.deriveMessages(), agent._imageResolver())
  await assert.rejects(replay(), /missing attachment/)
  assert.deepEqual(session.deriveMessages(), before)
  assert.equal(agent.historyIncomplete, false)
  services.attachments.readImage = ref => ({ ref, data: Buffer.from('abc') })
  assert.equal((await replay()).steps.at(-1).images[0].data, first.data)
})

test('rc.2 admission errors expose their caller-safe reason separately from storage errors', {
  skip: !process.env.DSH_INSTALL_DIR,
}, async t => {
  const { services, send } = fixture(t)
  services.attachments.saveImages = () => {
    throw Object.assign(new Error('batch limit exceeded'), { code: 'TOO_MANY_IMAGES' })
  }
  const { result } = await send([wrap(first), wrap(second)])
  assert.equal(result.message.isError, false)
  for (const block of result.message.content) assert.match(block.text, /image admission rejected the result: batch limit exceeded/)
})

test('actual ACP failures keep their status and reason and replay as text only', async t => {
  const { send, writes, session } = fixture(t)
  const { result } = await send([wrap(text('read failed')), wrap(first)], { status: 'failed' })
  assert.deepEqual(writes, [])
  assert.equal(result.message.isError, true)
  assert.equal(result.error.reason, 'read failed')
  assert.equal(result.message.content[0].text, 'read failed')
  assert.match(result.message.content[1].text, /image unavailable/)
  assert.equal((await prepareHistory(session.deriveMessages())).steps.at(-1).error, true)
})

test('legacy incomplete history stays locked even when refused image material exists', async t => {
  const { open, state, send, session } = fixture(t)
  await send([image('not canonical')])
  assert.ok(session.snapshotEvents().at(-1).data.meta.unresolvedAcpImages)
  state.get(session.id).historyIncomplete = true
  const reopened = open()
  assert.equal(reopened.historyIncomplete, true)
  await assert.rejects(reopened.runMaintenance(() => null), /history is incomplete/)
})

test('losing the actual ACP tool event still persists the integrity lock', async t => {
  const { session, agent, send, open } = fixture(t)
  const append = session.append
  session.append = (type, ...rest) => {
    if (type === 'tool/result') throw new Error('session append failed')
    append(type, ...rest)
  }
  const { turn } = await send([image('invalid')])
  assert.match(turn.error.message, /session append failed/)
  assert.equal(agent.historyIncomplete, true)
  const reopened = open()
  assert.equal(reopened.historyIncomplete, true)
  await assert.rejects(reopened.runMaintenance(() => null), /history is incomplete/)
})
