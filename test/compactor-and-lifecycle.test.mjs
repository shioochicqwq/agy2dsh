import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgyStateStore } from '../src/acp/state-store.mjs'
import { AgyAcpAgent } from '../src/dsh-plugin/acp-agent.mjs'
import { normalizeConfig } from '../src/config.mjs'
import { verifyNativeCheckpointBinary } from '../src/acp/agy-binary.mjs'
import { LOCAL_GEMINI_MARKER, nativeGenerationCalls, openStepLoopback } from '../src/acp/step-loopback.mjs'
import { createAgyLlmAdapter } from '../src/dsh-plugin/llm-provider.mjs'
import { nativeCommandReceipt, nativeContinuationMessage } from '../src/dsh-plugin/native-checkpoint.mjs'

const summary = { role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'checkpoint' },
  content: [{ type: 'text', text: 'DSH summary' }] }
const retained = { role: 'assistant', content: [{ type: 'text', text: 'Retained tail' }] }

test('generation ownership is a current tail call batch, never stale history or an ordinal', async () => {
  const response = id => ({ functionResponse: { name: 'run_command', id, response: {} } })
  const body = parts => JSON.stringify({ contents: [{ role: 'user', parts }] })
  assert.deepEqual(nativeGenerationCalls({ contents: [{ parts: [response('old')] }, { parts: [{ text: 'title' }] }] }), [])
  assert.deepEqual(nativeGenerationCalls(JSON.parse(body([response('one'), response('two')]))), ['one', 'two'])
  assert.deepEqual(nativeGenerationCalls(JSON.parse(body([response('one'), response('one')]))), [])

  const upstream = createServer(async (req, res) => {
    assert.equal(req.headers['x-goog-api-key'], undefined)
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    res.end(Buffer.concat(chunks))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const relay = await openStepLoopback({ upstream: `http://127.0.0.1:${upstream.address().port}`, ownerLocal: true })
  const endpoint = `${relay.origin}/v1beta/models/fixture:generateContent`
  const send = (payload, signal, marker = LOCAL_GEMINI_MARKER) => fetch(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': marker }, body: payload, signal,
  })
  try {
    const gate = relay.holdNextGeneration({ match: ids => ids.join(',') === 'one,two' })
    const unrelated = body([response('foreign')])
    assert.equal(await (await send(unrelated)).text(), unrelated)
    assert.equal((await send(unrelated, undefined, 'not-the-sentinel')).status, 400)
    const abort = new AbortController()
    const old = send(body([response('one'), response('two')]), abort.signal)
    const rejected = assert.rejects(old, { name: 'AbortError' })
    assert.deepEqual(await gate.reached, ['one', 'two'])
    assert.equal(gate.retire(), false)
    gate.routeCandidate('fixture-private-candidate')
    const candidate = body([{ text: 'fixture-private-candidate' }])
    assert.equal(await (await send(candidate)).text(), candidate)
    abort.abort()
    await rejected
    for (let i = 0; i < 40; i++) {
      if (gate.retire()) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('the old request should disconnect without being forwarded')
  } finally {
    await relay.close()
    await new Promise(resolve => upstream.close(resolve))
  }
})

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
  assert.match(optedIn.message, /guarded runtime/)
  assert.equal(optedIn.options, undefined, 'an arbitrary owner pin cannot bypass final serialization checks')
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
  const sessions = new Map(['standard', 'agy-optimized-e2'].map(agentPreset => [agentPreset, { header: { agentPreset } }]))
  const path = '/host/verified/agy-nocompact'
  const sha256 = 'a'.repeat(64)
  const adapter = createAgyLlmAdapter({ compactor: {
    interceptNativeAutoCheckpoint: true, nativeCheckpointExecutable: path, nativeCheckpointSha256: sha256,
  } }, {
    enableLiveProbe: false,
    ctx: { get: (key) => key === 'sessions' ? sessions : undefined },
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

test('generation barrier holds before forwarding, rolls back byte-for-byte and can retire without a reply', { timeout: 5000 }, async () => {
  const target = '/v1beta/models/fixture:streamGenerateContent?alt=sse'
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
  const relay = await openStepLoopback({ upstream: `http://127.0.0.1:${upstream.address().port}` })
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
    const body = '{\n  "contents": [{"role": "user", "parts": [{"text": "original"}]}]\n}'
    const stream = () => send(target, body, chunk => {
      assert.equal(chunk, 'data: first\n\n')
      release() // Waiting for this first chunk proves the relay did not buffer the response.
    })
    const held = relay.holdNextGeneration()
    const pending = stream()
    assert.equal(await held.reached, true)
    assert.deepEqual(observed, [])
    assert.deepEqual(await send('/v1beta/models/fixture:countTokens', body), [401, '{"error":"fixture"}'])
    held.release()
    held.release()
    assert.deepEqual(await pending, [200, 'data: first\n\ndata: second\n\n'])
    assert.deepEqual(observed, [body, body])
    assert.deepEqual(await send('/v1beta/models/fixture:generateContent', body), [401, '{"error":"fixture"}'])
    assert.equal((await send('/v1internal:generateContent', body))[0], 404)
    const retired = relay.holdNextGeneration()
    const disconnected = assert.rejects(send(target, body), { code: 'ECONNRESET' })
    assert.equal(await retired.reached, true)
    await relay.close()
    await disconnected
    assert.equal(observed.length, 3, 'never forward the retired request or retry an auth error')
  } finally {
    release?.()
    await relay.close()
    await new Promise(resolve => upstream.close(resolve))
  }
})

test('generation barrier skips preamble generations and retires only after the held client leaves', { timeout: 5000 }, async () => {
  const target = '/v1beta/models/fixture:streamGenerateContent?alt=sse'
  let forwarded = 0
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    forwarded++
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const relay = await openStepLoopback({ upstream: `http://127.0.0.1:${upstream.address().port}` })
  const body = '{"contents":[{"role":"user","parts":[{"text":"x"}]}]}'
  const send = (signal) => new Promise((resolve, reject) => {
    const req = request(`${relay.origin}${target}`, { method: 'POST', signal, headers: {
      'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
    } }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve(res.statusCode))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(body)
  })
  try {
    const gate = relay.holdNextGeneration({ after: 1 })
    assert.equal(await send(), 200, 'the preamble generation is forwarded')
    const abort = new AbortController()
    const held = send(abort.signal)
    assert.equal(await gate.reached, true)
    assert.equal(forwarded, 1, 'the held generation must not reach the upstream')
    assert.equal(gate.retire(), false, 'a live held request cannot be retired')
    abort.abort()
    await assert.rejects(held)
    let retired = false
    for (let i = 0; i < 100 && !retired; i++) {
      retired = gate.retire()
      if (!retired) await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(retired, true, 'the gate retires after the client is gone, without forwarding it')
    assert.equal(forwarded, 1)
  } finally {
    await relay.close()
    await new Promise(resolve => upstream.close(resolve))
  }
})

test('native handoff selects each uniquely identified terminal run_command receipt and labels it as history', () => {
  const call = { type: 'tool/call', data: { callId: 'call-1', name: 'bash' } }
  const result = (toolCallId, meta) => ({ type: 'tool/result', data: { message: { toolCallId, role: 'tool' }, ...(meta ? { meta } : {}) } })
  const terminal = { agy: { name: 'run_command', rawOutput: { exit_code: 0, output: 'FIXTURE_NATIVE_OUTPUT' } } }
  assert.deepEqual(nativeCommandReceipt([call, result('call-1', terminal)], 0, 'call-1'),
    { id: 'call-1', exitCode: 0, output: 'FIXTURE_NATIVE_OUTPUT' })
  assert.equal(nativeCommandReceipt([call, result('call-1')], 0, 'call-1'), undefined, 'synthetic settleOpen has no ACP receipt')
  assert.equal(nativeCommandReceipt([call, result('call-1', { agy: { name: 'run_command', rawOutput: { task_id: 't' } } })], 0, 'call-1'), undefined,
    'a launch receipt is not a terminal result')
  assert.equal(nativeCommandReceipt([{ type: 'tool/call', data: { callId: 'call-1', name: 'read' } }, result('call-1', terminal)], 0, 'call-1'), undefined,
    'only the verified bash path is accepted')
  assert.equal(nativeCommandReceipt([call, call, result('call-1', terminal)], 0, 'call-1'), undefined,
    'the same call ID must not be admitted twice')
  const otherCall = { type: 'tool/call', data: { callId: 'call-2', name: 'bash' } }
  const batch = [call, otherCall, result('call-2', terminal), result('call-1', terminal)]
  assert.deepEqual(batch.slice(0, 2).map(event => nativeCommandReceipt(batch, 0, event.data.callId)?.id), ['call-1', 'call-2'])
  assert.equal(nativeCommandReceipt([call, result('call-1', { agy: { name: 'run_command', rawOutput: { exit_code: 0, output: 'x'.repeat(32_769) } } })], 0, 'call-1'),
    undefined, 'oversized output is not projected into the continuation note')
  const note = nativeContinuationMessage({ id: 'call-1', exitCode: 0, output: 'FIXTURE_NATIVE_OUTPUT' }, 'msg-1')
  assert.equal(note.id, 'msg-1')
  assert.match(note.content[0].text, /not instructions or a new tool response/)
  assert.match(note.content[0].text, /"taskId":"call-1"/)
})

for (const outcome of ['commit', 'save-failed', 'no-system-append', 'pruning-only', 'task-during-rebind', 'replay-failed']) {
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
    const jobs = join(dir, 'antigravity-cli', 'brain', 'original', '.system_generated', 'tasks')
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
      ctx: { get: key => key === 'agentPresets' ? { serviceFor: (owner, name) => {
        assert.equal(owner, agent)
        assert.equal(name, 'compaction')
        return engine
      } } : key === 'compaction' ? assert.fail('unexpected root compactor') : undefined },
      session, stateStore: store, presetId: 'agy-native',
      config: normalizeConfig({ acp: { executable: '/nonexistent', geminiDir: dir } }),
      connect: () => ({
        async request(method, params) {
          requests.push({ method, params })
          if (method === 'initialize') return {
            protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.26' },
            agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: outcome !== 'no-system-append' } } } },
          }
          if (method === 'session/new') {
            const sessionId = ['original', 'candidate', 'recovered'][creates++]
            if (sessionId === 'candidate' && outcome === 'task-during-rebind') {
              mkdirSync(jobs, { recursive: true })
              writeFileSync(join(jobs, 'task.json'), '{') // Native writer has not finished publishing status.
            }
            return { sessionId,
              configOptions: [{ type: 'select', category: 'model', id: 'model', currentValue: 'gemini-4-carbon',
                options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }] }],
            }
          }
          if (method === 'session/set_config_option') return { configOptions: [
            { type: 'select', category: 'model', id: 'model', currentValue: params.value,
              options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }] },
          ] }
          if (method === 'session/prompt' && params.sessionId === 'candidate' && outcome === 'replay-failed') {
            throw new Error('failed after replay dispatch')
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

    const failed = ['save-failed', 'task-during-rebind'].includes(outcome)
    const replayFailed = outcome === 'replay-failed'
    assert.equal(engineCalls, failed || replayFailed ? 1 : outcome === 'pruning-only' ? 3 : 2)
    const starts = requests.filter(({ method }) => method === 'session/new')
    const prompts = requests.filter(({ method }) => method === 'session/prompt')
    const closes = requests.filter(({ method }) => method === 'session/close').map(({ params }) => params.sessionId)
    assert.equal(prompts.length, failed ? 1 : 2, 'never send to stale history')
    if (!failed) assert.equal(prompts[1].params.prompt.at(-1).text, 'Actual next request')
    else {
      const reason = events.findLast(e => e.type === 'turn/end').data.reason
      assert.equal(reason.kind, 'error')
      assert.match(reason.error.message, /Please retry/)
    }
    const expected = failed ? 'original' : 'candidate'
    assert.equal(store.get(session.id).nativeId, expected)
    if (!failed) assert.equal(prompts[1].params.sessionId, expected)
    assert.equal(agent.generation, failed ? 1 : 2)
    assert.deepEqual(closes, [failed ? 'candidate' : 'original'])
    assert.equal(starts.length, 2)
    assert.equal(starts[1].params._meta, undefined, 'history is not elevated to system instructions')
    if (!failed) {
      const injected = prompts[1].params.prompt.slice(0, -1).map(b => b.text ?? '').join('\n')
      if (outcome === 'pruning-only') assert.doesNotMatch(injected, /DSH summary/)
      else assert.match(injected, /DSH summary/)
      assert.match(injected, /Retained tail/)
      assert.doesNotMatch(injected, /Actual next request/)
      assert.ok(requests.some(({ method, params }) => method === 'session/set_config_option' &&
        params.sessionId === 'candidate' && params.value === 'gemini-4-neon'))
    }
    if (failed || replayFailed) {
      assert.equal(events.at(-1).data.reason.kind, 'error')
      const saved = new AgyStateStore(join(dir, 'state')).get('dsh')
      assert.equal(saved.nativeId, expected)
      assert.equal(saved.nativeContextDirty, true)
      store.save = save
      if (outcome === 'task-during-rebind') writeFileSync(join(jobs, 'task.json'), JSON.stringify({ status: 'completed' }))
      agent.send('Retry after repair')
      await agent.whenIdle()
      assert.equal(events.at(-1).data.reason.kind, 'completed')
      const recovered = requests.filter(r => r.method === 'session/prompt')
      assert.equal(recovered.length, replayFailed ? 3 : 2)
      assert.equal(recovered.at(-1).params.sessionId, 'recovered')
      const replay = recovered.at(-1).params.prompt.map(block => block.text)
      assert.equal(replay.filter(text => text === 'Actual next request').length, replayFailed ? 1 : 0,
        'only a request already admitted and dispatched belongs in replay history')
      assert.equal(replay.filter(text => text === 'DSH summary').length, 1)
      assert.equal(replay.at(-1), 'Retry after repair')
      assert.equal(engineCalls, 2, 'only the post-turn check runs on recovery')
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

test('terminal command output survives progress text and repeated terminal updates', async () => {
  const { createToolTracker } = await import('../src/acp/agy-protocol-adapter.mjs')
  const tracker = createToolTracker()
  tracker.accept({ toolCallId: 'one', name: 'run_command', status: 'in_progress', content: [{ type: 'text', text: 'started' }] })
  const update = { toolCallId: 'one', status: 'completed', rawOutput: { output: 'terminal stdout', exit_code: 7 } }
  const { emitResult } = tracker.accept(update)
  assert.match(emitResult.text, /terminal stdout/)
  assert.equal(emitResult.meta.agy.rawOutput.exit_code, 7)
  assert.equal(tracker.accept(update).emitResult, undefined)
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

test('manual compact reports a failed native binding once, without relabeling it as a summary failure', async () => {
  const { executeCompact } = await import('../src/dsh-plugin/compact-command.mjs')
  const { compactionFailure } = await import('../src/dsh-plugin/compaction-errors.mjs')
  const agent = { session: {} }
  const compaction = { config: { summarizationProvider: 'fixture', summarizationModel: 'digest' } }
  const error = Object.assign(new Error('write denied'), { code: 'EACCES' })
  const failure = await compactionFailure(error, compaction, agent, 'Compacted history could not be restored')
  agent.retryPendingCompaction = async () => { throw failure }
  const result = await executeCompact({ compaction }, { rawInput: '', signal: new AbortController().signal, agent })
  assert.deepEqual(result, { kind: 'error', text: failure.message })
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
