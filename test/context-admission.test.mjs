import test from 'node:test'
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { createAgyLlmAdapter, shrinkCompactionToolOutputs } from '../src/dsh-plugin/llm-provider.mjs'
import { admissionTokens } from '../src/acp/context-admission.mjs'
import { toAcpContentBlocks } from '../src/acp/reconcile.mjs'
import { BRIDGE_AGENT_NAME } from '../src/acp/agy-bridge-host.mjs'
import { fixture, hello } from './fixtures/sqlite-seed.mjs'

const provider = 'antigravity-acp'
const neon = 'gemini-4-neon', helium = 'gemini-helium'
const read = { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: {} } }
const text = value => [{ type: 'text', text: value }]
const user = value => ({ role: 'user', content: text(value) })

function mock(t, { rawBudget = 512_000, withTool = false } = {}) {
  const f = fixture(t)
  const obs = { prompts: [], creates: 0, loaded: 0, replies: [], boundary: undefined }
  let activeModel = neon
  const config = () => [{ id: 'model', currentValue: activeModel, options: [neon, helium].map(value => ({ value })) }]
  const adapter = createAgyLlmAdapter({}, { enableLiveProbe: false, ctx: { workingDirectory: { defaultDirectory: f.cwd } }, hostOptions: {
    geminiDir: f.cwd,
    resolveLocalMaxContextTokens: () => rawBudget,
    readBoundary: () => obs.boundary,
    startTransport: async ({ onCall, onUpdate }) => {
      const exited = Promise.withResolvers()
      return { exited: exited.promise, close: () => exited.resolve(0), mcpChannelMode: 'unified', connection: {
        initialize: async () => hello,
        newSession: async () => {
          obs.creates++
          return { sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions: config() }
        },
        loadSession: async ({ sessionId }) => {
          obs.loaded++
          return { sessionId, configOptions: config() }
        },
        closeSession: async () => ({}),
        setSessionConfigOption: async ({ value }) => {
          activeModel = value
          return { configOptions: config() }
        },
        prompt: async ({ sessionId, prompt }) => {
          obs.prompts.push({ sessionId, prompt, model: activeModel })
          if (withTool && prompt.some(p => p.text === 'read')) {
            onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_read', rawInput: {} } })
            obs.replies.push(await onCall('read', {}, sessionId))
          }
          onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } })
          return { stopReason: 'end_turn' }
        },
      } }
    },
  } })
  t.after(() => adapter.disposeAll())
  const request = (messages, { sessionId = 's', model = neon, system } = {}) =>
    Array.fromAsync(adapter.stream({ provider, model, sessionId, messages, system, tools: withTool ? [read] : [] }))
  return { obs, request, adapter }
}

function assistant(chunks) {
  return { role: 'assistant', content: chunks.filter(c => c.type === 'block-end').map(c => c.block) }
}
function overflow(chunks) {
  const outcome = chunks.at(-1).reason
  assert.equal(outcome.failure?.code, 'CONTEXT_WINDOW_EXCEEDED', JSON.stringify(outcome))
  assert.equal(outcome.failure.details?.agyCode, 'AGY_PREFIX_TRIM')
  return outcome.failure.message
}

test('hot continuation charges spilled tool preview, while fresh replay charges the full retained result', async t => {
  const { obs, request } = mock(t, { rawBudget: 25_000, withTool: true })
  const messages = [user('read')]
  const first = await request(messages)
  assert.equal(first.at(-1).reason.kind, 'tool-calls')
  messages.push(assistant(first), { role: 'tool', toolCallId: assistant(first).content[0].id, toolName: 'read', content: text('r'.repeat(100_000)) })
  obs.boundary = { classification: 'full', maxContextTokens: 25_000, estimatedTokensUsed: 10_000 }
  const completed = await request(messages)
  assert.equal(completed.at(-1).reason.kind, 'stop')
  assert.equal(obs.prompts.length, 1)
  assert.equal(obs.creates, 1)
  assert.match(obs.replies[0].content[0].text, /Full output saved to:/)
  assert.ok(Buffer.byteLength(obs.replies[0].content[0].text) <= 10_240)
  messages.push(assistant(completed), user('next'))
  assert.match(overflow(await request(messages, { sessionId: 'cold' })), /local context budget \(22500 tokens\)/)
  assert.equal(obs.prompts.length, 1)
  assert.equal(obs.creates, 1, 'rejected fresh projection must not create an import')
})

test('image admission follows the projected pixels and occurrences, independently of encoded bytes', async t => {
  const { obs, request, adapter } = mock(t, { rawBudget: 15_000 })
  const attachment = { attachmentId: 'synthetic', width: 1024, height: 768, bytes: 8_620_296 }
  const omitted = { type: 'image', offloaded: true, attachment }
  const actual = { type: 'image', attachment, data: Buffer.alloc(60_000).toString('base64'), mimeType: 'image/png' }
  const small = { type: 'image', attachment: { ...attachment, bytes: 200 } }
  const pricing = adapter.imageRequestPricing(provider, neon)
  assert.equal(adapter.imageRequestPricing('unrelated', neon), undefined)
  const prices = pricing.priceImages([omitted, small, actual, small])
  assert.equal(prices[0].visualTokens, 0)
  const blocks = await toAcpContentBlocks([omitted], () => assert.fail('offloaded images are not read'))
  assert.deepEqual(blocks, text(prices[0].text))
  assert.deepEqual(prices.slice(1), Array(3).fill({ visualTokens: 1120, text: '' }))
  await assert.rejects(toAcpContentBlocks([small], () => undefined), /Cannot resolve retained image/)
  for (const [sessionId, image] of [['offloaded', omitted], ['retained', actual]]) {
    const result = await request([{ role: 'user', content: [image] }, user('next')], { sessionId })
    assert.equal(result.at(-1).reason.kind, 'stop')
  }
  assert.equal(obs.loaded, 2)
  const repeated = { role: 'user', content: Array(13).fill({ ...actual, data: 'AQID' }) }
  assert.match(overflow(await request([repeated, user('next')], { sessionId: 'over' })), /13500 tokens/)
  assert.equal(obs.prompts.length, 2, 'the oversized visual history never reached prompt')
})

test('resolved request dimensions stay off the ACP wire and reach live and SQLite admission', async t => {
  const { adapter } = mock(t)
  const ref = { attachmentId: 'fixture', width: 2048, height: 1536, bytes: 123 }
  const input = { type: 'image', attachment: ref }
  const block = (await toAcpContentBlocks([input], async () => ({ data: 'AQID', mimeType: 'image/png' })))[0]
  assert.deepEqual(Reflect.ownKeys(block), ['type', 'data', 'mimeType'])
  const history = { steps: [{ role: 'tool', text: '', images: [block] }] }
  const large = adapter.imageRequestPricing(provider, neon).priceImages([input])[0]
  assert.equal(large.visualTokens, 4195)
  const loaded = admissionTokens([], history, neon)
  assert.ok(loaded >= large.visualTokens && loaded < large.visualTokens + 16)
  const hot = admissionTokens([block], undefined, neon)
  // The standalone bridge has no DSH projection helpers and conservatively
  // prices the entire source. The RC integration test checks exact resizing.
  assert.ok(hot >= 4000 && hot <= loaded)
  const smaller = await toAcpContentBlocks([input], async () => ({ data: 'AQID', width: 640, height: 480 }))
  assert.ok(admissionTokens(smaller, undefined, neon) < 1140)
  assert.equal(adapter.imageRequestPricing(provider, 'claude-sonnet-5-5')
    .priceImages([{ type: 'image', attachment: { ...ref, width: 280, height: 280 } }])[0].visualTokens, 100)
})

test('image bytes never cut a useful tool result; real visual pressure can still require text savings', () => {
  const picture = { type: 'image', attachment: { width: 640, height: 480, bytes: 822_402, attachmentId: 'chart' } }
  const call = { type: 'tool-call', name: 'read', id: 'a', arguments: '{}' }
  const result = { role: 'tool', toolName: 'read', toolCallId: 'a', content: [...text('a'.repeat(28_000)), picture] }
  const options = { provider, model: neon, tools: [read], messages: [
    { role: 'user', content: [picture] }, { role: 'assistant', content: [call] }, result, user('summarize'),
  ] }
  const full = shrinkCompactionToolOutputs(options, { targetTokens: 217_600 })
  assert.equal(full.shrunkCount, 0)
  assert.equal(full.messages, options.messages)
  assert.ok(full.estimatedTokens >= 9240 && full.estimatedTokens < 9500)
  assert.ok(full.totalBytes >= 28000 && full.totalBytes < 28100)
  assert.equal(shrinkCompactionToolOutputs(options, { targetBytes: 30_000 }).shrunkCount, 0)
  const legacy = shrinkCompactionToolOutputs(options, { targetBytes: 30_000, replayBytes: 45_000 })
  assert.equal(legacy.shrunkCount, 1)
  assert.equal(legacy.totalBytes + legacy.bytesSaved, full.totalBytes)
  const cut = shrinkCompactionToolOutputs(options, { targetTokens: 9000 })
  assert.equal(cut.shrunkCount, 1)
  assert.equal(cut.messages[2].toolCallId, call.id)
  assert.equal(cut.messages[2].content[1], picture)
  assert.match(cut.messages[2].content[0].text, /Tool output omitted/)
  assert.equal(cut.estimatedTokens, shrinkCompactionToolOutputs({ ...options, messages: cut.messages }).estimatedTokens)
  assert.equal(result.content[0].text.length, 28_000)
})

for (const [earlierBytes, reject] of [[1_200, false], [30_000, true]]) {
  test(`oversized single step uses SQLite split; aggregate guard ${reject ? 'rejects' : 'accepts'} the rebuilt context`, async t => {
    const { obs, request } = mock(t, { rawBudget: 60_000 })
    const first = user('old '.repeat(earlierBytes / 4))
    const firstTurn = await request([first])
    assert.equal(firstTurn.at(-1).reason.kind, 'stop')
    // The current native boundary is small: resume is initially allowed by
    // aggregate size; the oversized single prompt is what promotes to fresh.
    obs.boundary = { classification: 'full', maxContextTokens: 60_000, estimatedTokensUsed: 100 }
    const outcome = await request([first, assistant(firstTurn), user('x'.repeat(200_000))])
    if (reject) {
      assert.match(overflow(outcome), /local context budget \(54000 tokens\)/)
      assert.equal(obs.prompts.length, 1)
      assert.equal(obs.loaded, 0)
      assert.equal(obs.creates, 1)
    } else {
      assert.equal(outcome.at(-1).reason.kind, 'stop', JSON.stringify(outcome.at(-1).reason))
      assert.equal(obs.prompts.length, 2)
      assert.equal(obs.loaded, 1)
    }
  })
}

test('same-window first switch charges the projected incremental input, not the whole retained transcript', async t => {
  const { obs, request } = mock(t, { rawBudget: 15_000 })
  const first = user('old '.repeat(9_000))
  const firstTurn = await request([first])
  assert.equal(firstTurn.at(-1).reason.kind, 'stop')
  obs.boundary = {
    classification: 'full', maxContextTokens: 15_000, usage: { input: 10, total: 13_450 }, estimatedTokensUsed: 13_420,
  }
  const notice = user(`[model changed: assistant turns above this point were generated by ${neon}; the session continues with ${helium}]`)
  const next = await request([first, assistant(firstTurn), user('hi'), notice], { model: helium })
  assert.equal(next.at(-1).reason.kind, 'stop')
  assert.equal(obs.prompts.length, 2)
  assert.equal(obs.prompts[0].sessionId, obs.prompts[1].sessionId)
  assert.equal(obs.prompts[1].model, helium)
})

test('failed aggregate admission keeps a parked result unsent and cleans its unpublished preview file', async t => {
  const { obs, request, adapter } = mock(t, { rawBudget: 25_000, withTool: true })
  const messages = [user('read')]
  const first = await request(messages)
  assert.equal(first.at(-1).reason.kind, 'tool-calls')
  messages.push(assistant(first), { role: 'tool', toolCallId: assistant(first).content[0].id, toolName: 'read', content: text('r'.repeat(100_000)) })
  obs.boundary = { classification: 'full', maxContextTokens: 25_000, estimatedTokensUsed: 22_400 }
  assert.match(overflow(await request(messages)), /local context budget \(22500 tokens\)/)
  assert.deepEqual(obs.replies, [])
  assert.equal(obs.creates, 1)
  assert.deepEqual(await readdir(adapter.getSessionHost('s').spillDir), [])
})

test('fresh projection does not inherit overhead for a replaced system prompt', async t => {
  const { obs, request } = mock(t, { rawBudget: 15_000 })
  const first = await request([user('earlier')], { system: 'old system' })
  assert.equal(first.at(-1).reason.kind, 'stop')
  obs.boundary = { classification: 'full', maxContextTokens: 15_000, estimatedTokensUsed: 13_000, overheadTokens: 13_000 }
  const result = await request([user('edited; '.repeat(500)), assistant(first), user('new')], { system: 'new system' })
  assert.equal(result.at(-1).reason.kind, 'stop', JSON.stringify(result.at(-1).reason))
  assert.equal(obs.loaded, 1)
})

test('switch notice can legitimately exhaust the same local budget, and a full replay must still fit', async t => {
  const { obs, request } = mock(t, { rawBudget: 25_000, withTool: true })
  const messages = [user('read')]
  const first = await request(messages)
  messages.push(assistant(first), { role: 'tool', toolCallId: assistant(first).content[0].id, toolName: 'read', content: text('r'.repeat(100_000)) })
  const completed = await request(messages)
  assert.equal(completed.at(-1).reason.kind, 'stop')
  obs.boundary = { classification: 'full', maxContextTokens: 25_000, estimatedTokensUsed: 22_479 }
  messages.push(assistant(completed), user('hi'),
    user(`[model changed: assistant turns above this point were generated by ${neon}; the session continues with ${helium}]`))
  assert.match(overflow(await request(messages, { model: helium })), /local context budget \(22500 tokens\)/)
  assert.equal(obs.prompts.length, 1, 'a real aggregate overflow never reaches Helium')
  assert.equal(obs.creates, 1, 'reject before creating a replacement seed')
})
