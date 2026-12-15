import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempDisposableSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { classifyDshFailure } from '../src/acp/agy-bridge-host.mjs'
import { replayPrompt } from '../src/acp/reconcile.mjs'
import { AGY_PROVIDER_ID, DSH_PINNED_VERSION, normalizeConfig } from '../src/config.mjs'
import * as productEngine from '../src/dsh-plugin/compaction.mjs'
import { createAgyLlmAdapter, getCompactionFallbackRoute } from '../src/dsh-plugin/llm-provider.mjs'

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

// Exercise the installed rc.2 waterfall, summarizer, region commit, and JSONL
// replay. Only the two providers and the idle-agent reservation are scripted.
for (const preset of ['agy-native', 'standard', 'third-party']) {
  test(`rc.2 persists each successful summary route independently (${preset})`, { timeout: 20_000 }, async t => {
    if (!cli) return t.skip('Pinned DSH runtime unavailable')
    const host = createRequire(join(cli, 'package.json'))
    assert.equal(host('./package.json').version, DSH_PINNED_VERSION)
    const load = name => import(pathToFileURL(host.resolve(`@deepseek-ai/${name}`)).href)
    const { Context } = await load('cordis')
    const { BlockAssembler, createUserMessage, LlmAdapter, LlmRuntime } = await load('dsh-llm')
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
    const adapter = createAgyLlmAdapter({}, { ctx, enableLiveProbe: false, createHost: () => ({
      async *stream(options) {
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
  })
}
