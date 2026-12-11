import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgyStateStore } from '../src/acp/state-store.mjs'
import { AgyAcpAgent } from '../src/dsh-plugin/acp-agent.mjs'
import { normalizeConfig } from '../src/config.mjs'
import { verifyNativeCheckpointBinary } from '../src/acp/agy-binary.mjs'
import { projectStepRequest } from '../src/acp/step-request.mjs'
import { openStepLoopback } from '../src/acp/step-loopback.mjs'
import { committedStepProjection } from '../src/dsh-plugin/native-checkpoint.mjs'
import { createAgyLlmAdapter } from '../src/dsh-plugin/llm-provider.mjs'

const summary = { role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'checkpoint' },
  content: [{ type: 'text', text: 'DSH summary' }] }
const retained = { role: 'assistant', content: [{ type: 'text', text: 'Retained tail' }] }

test('explicit checkpoint copy is digest-pinned, does not replace the original, and leaves E2 alone', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-checkpoint-bin-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const original = join(dir, 'agy')
  const patched = join(dir, 'agy-nocompact')
  const alias = join(dir, 'hard-link-to-agy')
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
  writeFileSync(original, 'baseline', { mode: 0o700 })
  writeFileSync(patched, 'verified test fixture', { mode: 0o700 })
  linkSync(original, alias)
  await assert.rejects(verifyNativeCheckpointBinary({ path: alias, sha256: digest('baseline') }, { executable: original }), /distinct executable/)

  async function launch(presetId, interceptNativeAutoCheckpoint, sha256 = digest('verified test fixture')) {
    const agent = new AgyAcpAgent({
      session: { id: presetId, header: { cwd: dir } },
      stateStore: new AgyStateStore(join(dir, 'state')),
      presetId,
      config: normalizeConfig({ acp: { executable: original, geminiDir: dir }, compactor: {
        interceptNativeAutoCheckpoint, nativeCheckpointExecutable: patched, nativeCheckpointSha256: sha256,
      } }),
      connect: (options) => { throw Object.assign(new Error('mock stopped before spawn'), { options }) },
    })
    return await agent._ensureConnected().catch((error) => error)
  }
  const optedIn = await launch('agy-native', true)
  assert.equal(optedIn.options.executable, patched)
  assert.equal(optedIn.options.extraEnv.AGY_CLI_DISABLE_AUTO_UPDATE, '1')
  const optedOut = await launch('agy-native', false)
  assert.equal(optedOut.options.executable, original)
  assert.equal(optedOut.options.extraEnv.AGY_CLI_DISABLE_AUTO_UPDATE, undefined)
  const frozen = await launch('agy-optimized-e2', true)
  assert.equal(frozen.options.executable, original)
  assert.equal(frozen.options.extraEnv, undefined)
  const rejected = await launch('agy-native', true, digest('different bytes'))
  assert.match(rejected.message, /matching the configured SHA-256/)
  assert.equal(rejected.options, undefined)
})

test('bridge checkpoint selection is restricted to primary session workers', async () => {
  const starts = []
  const path = '/host/verified/agy-nocompact'
  const sha256 = 'a'.repeat(64)
  const adapter = createAgyLlmAdapter({ compactor: {
    interceptNativeAutoCheckpoint: true, nativeCheckpointExecutable: path, nativeCheckpointSha256: sha256,
  } }, {
    enableLiveProbe: false,
    ctx: { get: (key) => key === 'sessions' ? { get: (id) => ({ header: { agentPreset: id } }) } : undefined },
    async startTransport(options) {
      starts.push(options.nativeCheckpointCopy)
      throw new Error('fixture stops before spawn')
    },
  })
  try {
    for (const [sessionId, purpose] of [['standard'], ['standard', 'compaction'], ['agy-optimized-e2']]) {
      for await (const _chunk of adapter.stream({ sessionId, purpose, provider: 'antigravity-acp', model: 'fixture', messages: [] })) {}
    }
    assert.deepEqual(starts, [{ path, sha256 }, undefined, undefined])
  } finally {
    await adapter.disposeAll()
  }
})

test('request seam only substitutes the exact owned prefix with a committed summary', () => {
  const owner = {}
  const target = '/v1internal:streamGenerateContent?alt=sse'
  const prefix = [
    { role: 'user', parts: [{ text: 'old' }] },
    { role: 'model', parts: [{ functionCall: { name: 'old-tool', id: 'a', args: {} }, thoughtSignature: 'opaque' }] },
    { role: 'user', parts: [{ functionResponse: { name: 'old-tool', id: 'a', response: {} } }] },
  ]
  const tail = [
    { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'AQIDBA==' } }] },
    { role: 'model', parts: [{ functionCall: { name: 'current-tool', id: 'b', args: {} } }] },
    { role: 'function', parts: [{ functionResponse: { name: 'current-tool', id: 'b', response: { result: 'kept' } } }] },
  ]
  const contents = [...prefix, ...tail]
  const body = { model: 'fixture', request: { contents, systemInstruction: { parts: [{ text: 'system' }] }, tools: [{}] } }
  const request = { method: 'POST', target, body, owner }
  const projection = { owner, target, model: 'fixture', compactionId: 'checkpoint', prefix: structuredClone(prefix), summary: 'DSH summary' }
  const result = projectStepRequest(request, projection)
  assert.equal(result.model, body.model)
  assert.equal(result.request.systemInstruction, body.request.systemInstruction)
  assert.equal(result.request.tools, body.request.tools)
  assert.equal(body.request.contents, contents)
  assert.deepEqual(result.request.contents, [{ role: 'user', parts: [{ text: 'DSH summary' }] }, ...tail])
  assert.equal(result.request.contents.at(-1), tail.at(-1))
  for (const changed of [
    { owner: {} }, { model: 'different' }, { compactionId: undefined }, { prefix: prefix.slice(0, 2) },
    { prefix: [prefix[0], { ...prefix[1], parts: [{ ...prefix[1].parts[0], thoughtSignature: 'changed' }] }, prefix[2]] },
  ]) assert.equal(projectStepRequest(request, { ...projection, ...changed }), body)
  for (const target of ['https://bad.invalid/v1internal:streamGenerateContent', '/v1internal:countTokens']) {
    assert.equal(projectStepRequest({ ...request, target }, { ...projection, target }), body)
  }
  const direct = '/v1beta/models/fixture:generateContent'
  assert.deepEqual(projectStepRequest({ ...request, target: direct, body: body.request }, { ...projection, target: direct }), result.request)
  const cached = { ...body.request, cachedContent: 'cachedContents/x' }
  assert.equal(projectStepRequest({ ...request, target: direct, body: cached }, { ...projection, target: direct }), cached)
})

test('worker loopback projects only a committed wire prefix and streams status and response bytes unchanged', { timeout: 5000 }, async () => {
  const target = '/v1beta/models/fixture:streamGenerateContent?alt=sse'
  const owner = {}
  const prefix = [{ role: 'user', parts: [{ text: 'old' }] }]
  const tail = [{ role: 'user', parts: [{ text: 'current' }] }]
  const message = { ...summary, content: [{ type: 'text', text: '<checkpoint>' }, ...summary.content] }
  const events = [{ type: 'compaction/summary', data: { compactionId: 'checkpoint', shadowedSeqs: [5] } }]
  const session = { snapshotEvents: () => events, deriveMessages: () => [message, retained] }
  const capture = { owner, session, target, nodes: [5], prefix }
  const observed = []
  let release
  const upstream = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    observed.push(Buffer.concat(chunks).toString())
    if (req.url !== target) return res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"fixture"}')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: first\n\n')
    await new Promise(resolve => { release = resolve })
    res.end('data: second\n\n')
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const relay = await openStepLoopback({ upstream: `http://127.0.0.1:${upstream.address().port}`, owner,
    readProjection: () => committedStepProjection(session, capture) })
  const send = (path, body, first = () => {}) => new Promise((resolve, reject) => {
    const req = request(`${relay.origin}${path}`, { method: 'POST', headers: {
      'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
    } }, res => {
      const chunks = []
      res.on('data', chunk => { if (!chunks.length) first(chunk.toString()); chunks.push(chunk) })
      res.on('end', () => resolve([res.statusCode, Buffer.concat(chunks).toString()]))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(body)
  })
  try {
    const body = JSON.stringify({ contents: [...prefix, ...tail], tools: [] }, null, 2)
    const stream = () => send(target, body, chunk => {
      assert.equal(chunk, 'data: first\n\n')
      release() // Waiting for this first chunk proves the relay did not buffer the response.
    })
    assert.deepEqual(await stream(), [200, 'data: first\n\ndata: second\n\n'])
    assert.equal(observed[0], body, 'a summary record without a successful end does not rewrite')
    events.push({ type: 'compaction/end', data: { compactionId: 'checkpoint' } })
    assert.equal(committedStepProjection(session, { ...capture, nodes: [6] }), undefined)
    assert.deepEqual(await stream(), [200, 'data: first\n\ndata: second\n\n'])
    assert.deepEqual(JSON.parse(observed[1]), { tools: [], contents: [
      { role: 'user', parts: [{ text: '<checkpoint>\nDSH summary' }] }, ...tail,
    ] })
    assert.deepEqual(await send('/v1beta/models/fixture:countTokens', body), [401, '{"error":"fixture"}'])
    assert.equal(observed[2], body)
    assert.deepEqual(await send('/v1beta/models/fixture:generateContent', body), [401, '{"error":"fixture"}'])
    assert.equal(observed[3], body)
    assert.equal((await send('/v1internal:generateContent', body))[0], 404)
    assert.equal(observed.length, 4, 'no alternate destination or auth-error retry')
  } finally {
    release?.()
    await relay.close()
    await new Promise(resolve => upstream.close(resolve))
  }
})

for (const outcome of ['commit', 'save-failed', 'no-system-append', 'pruning-only']) {
  test(`DSH pressure delegation and native checkpoint rebind: ${outcome}`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-compact-'))
    const store = new AgyStateStore(join(dir, 'state'))
    const save = store.save.bind(store)
    store.save = () => {
      if (outcome === 'save-failed' && store.get('dsh')?.nativeId === 'candidate') throw new Error('disk failure')
      return save()
    }
    const events = []
    let messages = []
    let replaceGeneration = 0
    const session = {
      id: 'dsh', header: { cwd: dir },
      surface: { get replaceGeneration() { return replaceGeneration } },
      append(type, data) {
        if (type === 'user/message') messages.push(data)
        const event = { seq: events.length + 1, type, data }
        events.push(event)
        return event
      },
      snapshotEvents: () => events,
      deriveMessages: () => messages,
      requestHeader: () => events.findLast((e) => e.type === 'request/header')?.data.header,
    }
    const requests = []
    let creates = 0
    let engineCalls = 0
    const engine = {
      async compactIfNeeded(agent, trigger, signal) {
        assert.equal(agent.session, session)
        assert.equal(trigger, 'pressure')
        assert.equal(signal.aborted, false)
        assert.ok(['step/end', 'turn/start'].includes(events.at(-1).type))
        assert.equal(session.requestHeader().config.model, 'gemini-4-neon')
        if (engineCalls++ === 0) {
          replaceGeneration++
          messages = outcome === 'pruning-only' ? [retained] : [summary, retained]
          if (outcome !== 'pruning-only') session.append('compaction/end', { compactionId: 'checkpoint' })
        }
      },
    }
    const agent = new AgyAcpAgent({
      ctx: { get: (key) => key === 'compaction' ? engine : undefined },
      session, stateStore: store, presetId: 'agy-native',
      config: normalizeConfig({ acp: { executable: '/nonexistent' } }),
      connect: () => ({
        async request(method, params) {
          requests.push({ method, params })
          if (method === 'initialize') return {
            protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.26' },
            agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: outcome !== 'no-system-append' } } } },
          }
          if (method === 'session/new') return {
            sessionId: creates++ === 0 ? 'original' : 'candidate',
            configOptions: [{ type: 'select', category: 'model', id: 'model', currentValue: 'gemini-4-carbon',
              options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }] }],
          }
          return method === 'session/prompt' ? { stopReason: 'end_turn' } : {}
        },
        async shutdown() {},
        notify() {},
      }),
    })
    t.after(async () => {
      await agent.dispose()
      rmSync(dir, { force: true, recursive: true })
    })
    agent.send('First')
    await agent.whenIdle()
    assert.equal(agent.nativeId, 'original')
    agent.send('Actual next request')
    await agent.whenIdle()

    assert.equal(engineCalls, outcome === 'save-failed' ? 1 : outcome === 'pruning-only' ? 3 : 2)
    const starts = requests.filter(({ method }) => method === 'session/new')
    const prompts = requests.filter(({ method }) => method === 'session/prompt')
    const closes = requests.filter(({ method }) => method === 'session/close').map(({ params }) => params.sessionId)
    assert.equal(prompts.length, outcome === 'save-failed' ? 1 : 2, 'never send to stale history')
    if (outcome !== 'save-failed') assert.equal(prompts[1].params.prompt.at(-1).text, 'Actual next request')
    else {
      const reason = events.findLast(e => e.type === 'turn/end').data.reason
      assert.equal(reason.kind, 'error')
      assert.match(reason.error.message, /Please retry/)
    }
    const expected = outcome === 'save-failed' ? 'original' : 'candidate'
    assert.equal(store.get(session.id).nativeId, expected)
    if (outcome !== 'save-failed') assert.equal(prompts[1].params.sessionId, expected)
    assert.equal(agent.generation, outcome === 'save-failed' ? 1 : 2)
    assert.deepEqual(closes, [outcome === 'save-failed' ? 'candidate' : 'original'])
    assert.equal(starts.length, 2)
    assert.equal(starts[1].params._meta, undefined, 'history is not elevated to system instructions')
    if (outcome !== 'save-failed') {
      const injected = prompts[1].params.prompt.slice(0, -1).map(b => b.text ?? '').join('\n')
      if (outcome === 'pruning-only') assert.doesNotMatch(injected, /DSH summary/)
      else assert.match(injected, /DSH summary/)
      assert.match(injected, /Retained tail/)
      assert.doesNotMatch(injected, /Actual next request/)
      assert.ok(requests.some(({ method, params }) => method === 'session/set_config_option' &&
        params.sessionId === 'candidate' && params.value === 'gemini-4-neon'))
    }
  })
}

test('full ACP tool text and arguments enter the mirror without UI clipping', async () => {
  const { createToolTracker } = await import('../src/acp/agy-protocol-adapter.mjs')
  const tracker = createToolTracker()
  const content = 'a'.repeat(20000) + 'END'
  const { emitCall } = tracker.accept({ toolCallId: 'long', name: 'write_file', status: 'in_progress', rawInput: { path: 'a.txt', content } })
  assert.equal(JSON.parse(emitCall.arguments).content, content)
  const { emitResult } = tracker.accept({ toolCallId: 'long', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: content } }] })
  assert.equal(emitResult.text, content)
})

test('manual compact error displays the actual provider status and summary model', async () => {
  const { executeCompact } = await import('../src/dsh-plugin/compact-command.mjs')
  for (const status of [402, 429]) {
    const error = new Error('summary failed', { cause: Object.assign(new Error('provider failure'), {
      failure: { message: 'provider failure', code: status === 402 ? 'QUOTA' : 'RATE_LIMIT', status }
    }) })
    const agent = { session: { requestHeader: () => ({ config: { provider: 'antigravity-acp', model: 'claude-sonnet-5-5' } }) } }
    const result = await executeCompact({ compaction: { config: { summarizationProvider: 'cpa', summarizationModel: 'gpt-6.2-sol' }, compactNow: async () => { throw error } } }, { rawInput: '', signal: new AbortController().signal, agent })
    assert.equal(result.kind, 'error')
    assert.match(result.text, new RegExp('HTTP ' + status))
    assert.match(result.text, /provider failure/)
    assert.match(result.text, /Please retry.*cpa\/gpt-6\.2-sol$/)
  }
})

test('native checkpoint replay preserves retained images and labels history before the new input', async () => {
  const { nativeReplayPrompt } = await import('../src/dsh-plugin/native-checkpoint.mjs')
  const ref = { attachmentId: 'sha256:fixture', mediaType: 'image/png', bytes: 4, width: 1, height: 1 }
  const history = [summary, { role: 'tool', toolCallId: 'call', isError: false, content: [
    { type: 'text', text: 'original result' }, { type: 'image', attachment: ref },
  ] }]
  const user = { role: 'user', content: [{ type: 'text', text: 'new request' }] }
  const blocks = await nativeReplayPrompt(history, user, async (value) => {
    assert.deepEqual(value, ref)
    return { data: 'AQIDBA==', mimeType: 'image/png' }
  })
  assert.deepEqual(blocks.find(b => b.type === 'image'), { type: 'image', data: 'AQIDBA==', mimeType: 'image/png' })
  assert.match(blocks[0].text, /conversation-checkpoint/)
  assert.equal(blocks.at(-1).text, 'new request')
  await assert.rejects(() => nativeReplayPrompt(history, user, async () => undefined), /Cannot resolve retained image/)
})

test('observed AGY compaction cannot restore an earlier native checkpoint over DSH history', async () => {
  const { planTurn, transcriptDigest } = await import('../src/acp/reconcile.mjs')
  const user = { role: 'user', content: [{ type: 'text', text: 'old request' }] }
  const assistant = { role: 'assistant', content: [{ type: 'text', text: 'old reply' }] }
  const digest = transcriptDigest([user, assistant])
  assistant.source = { replayState: { response: { type: 'antigravityCli', conversationId: 'previous', digest, checkpoint: { steps: 1, generations: 1, executions: 1 } } } }
  const changed = { role: 'assistant', content: [{ type: 'text', text: 'later reply' }], source: { replayState: { response: { type: 'antigravityCli', nativeCompacted: true } } } }
  const messages = [user, assistant, changed, { role: 'user', content: [{ type: 'text', text: 'next' }] }]
  assert.deepEqual(planTurn(messages), { kind: 'fresh', replay: messages })
})

test('default compactor never overwrites an already active engine in its scope', async () => {
  const { apply } = await import('../src/dsh-plugin/compaction.mjs')
  const engine = { compactIfNeeded() {}, compactNow() {}, compactRegion() {} }
  await apply({ get: key => key === 'compaction' ? engine : undefined, plugin: () => assert.fail('unexpected Basic engine mount') })
})
