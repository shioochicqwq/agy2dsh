import assert from 'node:assert/strict'
import test from 'node:test'
import { toDshRequest, toGeminiStream } from '../src/acp/gemini-dsh-codec.mjs'

const route = { provider: 'local', model: 'chosen' }
const user = { role: 'user', parts: [{ text: 'run' }] }
const call = (id, args = {}) => ({ functionCall: { id, name: 'run_command', args } })
const result = (id, response) => ({ functionResponse: { id, name: 'run_command', response } })
const model = (...parts) => ({ role: 'model', parts })
const finish = (kind, replayState) => ({ type: 'finish', reason: { kind }, replayState })
const delta = (index, id, argumentsDelta) => ({ type: 'tool-call-delta', index, name: 'run_command', id, argumentsDelta })
const stream = (chunks, options) => Array.fromAsync(toGeminiStream(chunks, options))
const parts = frame => frame.candidates[0].content.parts

test('rc.2 route owns generation controls and Gemini schemas preserve names and literal values', async () => {
  const parameters = {
    type: 'OBJECT', required: ['Type'], properties: {
      type: { type: 'STRING', enum: ['ARRAY', 'MyValue'] },
      Type: { type: 'ARRAY', items: { anyOf: [{ type: 'NUMBER' }, { type: 'BOOLEAN' }] } },
      obj: { type: 'OBJECT', default: { type: 'STRING' } },
    },
  }
  const signal = new AbortController().signal
  const req = await toDshRequest({
    systemInstruction: { parts: [{ text: 'system' }, { text: 'rules' }] }, contents: [user],
    generationConfig: { temperature: 1, maxOutputTokens: 65535, stopSequences: ['stop'] },
    tools: [
      { functionDeclarations: [{ name: 'mcp_Test.read', description: 'read', parametersJsonSchema: parameters }] },
      { function_declarations: [{ name: 'a', parameters: { type: 'OBJECT' } }, { name: 'b' }] },
    ],
  }, { ...route, signal })
  assert.equal(req.signal, signal)
  assert.equal(req.system, 'system\nrules')
  assert.deepEqual(req.messages, [{ role: 'user', content: [{ type: 'text', text: 'run' }] }])
  assert.deepEqual(req.tools.map(t => t.name), ['mcp_Test.read', 'a', 'b'])
  assert.deepEqual(req.tools[0].parameters, {
    type: 'object', required: ['Type'], properties: {
      type: { type: 'string', enum: ['ARRAY', 'MyValue'] },
      Type: { type: 'array', items: { anyOf: [{ type: 'number' }, { type: 'boolean' }] } },
      obj: { type: 'object', default: { type: 'STRING' } },
    },
  })
  assert.equal(parameters.properties.Type.type, 'ARRAY')
  assert.deepEqual(req.tools[2].parameters, { type: 'object', properties: {} })
  for (const k of ['temperature', 'maxTokens', 'stop']) assert.ok(!(k in req))
})

test('AGY 1.5.28 model-role results correlate by id even for parallel same-name calls', async () => {
  const req = await toDshRequest({ contents: [user, model(call('x', { a: 0 }), call('y')),
    model(result('y', { error: 'denied' }), result('x', { output: 'ok', exitCode: 0 }))] }, route)
  assert.deepEqual(req.messages.map(m => m.role), ['user', 'assistant', 'tool', 'tool'])
  const [, assistant, failed, success] = req.messages
  assert.deepEqual(assistant.source, { kind: 'model', ...route })
  assert.deepEqual(assistant.content[0], { type: 'tool-call', id: 'x', name: 'run_command', arguments: '{"a":0}' })
  assert.deepEqual(failed.source, { kind: 'tool', callId: 'y' })
  assert.equal(failed.toolCallId, 'y')
  assert.equal(failed.isError, true)
  assert.equal(failed.content[0].text, 'denied')
  assert.equal(success.toolCallId, 'x')
  assert.deepEqual(JSON.parse(success.content[0].text), { output: 'ok', exitCode: 0 })
  await assert.rejects(toDshRequest({ contents: [model(call('original'), result('unrelated', {}))] }, route), { status: 400 })
})

test('id-less snake_case calls pair with results in order, including mixed user content', async () => {
  const fn = { name: 'f' }
  const body = { contents: [model({ function_call: fn }, { function_call: fn }), { role: 'user', parts: [
    { function_response: { ...fn, response: { result: 'one' } } },
    { function_response: { ...fn, response: { result: 'two' } } }, { text: 'next' },
  ] }] }
  const { messages } = await toDshRequest(body, route)
  assert.deepEqual(messages.map(m => m.role), ['assistant', 'tool', 'tool', 'user'])
  const ids = messages[0].content.map(c => c.id)
  assert.notEqual(ids[0], ids[1])
  assert.deepEqual(messages.slice(1, 3).map(m => m.toolCallId), ids)
})

test('admit images through the host for user and tool results, never pass through bytes or fetch URIs', async () => {
  const image = { inline_data: { mime_type: 'image/png', data: 'YWJj' } }
  const attachment = { attachmentId: 'image1' }
  const attachments = { async admitPromptContent(content) {
    assert.deepEqual(content[1], { type: 'image', data: 'YWJj', mediaType: 'image/png' })
    return [content[0], { type: 'image', attachment }]
  } }
  const body = { contents: [{ role: 'user', parts: [{ text: 'see' }, image] }, model(call('img')),
    model({ functionResponse: { ...result('img', { output: 'ok' }).functionResponse, parts: [image] } })] }
  const { messages } = await toDshRequest(body, { ...route, attachments })
  for (const i of [0, 2]) assert.deepEqual(messages[i].content[1], { type: 'image', attachment })
  await assert.rejects(toDshRequest(body, route), { status: 400 })
  await assert.rejects(toDshRequest({ contents: [{ parts: [{ fileData: { fileUri: 'file:///ignored' } }] }] }, route), { status: 400 })
})

test('text streams once, input excludes cached tokens and output includes reasoning', async () => {
  const usage = { inputTokens: 8, cacheReadTokens: 4, cacheWriteTokens: 3, outputTokens: 7, reasoningTokens: 2 }
  const raw = []
  const frames = await stream([
    { type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: 'ab' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'abc' } },
    { type: 'text-delta', index: 0, text: 'late' },
    { type: 'block-end', index: 1, block: { type: 'text', text: 'd' } },
    { type: 'usage', usage }, finish('stop'), { type: 'text-delta', index: 2, text: 'late' },
  ], { onUsage: u => raw.push(u) })
  assert.deepEqual(frames.flatMap(parts), [{ text: 'ab' }, { text: 'c' }, { text: 'd' }])
  assert.ok(frames.slice(0, -1).every(f => !f.candidates[0].finishReason))
  assert.equal(frames.at(-1).candidates[0].finishReason, 'STOP')
  assert.deepEqual(frames.at(-1).usageMetadata, { promptTokenCount: 15, cachedContentTokenCount: 4,
    candidatesTokenCount: 5, thoughtsTokenCount: 2, totalTokenCount: 22 })
  assert.deepEqual(raw, [usage])
  const exact = { inputTokens: 8, outputTokens: 7, totalTokens: 22 }
  const [terminal] = await stream([{ type: 'usage', usage: exact }, finish('stop')])
  assert.deepEqual(terminal.usageMetadata, { promptTokenCount: 15, candidatesTokenCount: 7, totalTokenCount: 22 })
})

test('parallel deltas, closed calls and opaque reasoning replay round trip only on the original route', async () => {
  const replay = new Map()
  const replayState = { response: { kind: 'opaque' }, blocks: [{ signature: 'private' }, {}, {}, {}] }
  const frames = await stream([
    { type: 'reasoning-delta', index: 3, text: 'consider' },
    { type: 'block-end', index: 3, block: { type: 'reasoning', text: 'consider' } },
    { type: 'text-delta', index: 4, text: 'running' },
    delta(5, 'a', '{"path":'), delta(6, 'b', '{"a":'), delta(5, 'a', '"x"}'),
    { type: 'block-end', index: 6, block: { type: 'tool-call', id: 'b', name: 'run_command', arguments: '{"a":1,"b":2}' } },
    finish('tool-calls', replayState),
  ], { replay, ...route })
  assert.deepEqual(frames.flatMap(parts), [{ thought: true, text: 'consider' }, { text: 'running' },
    call('a', { path: 'x' }), call('b', { a: 1, b: 2 })])
  assert.ok(!JSON.stringify(frames).includes('private'))
  assert.equal(replay.get('a'), replay.get('b'))
  const body = { contents: [user, model({ thought: true, text: 'foreign' }, { text: 'running' },
    call('a', { path: 'x' }), call('b', { b: 2, a: 1 })), model(result('a', {}), result('b', {}))] }
  const follow = async opts => (await toDshRequest(body, { replay, ...route, ...opts })).messages[1]
  const same = await follow()
  assert.deepEqual(same.source.replayState, replayState)
  assert.equal(same.content[0].text, 'consider')
  assert.equal(same.content[3].arguments, '{"a":1,"b":2}')
  for (const opts of [{ provider: 'other' }, { model: 'other' }, { replay: new Map() }]) {
    const other = await follow(opts)
    assert.ok(!other.source.replayState)
    assert.ok(!other.content.some(b => b.type === 'reasoning'))
  }
  body.contents[1].parts[2].functionCall.args.path = 'different'
  assert.ok(!(await follow()).source.replayState)
})

test('max-tokens discards all calls and never emits partial arguments or commits replay', async () => {
  const replay = new Map()
  const frames = await stream([delta(0, 'ok', '{}'), delta(1, 'partial', '{'), finish('max-tokens')], { ...route, replay })
  assert.deepEqual(frames.flatMap(parts), [])
  assert.equal(frames.at(-1).candidates[0].finishReason, 'MAX_TOKENS')
  assert.equal(replay.size, 0)
  for (const args of ['{', 'null', '[]', '"text"']) {
    await assert.rejects(stream([delta(0, 'bad', args), finish('tool-calls')]), { code: 'INVALID_TOOL_ARGUMENTS' })
  }
})

test('a worker Map alone cannot assign a stream to a provider or model', async () => {
  const replay = new Map()
  await toDshRequest({ contents: [user] }, { ...route, replay })
  for (const options of [{}, { provider: route.provider }, { model: route.model }]) {
    await stream([delta(0, 'id', '{}'), finish('tool-calls', { response: {} })], { ...options, replay })
    assert.equal(replay.size, 0)
  }
})

test('provider failure, abort and premature EOF cannot masquerade as STOP', async () => {
  const failure = { code: 'RATE_LIMITED', status: 429, message: 'slow down', providerRetryAfterMs: 100 }
  const iter = toGeminiStream([{ type: 'text-delta', index: 0, text: 'partial' }, delta(1, 'call', '{}'),
    { type: 'finish', reason: { kind: 'error', failure } }])
  assert.equal(parts((await iter.next()).value)[0].text, 'partial')
  await assert.rejects(iter.next(), { code: failure.code, status: 429, message: 'slow down', failure })
  async function* thrown() { throw Object.assign(new Error(failure.message), { code: failure.code, failure }) }
  await assert.rejects(stream(thrown()), { code: failure.code, status: 429, failure })
  await assert.rejects(stream([{ type: 'block-start', index: 0, blockType: 'image' }, finish('stop')]), { code: 'MALFORMED_RESPONSE' })
  await assert.rejects(stream([finish('aborted')]), { name: 'AbortError' })
  await assert.rejects(stream([]), { code: 'STREAM_CLOSED' })
  await assert.rejects(stream([finish('tool-calls')]), { code: 'MALFORMED_RESPONSE' })
  const signal = AbortSignal.abort()
  await assert.rejects(stream([finish('stop')], { signal }), { name: 'AbortError' })
  await assert.rejects(toDshRequest({ contents: [user] }, { signal }), { name: 'AbortError' })
})
