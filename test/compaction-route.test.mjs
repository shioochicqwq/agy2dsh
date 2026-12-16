import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempDisposableSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { AgyBridgeHost, BRIDGE_AGENT_NAME, classifyDshFailure } from '../src/acp/agy-bridge-host.mjs'
import { planCompactionHandoff, reconcileCompactionMessages, replayPrompt } from '../src/acp/reconcile.mjs'
import { AGY_PROVIDER_ID, DSH_PINNED_VERSION, normalizeConfig } from '../src/config.mjs'
import * as productEngine from '../src/dsh-plugin/compaction.mjs'
import { createAgyLlmAdapter, getCompactionFallbackRoute } from '../src/dsh-plugin/llm-provider.mjs'
import { fixture, hello } from './fixtures/sqlite-seed.mjs'

const cli = process.env.AGY2DSH_DSH_DIR
  ? resolve(process.env.AGY2DSH_DSH_DIR, 'node_modules/@deepseek-ai/dsh')
  : [join(homedir(), `.local/lib/dsh-runtimes/${DSH_PINNED_VERSION}/app`), join(homedir(), `.cache/agy2dsh-dsh-${DSH_PINNED_VERSION}`)]
      .map(dir => join(dir, 'node_modules/@deepseek-ai/dsh')).find(dir => existsSync(join(dir, 'package.json')))
const primary = Object.freeze({ provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' })
const stop = Object.freeze({ type: 'finish', reason: { kind: 'stop' } })
const usage = { inputTokens: 2000, outputTokens: 2 }
function* summary(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'usage', usage }
}

const prompt = text => ({ role: 'user', content: [{ type: 'text', text }] })
const guarded = { type: 'finish', reason: { kind: 'error', failure: { code: 'AGY_PREFIX_TRIM', message: 'prefix rejected' } } }

test('a partial tool selection never borrows omitted arguments or results and must uniquely match the active branch', () => {
  const call = { role: 'assistant', id: 'aa', source: { kind: 'model', ...primary },
    content: [{ type: 'tool-call', name: 'read', id: 'tc', arguments: '{"path":"unselected-path"}' }] }
  const result = { role: 'tool', id: 'bb', toolCallId: 'tc', toolName: 'read', isError: true,
    content: [{ type: 'text', text: 'result error' }] }
  const project = (region, active = [call, result]) => {
    const request = { ...primary, sessionId: 'main', purpose: 'compaction', messages: [...region, prompt('summarize')] }
    return reconcileCompactionMessages(planCompactionHandoff(request, { deriveMessages: () => active }), request)
  }
  const error = project([result])
  assert.deepEqual(error.map(m => m.role), ['assistant', 'user'])
  const item = JSON.parse(error[0].content[0].text.split('\n')[1])
  assert.deepEqual(item, { role: 'tool', toolCallId: 'tc', toolName: 'read', isError: true, content: result.content })
  assert.doesNotMatch(JSON.stringify(error), /unselected-path/)
  const request = project([call])
  assert.deepEqual(request[0].content.map(b => b.type), ['text'])
  assert.match(request[0].content[0].text, /unselected-path/)
  assert.doesNotMatch(JSON.stringify(request), /result error/)
  assert.deepEqual(project([call, result]).slice(0, -1), [call, result])
  for (const active of [[result], [call, call, result], [call, result, result], [result, call], [call, prompt('later'), result],
    [call, { ...result, isError: false }], [call, { ...result, content: [{ type: 'text', text: 'different' }] }]]) {
    assert.throws(() => project([result], active), /settled tool pair/)
  }
  const media = { ...result, content: [{ type: 'image', attachment: { attachmentId: 'image' } }] }
  assert.throws(() => project([media], [call, media]), /attachments/)
  const offload = { ...media, content: [{ ...media.content[0], offloaded: true }] }
  assert.throws(() => project([call, offload]), /offloaded media/)
})

test('a selected range stays pinned across item edits, same-ID replacements and native CAS writes', () => {
  const first = prompt('one')
  const request = { ...primary, sessionId: 's', purpose: 'compaction', messages: [first, prompt('summary')] }
  const session = { seq: 20, surface: { replaceGeneration: 1, contentGeneration: 3, nodes: [3, 8, 9] } }
  const current = { session, nativeState: { revision: 2 } }
  const capture = () => planCompactionHandoff(request, current.session, current.nativeState, () => current)
  const selection = capture()
  first.content[0].text = 'edited'
  assert.equal(selection.messages[0].content[0].text, 'one')
  assert.throws(() => reconcileCompactionMessages(selection, request), { code: 'AGY_STATE_CONFLICT' })
  for (const change of [() => session.seq++, () => session.surface.contentGeneration++,
    () => session.surface.replaceGeneration++, () => current.nativeState.revision++, () => { current.session = { ...session } }]) {
    const selection = capture()
    selection.assertCurrent()
    change()
    assert.throws(selection.assertCurrent, { code: 'AGY_STATE_CONFLICT' })
  }
})

for (const [scenario, code] of [['guard', 'AGY_PREFIX_TRIM'], ['checkpoint', 'AGY_UNVERIFIED_SERIALIZATION'],
  ['during-load', 'AGY_STATE_CONFLICT'], ['during-reply', 'AGY_STATE_CONFLICT']]) {
  test(`an isolated summary fails closed on ${scenario}`, async t => {
    const f = fixture(t)
    const session = { seq: 10 }
    const request = { ...primary, sessionId: 'main', purpose: 'compaction', system: 'Condense these messages.',
      messages: [prompt('selected input'), { role: 'assistant', content: 'previous answer' }] }
    const handoff = planCompactionHandoff(request, session)
    const configOptions = [{ id: 'model', currentValue: primary.model, options: [{ value: primary.model }] }]
    let count = 0
    const host = new AgyBridgeHost({ geminiDir: f.cwd, startTransport: async ({ onUpdate }) => {
      const exit = Promise.withResolvers()
      return { exited: exit.promise, close: () => exit.resolve(0), connection: {
        initialize: async () => hello,
        newSession: async () => ({ sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions }),
        closeSession: async () => ({}),
        loadSession: async ({ sessionId }) => {
          if (scenario === 'during-load') session.seq++
          return { sessionId, configOptions }
        },
        setSessionConfigOption: async () => ({ configOptions }),
        async prompt({ sessionId }) {
          count++
          if (scenario === 'guard') throw Object.assign(new Error('rejected before dispatch'), { code })
          if (scenario === 'checkpoint') onUpdate({ sessionId, update: { sessionUpdate: 'compaction_update' } })
          if (scenario === 'during-reply') session.seq++
          onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'do not commit' } } })
          return { stopReason: 'end_turn' }
        },
      } }
    } })
    try {
      const chunks = await Array.fromAsync(host.stream(request, { cwd: f.cwd, handoff }))
      const end = chunks.at(-1).reason
      assert.equal(end.kind, 'error')
      assert.equal(end.failure.code, code, end.failure.message)
      assert.equal(count, scenario === 'during-load' ? 0 : 1)
    } finally { await host.dispose({ deleteOwned: true }) }
  })
}

test('rc.2 keeps concurrent custom ranges isolated through developer filtering, trim rejection and fallback', async t => {
  if (!cli) return t.skip('Pinned DSH runtime unavailable')
  const host = createRequire(join(cli, 'package.json'))
  const load = name => import(pathToFileURL(host.resolve(`@deepseek-ai/${name}`)).href)
  const { Context } = await load('cordis')
  const { LlmRuntime, LlmAdapter } = await load('dsh-llm')
  const ctx = new Context()
  await using cleanup = new AsyncDisposableStack()
  cleanup.defer(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  const config = normalizeConfig({ compactor: { fallbackProvider: 'other', fallbackModel: 'backup' } })
  const session = { id: 'same', seq: 100, header: { agentPreset: 'agy-native' },
    deriveMessages: () => [prompt('unrelated prefix'), prompt('unselected tail')] }
  const state = { revision: 5 }
  ctx.provide('sessions', { get: () => session })
  ctx.provide('agy2dsh', { config, stateStore: { get: () => state } })
  const requests = [], retries = [], seen = []
  const entered = Promise.withResolvers(), proceed = Promise.withResolvers()
  const adapter = createAgyLlmAdapter({}, { ctx, enableLiveProbe: false, createHost: () => ({
    async *stream(options, { handoff }) {
      assert.equal(handoff.plan.kind, 'fresh')
      const label = options.messages.at(-1).content[0].text
      requests.push(options.messages)
      if (label === 'one') { entered.resolve(); await proceed.promise }
      if (label === 'partial') yield { type: 'text-delta', text: 'partial' }
      if (label === 'conflict') state.revision++
      yield guarded
    },
    async dispose() {},
  }) })
  cleanup.defer(() => adapter.disposeAll())
  const stream = adapter.stream.bind(adapter)
  adapter.stream = options => { seen.push(options.messages); return stream(options) }
  ctx.llm.registerAdapter([AGY_PROVIDER_ID], adapter)
  ctx.llm.registerAdapter(['other'], new class extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id } }
    async *stream(options) {
      retries.push(options.messages)
      if (options.messages.at(-1).content[0].text === 'stale') session.seq++
      yield* summary('summary')
      yield stop
    }
  }())
  const signal = new AbortController().signal
  const run = label => Array.fromAsync(ctx.llm.stream(Object.freeze({ ...primary, sessionId: session.id,
    purpose: 'compaction', signal, messages: [
      prompt(`chosen ${label}`),
      { id: `${label}-update`, role: 'developer', content: [{ type: 'text', text: `update ${label}` }] },
      { role: 'assistant', source: { kind: 'model', ...primary, replayState: { response: 'private signature' } },
        content: [{ type: 'reasoning', text: 'private thoughts' }, { type: 'text', text: 'visible', signature: 'private' }] },
      prompt(label),
    ] })))
  const first = run('one')
  try {
    await Promise.race([entered.promise, first])
    assert.equal(getCompactionFallbackRoute((await run('two')).at(-1)).model, 'backup')
  } finally { proceed.resolve() }
  assert.equal(getCompactionFallbackRoute((await first).at(-1)).model, 'backup')
  assert.deepEqual(seen.map(list => list.length), [3, 3], 'rc.2 filters the selected developer update')
  assert.equal(requests.length, 2)
  assert.equal(retries.length, 2)
  for (const messages of [...requests, ...retries]) {
    const label = messages.at(-1).content[0].text
    assert.equal(messages.length, 4)
    const bodies = messages.map(m => m.content.map(b => b.text).join(''))
    assert.equal(bodies[0], `chosen ${label}`)
    assert.ok(bodies[1].includes(`update ${label}`))
    assert.equal(bodies[2], 'visible')
    assert.doesNotMatch(JSON.stringify(messages), /private|unrelated|unselected/)
  }
  config.compactor.fallbackEnabled = false
  assert.equal((await run('disabled')).at(-1).reason.failure.code, 'AGY_PREFIX_TRIM')
  config.compactor.fallbackEnabled = true
  assert.equal((await run('partial')).at(-1).reason.failure.code, 'AGY_PREFIX_TRIM')
  await assert.rejects(run('conflict'), { code: 'AGY_STATE_CONFLICT' })
  assert.equal(retries.length, 2)
  await assert.rejects(run('stale'), { code: 'AGY_STATE_CONFLICT' })
  assert.equal(retries.length, 3)
  const external = { provider: 'other', model: 'backup', sessionId: session.id, purpose: 'compaction',
    messages: [prompt('partial non-prefix selection')] }
  assert.equal((await Array.fromAsync(ctx.llm.stream(external))).at(-1).reason.kind, 'stop')
  assert.deepEqual(retries.at(-1), external.messages)
  await assert.rejects(Array.fromAsync(ctx.llm.stream({ ...external, messages: [prompt('stale')] })), { code: 'AGY_STATE_CONFLICT' })
  const selectedTool = text => ({ ...external, messages: [
    { role: 'tool', toolCallId: 'one', content: [{ type: 'text', text }] }, prompt('summary'),
  ] })
  const preview = selectedTool("The tool's output was truncated due to being too long")
  assert.throws(() => ctx.llm.stream(preview), /history is incomplete/)
  preview.messages[0].id = 'original'
  state.nativeReferences = [{ type: 'step', previewOnly: true, messageId: 'original', callId: 'one',
    previewSha256: createHash('sha256').update(preview.messages[0].content[0].text).digest('hex') }]
  await Array.fromAsync(ctx.llm.stream(preview))
  assert.deepEqual(retries.at(-1), preview.messages)
  assert.throws(() => ctx.llm.stream(selectedTool('Showing binary file of type image/png')), /history is incomplete/)
  state.historyIncomplete = true
  assert.throws(() => ctx.llm.stream(external), /history is incomplete/)
})

// Exercise the installed rc.2 waterfall, summarizer, region commit, and JSONL
// replay. Only the two providers and the idle-agent reservation are scripted.
for (const preset of ['agy-native', 'standard', 'third-party']) {
  test(`rc.2 persists each successful summary route independently (${preset})`, { timeout: 20_000 }, async t => {
    if (!cli) return t.skip('Pinned DSH runtime unavailable')
    const host = createRequire(join(cli, 'package.json'))
    assert.equal(host('./package.json').version, DSH_PINNED_VERSION)
    const load = name => import(pathToFileURL(host.resolve(`@deepseek-ai/${name}`)).href)
    const { Context } = await load('cordis')
    const { BlockAssembler, createAssistantMessage, createToolResultMessage, createUserMessage, LlmAdapter, LlmRuntime } = await load('dsh-llm')
    const { BasicCompactionEngine } = await load('dsh-compaction-basic')
    using root = mkdtempDisposableSync(join(tmpdir(), 'agy-summary-'))
    await using cleanup = new AsyncDisposableStack()
    const ctx = new Context()
    cleanup.defer(() => ctx.fiber.dispose())
    await ctx.plugin((await load('dsh-session-store')).SessionStore)
    await ctx.plugin(await load('dsh-session-persistence-jsonl'), { root: root.path })
    await ctx.plugin((await load('dsh-session-data-persisted')).PersistedSessionDataService)
    await ctx.plugin((await load('dsh-session-projection')).SessionProjectionRegistry)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin((await load('dsh-token-meter')).TokenMeter)

    const config = normalizeConfig({ compactor: { fallbackProvider: 'first', fallbackModel: 'alpha' } })
    ctx.provide('agy2dsh', { config })
    ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'second', model: 'beta' }) })
    let guard = false
    const adapter = createAgyLlmAdapter({}, { ctx, enableLiveProbe: false, createHost: () => ({
      async *stream(options) {
        if (guard) { yield guarded; return }
        try {
          await replayPrompt(options.messages)
        } catch (error) {
          yield { type: 'finish', reason: { kind: 'error', failure: classifyDshFailure(error) } }
          return
        }
        yield* summary('AGY summary')
        yield stop
      },
      async dispose() {},
    }) })
    cleanup.defer(() => adapter.disposeAll())
    // Model resolution and projections in DSH can detach the adapter's copy.
    const stream = adapter.stream.bind(adapter)
    adapter.stream = options => stream(Object.freeze({ ...options }))
    ctx.llm.registerAdapter([AGY_PROVIDER_ID], adapter)
    const delegated = []
    const entered = Promise.withResolvers(), resume = Promise.withResolvers()
    let hold = true
    // Stall the first terminal response AFTER successful delegation. Both
    // providers reuse `stop`, so a shared route or shared receipt would leak.
    ctx.on('llm/stream', (options, next) => {
      const source = next()
      if (!hold || options.provider !== AGY_PROVIDER_ID) return source
      hold = false
      return (async function* () {
        for await (const chunk of source) {
          if (chunk.type === 'finish') {
            entered.resolve()
            await resume.promise
          }
          yield chunk
        }
      })()
    })
    ctx.llm.registerAdapter(['first', 'second'], new class extends LlmAdapter {
      async resolveModel(provider, id) { return { provider, id, name: id, context: { contextWindow: 32000 } } }
      async *stream(options) {
        delegated.push(options)
        if (options.model !== 'empty') yield* summary(options.model)
        if (options.model === 'throw') throw new Error('provider offline')
        if (options.model === 'missing') return
        if (options.model === 'aborted') yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'cancelled' } } }
        else if (options.model === 'truncated') yield { type: 'finish', reason: { kind: 'max-tokens' } }
        else yield stop
        if (options.model === 'extra') yield stop
      }
    }())

    const scope = ctx.isolate('compaction')
    if (preset === 'agy-native') {
      const entry = process.argv[1]
      try {
        process.argv[1] = join(cli, 'lib/bin.js')
        await scope.plugin(productEngine)
      } finally { process.argv[1] = entry }
    } else if (preset === 'standard') {
      await scope.plugin(BasicCompactionEngine)
    } else {
      // A third-party summarizer can keep a frozen call and use the receipt.
      await scope.plugin(class ExternalEngine extends BasicCompactionEngine {
        async summarize(input, agent, signal) {
          const options = Object.freeze({ ...primary, purpose: 'compaction', messages: input.messages, sessionId: agent.session.id, signal })
          const assembler = new BlockAssembler()
          let finish
          for await (const chunk of this.ctx.llm.stream(options)) {
            assembler.push(chunk)
            if (chunk.type === 'finish') finish = chunk
          }
          if (finish?.reason?.kind !== 'stop') throw new Error('failed summary')
          const summary = assembler.blocks()
          return { summary, rawOutput: summary, llmStreamCall: true, usage: assembler.usage, ...(getCompactionFallbackRoute(finish) ?? primary) }
        }
      })
    }

    async function compact(expected, inTurn = false, signal = new AbortController().signal) {
      const id = randomUUID()
      const data = await ctx.sessionData.create(id, { agentPreset: preset, cwd: root.path })
      try {
        const session = ctx.sessions.prepare(data, { mode: 'create' })
        await data.flush()
        const detach = ctx.sessions.enter(session)
        try {
          ctx.sessions.announce(session)
          if (inTurn) session.append('turn/start', { turn: 1 })
          // Every individual step fits. The combined history reaches 160 KB.
          const history = Array(expected === primary ? 1 : 4).fill('history '.repeat(5000))
          for (const text of [...history, 'retained request']) {
            session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' })
          }
          const agent = { session, options: primary, runMaintenance: fn => fn(new AbortController().signal) }
          const nodes = session.surface.nodes
          const request = inTurn
            ? scope.compaction.compactRegion(nodes[0], nodes.at(-2), agent, signal)
            : scope.compaction.compactNow(agent, signal)
          if (expected) assert.ok(await request)
          else await assert.rejects(request)
          if (inTurn) session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
          await ctx.sessions.flush(session)
        } finally { detach() }
      } finally { await data.close() }
      const restored = await ctx.sessionData.open(id, { mode: 'read' })
      try {
        const events = await restored.readEvents()
        const rows = events.filter(e => e.type === 'compaction/summary')
        const end = events.find(e => e.type === 'compaction/end')
        assert.equal(end?.data.turn, inTurn ? 1 : null)
        assert.equal(rows.length, expected ? 1 : 0)
        if (!expected) return assert.ok(end?.data.error)
        assert.ok(end && !end.data.error)
        const row = rows[0].data
        assert.deepEqual({ provider: row.provider, model: row.model }, expected)
        assert.equal(row.summary[0].text, expected === primary ? 'AGY summary' : expected.model)
        assert.deepEqual(row.rawOutput, row.summary)
        assert.deepEqual(row.usage, usage)
        assert.equal(row.llmStreamCall, true)
      } finally { await restored.close?.() }
    }

    const first = compact({ provider: 'first', model: 'alpha' })
    try {
      await Promise.race([entered.promise, first])
      Object.assign(config.compactor, { fallbackProvider: '', fallbackModel: '' })
      await compact({ provider: 'second', model: 'beta' }, true)
    } finally {
      resume.resolve()
      await first
    }
    assert.equal(delegated.length, 2)
    assert.ok(delegated.every(o => o.sessionId === undefined && o.purpose === 'compaction'))
    config.compactor.fallbackEnabled = false
    await compact(null)
    assert.equal(delegated.length, 2)
    Object.assign(config.compactor, { fallbackEnabled: true, fallbackProvider: 'first' })
    for (const model of ['throw', 'missing', 'aborted', 'empty', 'truncated', 'extra']) {
      config.compactor.fallbackModel = model
      await compact(null, model === 'aborted')
    }
    // Even a clean provider stop cannot commit a cancelled in-turn transaction.
    config.compactor.fallbackModel = 'cancel-during-delivery'
    const controller = new AbortController()
    ctx.on('llm/stream', async function* (options, next) {
      for await (const chunk of next()) {
        if (options.provider === AGY_PROVIDER_ID && options.signal === controller.signal && chunk.type === 'finish') controller.abort()
        yield chunk
      }
    })
    await compact(null, true, controller.signal)
    assert.equal(controller.signal.aborted, true)
    await compact(primary)
    assert.equal(delegated.length, 9)
    guard = true
    config.compactor.fallbackModel = 'guarded'
    await compact({ provider: 'first', model: 'guarded' }, true)
    config.compactor.fallbackEnabled = false
    await compact(null)
    assert.equal(delegated.length, 10)

    // With fallbackEnabled=false and a configured external fallback target, AGY still
    // recovers locally by shrinking oversized tool outputs instead of dead-ending or
    // leaking history to the disabled external fallback route.
    guard = false
    const shrinkId = randomUUID()
    const shrinkData = await ctx.sessionData.create(shrinkId, { agentPreset: preset, cwd: root.path })
    try {
      const session = ctx.sessions.prepare(shrinkData, { mode: 'create' })
      await shrinkData.flush()
      const detach = ctx.sessions.enter(session)
      try {
        ctx.sessions.announce(session)
        session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'inspect logs' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
        session.append('turn/start', { turn: 1 })
        session.append('step/start', { turn: 1, step: 1 })
        const callMsg = createAssistantMessage({
          content: [{ type: 'tool-call', id: 'tc-big', name: 'read', arguments: '{"path":"huge.log"}' }],
          source: { ...primary },
        })
        session.append('assistant/message', { turn: 1, step: 1, message: callMsg, stream: [] }, { surfaceOp: 'append' })
        const callSeq = session.append('tool/call', { turn: 1, step: 1, callId: 'tc-big', name: 'read', arguments: '{"path":"huge.log"}' }).seq
        const toolMsg = createToolResultMessage({
          callId: 'tc-big',
          content: [{ type: 'text', text: 'BIG_LOG_LINE\n'.repeat(13_000) }],
          isError: false,
        })
        session.append('tool/result', { turn: 1, step: 1, message: toolMsg }, { surfaceOp: 'append', sourceEventSeqs: [callSeq] })
        session.append('step/end', { turn: 1, step: 1 })
        session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'retained request' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
        const agent = { session, options: primary, runMaintenance: fn => fn(new AbortController().signal) }
        assert.ok(await scope.compaction.compactNow(agent, new AbortController().signal))
        await ctx.sessions.flush(session)
      } finally { detach() }
    } finally { await shrinkData.close() }
    const restoredShrink = await ctx.sessionData.open(shrinkId, { mode: 'read' })
    try {
      const events = await restoredShrink.readEvents()
      const rows = events.filter(e => e.type === 'compaction/summary')
      assert.equal(rows.length, 1)
      assert.deepEqual({ provider: rows[0].data.provider, model: rows[0].data.model }, primary)
      assert.equal(rows[0].data.summary[0].text, 'AGY summary')
    } finally { await restoredShrink.close?.() }
    assert.equal(delegated.length, 10, 'disabled external fallback must never receive history during pure AGY shrink recovery')
  })
}
