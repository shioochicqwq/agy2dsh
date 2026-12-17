import { randomUUID } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { apply as applyRoot } from '../src/index.mjs'
import { AGY_PROVIDER_ID, normalizeConfig } from '../src/config.mjs'
import { AgyStateStore } from '../src/acp/state-store.mjs'
import { AgyBridgeHost, BRIDGE_AGENT_NAME } from '../src/acp/agy-bridge-host.mjs'
import { createAgyLlmAdapter } from '../src/dsh-plugin/llm-provider.mjs'
import {
  applyOriginalHeadroom,
  createModelCatalog,
  defaultLocalMaxContextTokens,
  ORIGINAL_LOCAL_HEADROOM_RATIO,
} from '../src/dsh-plugin/model-catalog.mjs'
import { AgyAcpAgent } from '../src/dsh-plugin/acp-agent.mjs'
import { planRetention, retentionPlan } from '../src/dsh-plugin/retention.mjs'
import {
  NATIVE_CHECKPOINT_QUESTION,
  NATIVE_CHECKPOINT_QUESTION_ID,
  OPTION_DSH_RECOMPACT,
  OPTION_KEEP_AGY,
  resolveNativeCheckpointDecision,
} from '../src/dsh-plugin/native-checkpoint-policy.mjs'
import { fixture } from './fixtures/sqlite-seed.mjs'

const DSH_MANIFEST = [
  process.env.AGY2DSH_DSH_DIR,
  join(homedir(), '.local/lib/dsh-runtimes/0.3.0-rc.2/app'),
]
  .filter(Boolean)
  .map((root) => join(root, 'node_modules/@deepseek-ai/dsh/package.json'))
  .find(existsSync)

const HELLO = {
  protocolVersion: 1,
  agentInfo: { name: 'Antigravity ACP Server', version: '1.5.28' },
  agentCapabilities: { loadSession: true },
}

const CONFIG_OPTIONS = [{
  id: 'model',
  currentValue: 'gemini-4-neon',
  options: [
    { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
    { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
  ],
}, {
  id: 'thought_level',
  currentValue: 'high',
  options: [
    { value: 'low', name: 'Low' },
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
  ],
}]

function user(text, id = `u-${Math.random().toString(36).slice(2, 8)}`) {
  return { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

function makeScratch(t) {
  const f = fixture(t)
  return { dir: f.cwd, seed: (agent = BRIDGE_AGENT_NAME) => f.seed(agent) }
}

test('prior defaults table, SQLite persistence in stateStore, restart preheat, headroom toggle, and strict per-model isolation', async (t) => {
  const { dir } = makeScratch(t)
  const stateFile = join(dir, 'state.json')

  // 1. Static prior defaults
  assert.equal(defaultLocalMaxContextTokens('gemini-4-neon'), 512_000)
  assert.equal(defaultLocalMaxContextTokens('gemini-4-carbon'), 512_000)
  assert.equal(defaultLocalMaxContextTokens('gemini-4-hydrogen'), 512_000)
  assert.equal(defaultLocalMaxContextTokens('gemini-4-argon'), 512_000)
  assert.equal(defaultLocalMaxContextTokens('claude-opus-4-6'), 200_000)
  assert.equal(defaultLocalMaxContextTokens('claude-sonnet-4-6'), 200_000)
  assert.equal(defaultLocalMaxContextTokens('gemini-3.1-pro'), 256_000)
  assert.equal(defaultLocalMaxContextTokens(''), undefined)
  assert.equal(defaultLocalMaxContextTokens(undefined), undefined)

  // 2. Original mode headroom vs dsh-guarded full window
  assert.equal(applyOriginalHeadroom(512_000, false), Math.floor(512_000 * ORIGINAL_LOCAL_HEADROOM_RATIO))
  assert.equal(applyOriginalHeadroom(200_000, false), Math.floor(200_000 * ORIGINAL_LOCAL_HEADROOM_RATIO))
  assert.equal(applyOriginalHeadroom(512_000, true), 512_000)

  // 3. Persist real SQLite observations in AgyStateStore and preheat on restart
  const store1 = new AgyStateStore(stateFile)
  let changedEvents = 0
  let intercept = false
  const catalog1 = createModelCatalog({
    enabled: false,
    fallback: [],
    readConfig: () => normalizeConfig({ compactor: { interceptNativeAutoCheckpoint: intercept } }),
    load: async () => ({ models: [] }),
    shared: () => ({ stateStore: store1 }),
    changed: () => { changedEvents++ },
  })
  // Cold start uses priors + 90% original headroom
  assert.equal(catalog1.localMaxFor('gemini-4-neon'), 512_000)
  assert.equal(catalog1.effectiveLocalMaxFor('gemini-4-neon'), 460_800)
  assert.equal(catalog1.windowFor('claude-sonnet-4-6', 1_000_000), 180_000)
  assert.equal(catalog1.windowFor('gemini-3.1-pro', 1_048_576), 230_400)

  // Observe server-lowered limit (128k) -> persists immediately and notifies
  catalog1.observeLocalMax('gemini-4-neon', 128_000)
  assert.equal(changedEvents, 1)
  assert.equal(store1.getModelLocalMax('gemini-4-neon'), 128_000)
  assert.equal(catalog1.windowFor('gemini-4-neon', 1_048_576), Math.floor(128_000 * 0.9))
  // Strict per-model isolation: gemini-4-hydrogen keeps its own 512k prior
  assert.equal(catalog1.windowFor('gemini-4-hydrogen', 1_048_576), 460_800)
  // Repeating same value does not spam changed()
  catalog1.observeLocalMax('gemini-4-neon', 128_000)
  assert.equal(changedEvents, 1)
  // Server later expands limit to 512k -> overrides immediately and notifies
  catalog1.observeLocalMax('gemini-4-neon', 512_000)
  assert.equal(changedEvents, 2)
  assert.equal(store1.getModelLocalMax('gemini-4-neon'), 512_000)
  // Observe Claude limit 100k
  catalog1.observeLocalMax('claude-sonnet-4-6', 100_000)
  assert.equal(changedEvents, 3)

  // Toggling to dsh-guarded removes headroom reduction immediately
  intercept = true
  assert.equal(catalog1.windowFor('claude-sonnet-4-6', 1_000_000), 100_000)
  assert.equal(catalog1.windowFor('gemini-4-neon', 1_048_576), 512_000)
  store1.close()

  // Simulate process restart: new AgyStateStore + new ModelCatalog preheats persisted values!
  const store2 = new AgyStateStore(stateFile)
  t.after(() => store2.close())
  const catalog2 = createModelCatalog({
    enabled: false,
    fallback: [],
    readConfig: () => normalizeConfig({ compactor: { interceptNativeAutoCheckpoint: false } }),
    load: async () => ({ models: [] }),
    shared: () => ({ stateStore: store2 }),
    changed: () => {},
  })
  assert.equal(catalog2.observedLocalMaxFor('claude-sonnet-4-6'), 100_000)
  assert.equal(catalog2.observedLocalMaxFor('gemini-4-neon'), 512_000)
  assert.equal(catalog2.windowFor('claude-sonnet-4-6', 1_000_000), 90_000, 'restarted catalog must apply original headroom to persisted SQLite measurement')
  assert.equal(catalog2.observedLocalMaxFor('gemini-4-hydrogen'), undefined)
  assert.equal(catalog2.windowFor('gemini-4-hydrogen', 1_048_576), 460_800)
})

test('llm-provider compaction never falls back to another model sessionHost localMaxContextTokens after model switch', async (t) => {
  const { dir } = makeScratch(t)
  const config = normalizeConfig({
    stateFile: join(dir, 'state.json'),
    compactor: { fallbackEnabled: false },
  })
  const root = applyRoot({}, config)
  t.after(() => root.stateStore.close())
  const compactionSent = []
  const adapter = createAgyLlmAdapter({}, {
    ctx: { get: (k) => (k === 'agy2dsh' ? root : undefined) },
    enableLiveProbe: false,
    createHost: () => ({
      // Simulate a session host that previously ran Claude with a tiny 16k localMaxContextTokens
      localMaxContextTokens: 16_000,
      async *stream(opts) {
        if (opts.purpose === 'compaction') compactionSent.push(opts.messages)
        yield { type: 'text-delta', index: 0, text: 'COMPACT_OK' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      async dispose() {},
    }),
  })
  t.after(() => adapter.disposeAll())

  // Seed sessionHost on claude-sonnet-4-6 with 16k local max
  adapter.observeLocalMax('claude-sonnet-4-6', 16_000)
  await Array.fromAsync(adapter.stream({
    sessionId: 'same-session',
    provider: AGY_PROVIDER_ID,
    model: 'claude-sonnet-4-6',
    messages: [user('seed')],
  }))

  // Now switch the compaction request to gemini-4-neon (unobserved -> 512k prior).
  // A 70 KB tool output (~17.5k tokens) exceeds Claude's 16k limit, so if the
  // old sessionHosts fallback bug were still present it would wrongly shrink it.
  const largeTool = 'KEEP_ME_'.repeat(9_000) // ~72 KB
  const chunks = await Array.fromAsync(adapter.stream({
    sessionId: 'same-session',
    provider: AGY_PROVIDER_ID,
    model: 'gemini-4-neon',
    purpose: 'compaction',
    messages: [
      user('inspect'),
      { role: 'assistant', content: [{ type: 'tool-call', id: 'tc1', name: 'read', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'tc1', toolName: 'read', content: [{ type: 'text', text: largeTool }] },
      user('Summarize'),
    ],
  }))
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(compactionSent.length, 1)
  assert.equal(
    compactionSent[0].find((m) => m.role === 'tool').content[0].text,
    largeTool,
    'gemini-4-neon compaction must NOT inherit claude-sonnet-4-6 localMaxContextTokens from sessionHosts',
  )
})

test('original mode applies 90% headroom to AgyBridgeHost pre-dispatch localBudget and AGY Native retentionPlan', async (t) => {
  const { dir, seed } = makeScratch(t)

  // 1. AgyBridgeHost: with maxContextTokens=20_000, original mode enforces 18_000 headroom
  //    while dsh-guarded allows up to 20_000.
  const makeHost = (intercept) => new AgyBridgeHost({
    geminiDir: dir,
    interceptNativeAutoCheckpoint: intercept,
    resolveLocalMaxContextTokens: () => 20_000,
    startTransport: async ({ onUpdate }) => {
      const exit = Promise.withResolvers()
      return {
        exited: exit.promise,
        close: () => exit.resolve(0),
        mcpChannelMode: 'unified',
        connection: {
          initialize: async () => HELLO,
          newSession: async () => ({ sessionId: seed(), configOptions: CONFIG_OPTIONS }),
          closeSession: async () => ({}),
          loadSession: async ({ sessionId }) => ({ sessionId, configOptions: CONFIG_OPTIONS }),
          setSessionConfigOption: async () => ({ configOptions: CONFIG_OPTIONS }),
          prompt: async ({ sessionId }) => {
            onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } })
            return { stopReason: 'end_turn' }
          },
        },
      }
    },
  })

  // Two messages totaling ~18,500 tokens (~74 KB, each <= 48 KB step limit) ->
  // above original headroom (18,000), below guarded limit (20,000).
  const history = [
    user('A'.repeat(37_000), 'u-half-1'),
    { id: 'a-half-1', role: 'assistant', source: { kind: 'model', provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' }, content: [{ type: 'text', text: 'ok' }] },
    user('B'.repeat(37_000), 'u-half-2'),
  ]
  const origHost = makeHost(false)
  t.after(() => origHost.dispose({ deleteOwned: true }))
  const origChunks = await Array.fromAsync(origHost.stream({
    provider: AGY_PROVIDER_ID,
    model: 'gemini-4-neon',
    messages: history,
  }, { cwd: dir }))
  assert.equal(origChunks.at(-1).reason.kind, 'error')
  assert.equal(origChunks.at(-1).reason.failure.code, 'AGY_PREFIX_TRIM', 'original mode must trigger pre-dispatch budget rejection at 90% headroom (mapped to CONTEXT_WINDOW_EXCEEDED by LlmAdapter)')

  const guardedHost = makeHost(true)
  t.after(() => guardedHost.dispose({ deleteOwned: true }))
  const guardedChunks = await Array.fromAsync(guardedHost.stream({
    provider: AGY_PROVIDER_ID,
    model: 'gemini-4-neon',
    messages: history,
  }, { cwd: dir }))
  assert.equal(guardedChunks.at(-1).reason.kind, 'stop', `dsh-guarded mode retains full 100% localBudget: ${JSON.stringify(guardedChunks.at(-1))}`)

  // 2. AGY Native retentionPlan: original mode uses prior/observed localMax * 0.90
  //    and enables proactive compaction before hitting raw AGY localMax.
  const store = new AgyStateStore(join(dir, 'native-retention.json'))
  t.after(() => store.close())
  store.setModelLocalMax('claude-sonnet-4-6', 20_000)
  const observedEvents = []
  const makeAgent = (intercept) => ({
    nativeId: 'conv-1',
    binding: { provider: AGY_PROVIDER_ID, model: 'claude-sonnet-4-6' },
    config: normalizeConfig({ compactor: { interceptNativeAutoCheckpoint: intercept } }),
    stateStore: store,
    session: {
      deriveMessages: () => [user('A'.repeat(74_000))], // ~18,500 tokens
      requestHeader: () => ({ config: { provider: AGY_PROVIDER_ID, model: 'claude-sonnet-4-6' } }),
      surface: { replaceGeneration: 1, contentGeneration: 1, nodes: [1] },
    },
    _hardBlocked: () => intercept === true,
    _readNativeBoundary: () => ({
      classification: 'full',
      maxContextTokens: 20_000,
      usage: { input: 18_500, output: 0, cacheRead: 0, total: 18_500 },
      overheadTokens: 0,
    }),
    _compactionEngine: () => ({ config: { thresholdRatio: 0.95 } }),
    _surfaceVersion: () => '1/1/1/1',
    _assertSurface: () => {},
    _matchesAcceptedCheckpoint: () => false,
    _service: (key) => {
      if (key === 'agy2dsh') {
        return {
          observeLocalMax: (m, v) => observedEvents.push([m, v]),
          localMaxFor: (m) => store.getModelLocalMax(m),
        }
      }
      if (key === 'llm') return { resolveModelInfo: async () => ({ context: { contextWindow: 1_000_000 } }) }
      return undefined
    },
  })

  const origPlan = await retentionPlan(
    makeAgent(false),
    { selectedModel: { provider: AGY_PROVIDER_ID, model: 'claude-sonnet-4-6' } },
    new AbortController().signal,
  )
  assert.equal(origPlan.local, 18_000, 'original mode retentionPlan must apply 90% headroom')
  assert.equal(origPlan.needsSummary, true, 'original mode must proactively trigger DSH compaction before raw 20k limit')
  assert.deepEqual(observedEvents, [['claude-sonnet-4-6', 20_000]])

  const guardedPlan = await retentionPlan(
    makeAgent(true),
    { selectedModel: { provider: AGY_PROVIDER_ID, model: 'claude-sonnet-4-6' } },
    new AbortController().signal,
  )
  assert.equal(guardedPlan.local, 20_000)
  assert.equal(guardedPlan.needsSummary, false)
})

test('real DSH 0.3.0-rc.2 native approval prompt (ask), dsh-recompact, keep-agy boundary alignment, and headless fallback on ReactLoopAgent + BasicCompactionEngine', { skip: !DSH_MANIFEST }, async (t) => {
  const hostReq = createRequire(DSH_MANIFEST)
  const load = (mod) => import(pathToFileURL(hostReq.resolve(`@deepseek-ai/${mod}`)).href)
  const { Context } = await load('cordis')
  const { PersistedSessionDataService } = await load('dsh-session-data-persisted')
  const dshSessionStore = await load('dsh-session-store')
  const dshSessionProj = await load('dsh-session-projection')
  const { LlmRuntime } = await load('dsh-llm')
  const dshSystemPrompt = await load('dsh-system-prompt')
  const dshTools = await load('dsh-tools')
  const dshToolRegistryNative = await load('dsh-tool-registry-native')
  const { AgentRegistry } = await load('dsh-agent')
  const dshAgentLoop = await load('dsh-agent-loop')
  const { TokenMeter } = await load('dsh-token-meter')
  const { ApprovalService, setApprovalPolicy } = await load('dsh-user-approval')
  const { UserQuestionService } = await load('dsh-user-questions')
  const { BasicCompactionEngine } = await load('dsh-compaction-basic')
  const SessionStore = dshSessionStore.SessionStore || dshSessionStore.default
  const SessionProjections = dshSessionProj.SessionProjectionRegistry || dshSessionProj.default
  const SystemPrompt = dshSystemPrompt.SystemPrompt || dshSystemPrompt.default
  const ToolService = dshTools.ToolService || dshTools.default
  const AgentLoop = dshAgentLoop.AgentLoop || dshAgentLoop.default

  async function runScenario({ policy, answerLabel, connectUi = true, approvalPolicy = 'ask' }) {
    const { dir, seed } = makeScratch(t)
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjections)
    await ctx.plugin(SessionStore)
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolService)
    await ctx.plugin(dshToolRegistryNative)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(ApprovalService, { policy: approvalPolicy })
    await ctx.plugin(UserQuestionService)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(BasicCompactionEngine, {
      auto: true,
      thresholdRatio: 0.9,
      retainTokens: 1,
      maxOverflowRetries: 2,
    })

    const askedRequests = []
    if (connectUi) {
      ctx.on('user-questions/request', async (req) => {
        askedRequests.push(req)
        return {
          answers: [{
            id: req.questions[0].id,
            selected: [answerLabel],
          }],
        }
      }, { global: true })
    }

    const config = normalizeConfig({
      stateFile: join(dir, 'state.json'),
      compactor: {
        interceptNativeAutoCheckpoint: false,
        nativeCheckpointPolicy: policy,
        fallbackEnabled: false,
      },
    })
    const root = applyRoot(ctx, config)
    t.after(() => root.stateStore.close())

    let promptCalls = 0
    let loadCalls = 0
    let newSessionCalls = 0
    let injectedCheckpoint = false
    const promptSessionIds = []
    let currentCheckpointByConv = new Map()

    const adapter = createAgyLlmAdapter(config, {
      ctx,
      enableLiveProbe: false,
      hostOptions: {
        geminiDir: dir,
        readBoundary: ({ nativeId }) => {
          const cp = currentCheckpointByConv.get(nativeId)
          if (cp) {
            return {
              generation: cp.generation,
              classification: 'checkpoint',
              checkpointIndex: cp.checkpointIndex,
              startStepIndex: cp.startStepIndex,
              maxContextTokens: 200_000,
              usage: { input: 1_200, output: 100, cacheRead: 0, total: 1_300 },
            }
          }
          return {
            generation: 0,
            classification: 'full',
            checkpointIndex: -1,
            startStepIndex: 0,
            maxContextTokens: 200_000,
            usage: { input: 800, output: 80, cacheRead: 0, total: 880 },
          }
        },
        startTransport: async ({ onUpdate }) => {
          const exit = Promise.withResolvers()
          return {
            exited: exit.promise,
            close: () => exit.resolve(0),
            mcpChannelMode: 'unified',
            connection: {
              initialize: async () => HELLO,
              newSession: async () => {
                newSessionCalls++
                return { sessionId: seed(), configOptions: CONFIG_OPTIONS }
              },
              closeSession: async () => ({}),
              loadSession: async ({ sessionId }) => {
                loadCalls++
                return { sessionId, configOptions: CONFIG_OPTIONS }
              },
              setSessionConfigOption: async () => ({ configOptions: CONFIG_OPTIONS }),
              prompt: async ({ sessionId, prompt }) => {
                promptCalls++
                promptSessionIds.push(sessionId)
                const text = prompt.map((b) => b.text ?? '').join('\n')
                if (text.includes('Summarize') || text.includes('summary') || text.includes('compact')) {
                  onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DSH_SUMMARY_OF_FULL_HISTORY' } } })
                  return { stopReason: 'end_turn' }
                }
                // On turn 2's first prompt, simulate an AGY native auto-checkpoint leak!
                if (text.includes('TURN_TWO_TRIGGER')) {
                  if (!injectedCheckpoint) {
                    injectedCheckpoint = true
                    currentCheckpointByConv.set(sessionId, { generation: 2, checkpointIndex: 0, startStepIndex: 4 })
                    onUpdate({ sessionId, update: { sessionUpdate: 'compaction_update' } })
                    onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY_CHECKPOINT_REPLY' } } })
                    return { stopReason: 'end_turn' }
                  }
                  onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AFTER_DSH_RECOMPACT_REPLY' } } })
                  return { stopReason: 'end_turn' }
                }
                onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `REPLY_FOR_${text.slice(0, 20)}` } } })
                return { stopReason: 'end_turn' }
              },
            },
          }
        },
      },
    })
    t.after(() => adapter.disposeAll())
    ctx.llm.registerAdapter([AGY_PROVIDER_ID], adapter)

    const { agent, dispose } = await ctx.agents.create({
      sessionId: `sess_${randomUUID()}`,
      meta: { cwd: dir },
      agentOptions: { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' },
    })
    const session = agent.session
    if (approvalPolicy === 'never') setApprovalPolicy(session, 'never')
    t.after(() => dispose())

    // Turn 1: establish initial history on hot conversation
    agent.send(user('TURN_ONE_CONTEXT_HISTORY ' + 'detailed-project-context '.repeat(120)), 'next-turn', true)
    await agent.whenIdle()
    const afterTurn1LoadCalls = loadCalls
    // Turn 2: AGY native auto-checkpoint triggers
    agent.send(user('TURN_TWO_TRIGGER'), 'next-turn', true)
    await agent.whenIdle()
    const afterTurn2Events = session.snapshotEvents()
    const afterTurn2LoadCalls = loadCalls

    // Turn 3: verify next turn behavior (for keep-agy, MUST stay hot with 0 rebuild & 0 second prompt!)
    agent.send(user('TURN_THREE_FOLLOWUP'), 'next-turn', true)
    await agent.whenIdle()

    return {
      session,
      askedRequests,
      afterTurn1LoadCalls,
      afterTurn2Events,
      afterTurn2LoadCalls,
      finalEvents: session.snapshotEvents(),
      promptCalls,
      loadCalls,
      newSessionCalls,
      promptSessionIds,
      state: root.stateStore.get(session.id),
    }
  }

  // 1. policy = 'ask' -> user selects '使用 DSH 重新压缩'
  const askRecompact = await runScenario({ policy: 'ask', answerLabel: OPTION_DSH_RECOMPACT })
  assert.equal(askRecompact.askedRequests.length, 1, `ask policy must open DSH native prompt once; prompts=${askRecompact.promptCalls} loads=${askRecompact.loadCalls} events=${JSON.stringify(askRecompact.afterTurn2Events.filter(e => e.type === 'turn/end' || e.type === 'compaction/end'))}`)
  const q1 = askRecompact.askedRequests[0].questions[0]
  assert.equal(q1.id, NATIVE_CHECKPOINT_QUESTION_ID)
  assert.equal(q1.question, NATIVE_CHECKPOINT_QUESTION)
  assert.deepEqual(q1.options.map((o) => o.label), [OPTION_DSH_RECOMPACT, OPTION_KEEP_AGY])
  assert.equal(q1.intent?.kind, 'approval')
  assert.ok(
    askRecompact.afterTurn2Events.some((e) => e.type === 'compaction/end' && !e.data.error),
    `selecting DSH re-compact must run real DSH BasicCompactionEngine over full original history; events=${JSON.stringify(askRecompact.afterTurn2Events.filter(e => e.type === 'compaction/start' || e.type === 'compaction/end' || e.type === 'turn/end'))}`,
  )
  const recompactAssistants = askRecompact.afterTurn2Events.filter((e) => e.type === 'assistant/message')
  assert.equal(recompactAssistants.length, 2, 'Turn 1 and rebuilt Turn 2 must both commit cleanly')
  assert.equal(
    recompactAssistants.some((e) => e.data.message.content.some((b) => b.text === 'AGY_CHECKPOINT_REPLY')),
    false,
    'truncated AGY checkpoint reply must NEVER be committed as assistant/message when user chooses DSH re-compact',
  )
  const turn1Conv = recompactAssistants[0].data.message.source?.replayState?.response?.conversationId
  const turn2Conv = recompactAssistants[1].data.message.source?.replayState?.response?.conversationId
  assert.ok(turn1Conv && turn2Conv && turn1Conv !== turn2Conv, 'DSH re-compact must discard the old AGY conversation and rebuild a distinct SQLite conversation')
  assert.ok(
    askRecompact.afterTurn2Events.some((e) => e.type === 'turn/end' && e.data.turn === 2 && e.data.reason?.kind === 'completed'),
    'Turn 2 must complete cleanly after DSH re-compact + SQLite rebuild',
  )
  assert.ok(askRecompact.afterTurn2LoadCalls > askRecompact.afterTurn1LoadCalls, 'DSH re-compact must import rebuilt SQLite session')

  // 2. policy = 'ask' -> user selects '沿用本次 AGY 检查点'
  const askKeep = await runScenario({ policy: 'ask', answerLabel: OPTION_KEEP_AGY })
  assert.equal(askKeep.askedRequests.length, 1, 'ask policy must prompt once for the checkpoint, NOT again on Turn 3')
  assert.equal(
    askKeep.finalEvents.some((e) => e.type === 'compaction/end'),
    false,
    'selecting keep-agy must NOT run DSH compaction',
  )
  assert.equal(askKeep.loadCalls, askKeep.afterTurn1LoadCalls, 'selecting keep-agy must continue hot session on Turn 2/3 with ZERO SQLite rebuilds')
  assert.equal(new Set(askKeep.promptSessionIds).size, 1, 'all 3 turns stay on the same hot AGY conversationId')
  assert.equal(askKeep.state?.bridgeAcceptedCheckpoint?.checkpointIndex, 0)
  assert.equal(askKeep.state?.bridgeAcceptedCheckpoint?.startStepIndex, 4)

  // 3. policy = 'dsh-recompact' -> no prompt, automatic DSH re-compaction + SQLite rebuild
  const autoRecompact = await runScenario({ policy: 'dsh-recompact', answerLabel: OPTION_KEEP_AGY })
  assert.equal(autoRecompact.askedRequests.length, 0, 'dsh-recompact policy must not prompt')
  assert.ok(autoRecompact.afterTurn2Events.some((e) => e.type === 'compaction/end' && !e.data.error))
  assert.ok(autoRecompact.afterTurn2LoadCalls > autoRecompact.afterTurn1LoadCalls)

  // 4. policy = 'keep-agy' -> no prompt, continues hot session & aligns boundary
  const autoKeep = await runScenario({ policy: 'keep-agy', answerLabel: OPTION_DSH_RECOMPACT })
  assert.equal(autoKeep.askedRequests.length, 0, 'keep-agy policy must not prompt')
  assert.equal(autoKeep.loadCalls, autoKeep.afterTurn1LoadCalls)
  assert.equal(new Set(autoKeep.promptSessionIds).size, 1)

  // 5. policy = 'ask' with NO connected interactive UI (headless / scheduled / RCM) -> auto-fallback to dsh-recompact without hanging
  const headlessFallback = await runScenario({ policy: 'ask', connectUi: false })
  assert.equal(headlessFallback.askedRequests.length, 0)
  assert.ok(
    headlessFallback.afterTurn2Events.some((e) => e.type === 'compaction/end' && !e.data.error),
    'missing interactive frontend must auto-fallback to dsh-recompact without hanging',
  )
  assert.ok(headlessFallback.afterTurn2LoadCalls > headlessFallback.afterTurn1LoadCalls)

  // 6. policy = 'ask' with approvalPolicy = 'never' (unattended) -> auto-fallback to dsh-recompact without prompting
  const neverApprovalFallback = await runScenario({ policy: 'ask', connectUi: true, answerLabel: OPTION_KEEP_AGY, approvalPolicy: 'never' })
  assert.equal(neverApprovalFallback.askedRequests.length, 0, 'approval policy never must skip prompt and fallback to dsh-recompact')
  assert.ok(neverApprovalFallback.afterTurn2Events.some((e) => e.type === 'compaction/end' && !e.data.error))
})

test('resolveNativeCheckpointDecision falls back to dsh-recompact for subagent origin', async () => {
  let called = 0
  const decision = await resolveNativeCheckpointDecision({
    policy: 'ask',
    ctx: { get: (k) => (k === 'userQuestions' ? { ask: async () => { called++; return { answers: [] } } } : undefined) },
    session: { id: 'sub-1', header: { origin: 'subagent' } },
    agent: { id: 'sub-1', session: { id: 'sub-1', header: { origin: 'subagent' } } },
  })
  assert.equal(decision, 'dsh-recompact')
  assert.equal(called, 0)
})

test('AGY Native (AgyAcpAgent) honors nativeCheckpointPolicy keep-agy without rebuilding on next turn and re-compacts on dsh-recompact', async (t) => {
  for (const mode of ['ask-keep', 'ask-recompact', 'ask-headless']) {
    const { dir, seed } = makeScratch(t)
    const store = new AgyStateStore(join(dir, `native-${mode}.json`))
    t.after(() => store.close())

    let events = []
    let messages = []
    let surfaceNodes = []
    let replaceGeneration = 0
    const session = {
      id: `native-sess-${mode}`,
      header: { cwd: dir, agentPreset: 'agy-native' },
      surface: {
        get replaceGeneration() { return replaceGeneration },
        contentGeneration: 1,
        get nodes() { return surfaceNodes },
      },
      append(type, data, opts) {
        const seq = events.length + 1
        events.push({ seq, type, data })
        if (opts?.surfaceOp === 'append') surfaceNodes.push(seq)
        if (type === 'user/message') messages.push(data)
        if (type === 'assistant/message') messages.push(data.message)
        return { seq }
      },
      snapshotEvents: () => events,
      deriveMessages: () => [...messages],
      requestHeader: () => ({ config: { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' } }),
    }

    const asked = []
    let compactionTriggers = []
    const compactionEngine = {
      config: { auto: true, thresholdRatio: 0.9 },
      async compactIfNeeded(_agent, trigger) {
        compactionTriggers.push(trigger)
        replaceGeneration++
        return { compactionId: `cmp-${compactionTriggers.length}` }
      },
    }
    const agentsMap = new Map()
    const ctx = {
      get(key) {
        if (key === 'compaction') return compactionEngine
        if (key === 'sessions') return { flush: async () => {} }
        if (key === 'agents') return agentsMap
        if (key === 'userQuestions') {
          if (mode === 'ask-headless') return undefined
          return {
            async ask(req) {
              asked.push(req)
              const choice = mode === 'ask-keep' ? OPTION_KEEP_AGY : OPTION_DSH_RECOMPACT
              return { answers: [{ id: req.questions[0].id, selected: [choice] }] }
            },
          }
        }
        return undefined
      },
    }

    let promptCount = 0
    let newSessionCount = 0
    let loadSessionCount = 0
    const activeNativeId = seed('agy-native')
    let checkpointTriggered = false
    const connect = ({ onUpdate }) => ({
      async request(method, params) {
        if (method === 'initialize') return HELLO
        if (method === 'session/new') {
          newSessionCount++
          return { sessionId: newSessionCount === 1 ? activeNativeId : seed('agy-native'), configOptions: CONFIG_OPTIONS }
        }
        if (method === 'session/load') {
          loadSessionCount++
          return { sessionId: params.sessionId, configOptions: CONFIG_OPTIONS }
        }
        if (method === 'session/set_config_option') return { configOptions: CONFIG_OPTIONS }
        if (method === 'session/close') return {}
        if (method === 'session/prompt') {
          promptCount++
          if (promptCount === 1) {
            checkpointTriggered = true
            onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'compaction_update' } })
          }
          onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `NATIVE_OK_${promptCount}` } } })
          return { stopReason: 'end_turn' }
        }
        return {}
      },
      notify() {},
      async shutdown() {},
      close() {},
    })

    const config = normalizeConfig({
      acp: { executable: process.execPath, geminiDir: dir, nativeInvocationHooks: false },
      compactor: {
        interceptNativeAutoCheckpoint: false,
        nativeCheckpointPolicy: 'ask',
      },
    })
    const agent = new AgyAcpAgent({
      ctx,
      agentCtx: ctx,
      session,
      config,
      stateStore: store,
      presetId: 'agy-native',
      connect,
      readBoundary: () => checkpointTriggered
        ? {
            classification: 'checkpoint',
            checkpointIndex: 0,
            startStepIndex: 3,
            generation: 1,
            maxContextTokens: 200_000,
            usage: { input: 1_500, output: 100, cacheRead: 0, total: 1_600 },
          }
        : {
            classification: 'full',
            checkpointIndex: -1,
            startStepIndex: 0,
            generation: 0,
            maxContextTokens: 200_000,
            usage: { input: 1_000, output: 100, cacheRead: 0, total: 1_100 },
          },
    })
    agentsMap.set(session.id, agent)
    t.after(() => agent.dispose())

    // Turn 1 triggers AGY native auto-checkpoint
    agent.send(user('FIRST_NATIVE_TURN'))
    await agent.whenIdle()

    if (mode === 'ask-keep') {
      assert.equal(asked.length, 1, `unexpected turn end: ${JSON.stringify(events.at(-1))}`)
      assert.equal(asked[0].questions[0].question, NATIVE_CHECKPOINT_QUESTION)
      assert.equal(compactionTriggers.length, 0, 'keep-agy must not run DSH compaction')
      assert.equal(agent.nativeContextDirty, false)
      assert.equal(agent.acceptedNativeCheckpoint?.conversationId, activeNativeId)
      assert.equal(agent.acceptedNativeCheckpoint?.checkpointIndex, 0)

      // Verify planRetention respects acceptedCheckpoint even when DSH history is huge
      const retPlan = planRetention({
        boundary: { classification: 'checkpoint', checkpointIndex: 0, startStepIndex: 3, usage: { total: 1_600 } },
        contextWindow: 1_000_000,
        localMax: 180_000,
        output: 4_000,
        policy: { thresholdRatio: 0.8 },
        history: 250_000, // pre-checkpoint DSH history exceeds localMax
        pending: 100,
        delta: 0,
        acceptedCheckpoint: true,
      })
      assert.equal(retPlan.needsSummary, false, 'accepted AGY checkpoint must evaluate pressure against live usage, not pre-checkpoint history')

      // Turn 2 continues hot session on SAME nativeId with 0 rebuilds and 0 re-prompts!
      agent.send(user('SECOND_NATIVE_TURN'))
      await agent.whenIdle()
      assert.equal(asked.length, 1, 'must NOT prompt a second time for the already-accepted checkpoint')
      assert.equal(agent.nativeId, activeNativeId, 'must stay on the exact hot AGY native session')
      assert.equal(loadSessionCount, 0, 'must NOT rebuild SQLite on Turn 2')
      assert.equal(newSessionCount, 1)
    } else {
      assert.equal(asked.length, mode === 'ask-recompact' ? 1 : 0)
      assert.deepEqual(compactionTriggers, ['context-overflow'], `${mode} must trigger DSH compaction on intact original history`)
      assert.equal(agent.nativeContextDirty, true)
      assert.equal(agent.acceptedNativeCheckpoint, null)
    }
  }
})

test('AGY Native original mode disables binary guardPrefix while keeping proactive retention and PreInvocation/PostToolUse hook eligibility active', async (t) => {
  const { dir, seed } = makeScratch(t)
  const store = new AgyStateStore(join(dir, 'native-hooks-orig.json'))
  t.after(() => store.close())
  store.setModelLocalMax('gemini-4-neon', 24_000)

  const seenConnectOpts = []
  const session = {
    id: 'native-orig-hooks',
    header: { cwd: dir, agentPreset: 'agy-native' },
    surface: { replaceGeneration: 0, contentGeneration: 1, nodes: [] },
    append() { return { seq: 1 } },
    snapshotEvents: () => [],
    deriveMessages: () => [],
    requestHeader: () => ({ config: { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' } }),
  }
  const ctx = {
    get(key) {
      if (key === 'sessions') return { flush: async () => {} }
      return undefined
    },
  }
  const config = normalizeConfig({
    acp: { executable: process.execPath, geminiDir: dir, nativeInvocationHooks: true },
    compactor: { interceptNativeAutoCheckpoint: false },
  })
  assert.equal(config.acp.nativeInvocationHooks, true, 'official nativeInvocationHooks stays enabled in original mode')
  assert.equal(config.compactor.interceptNativeAutoCheckpoint, false)

  const agent = new AgyAcpAgent({
    ctx,
    agentCtx: ctx,
    session,
    config,
    stateStore: store,
    presetId: 'agy-native',
    connect(opts) {
      seenConnectOpts.push(opts)
      return {
        async request(method) {
          if (method === 'initialize') return HELLO
          if (method === 'session/new') return { sessionId: seed('agy-native'), configOptions: CONFIG_OPTIONS }
          if (method === 'session/set_config_option') return { configOptions: CONFIG_OPTIONS }
          return {}
        },
        notify() {},
        async shutdown() {},
        close() {},
      }
    },
  })
  t.after(() => agent.dispose())

  assert.equal(agent._hardBlocked(), false, 'original mode must NOT claim binary-patch hard-block')
  assert.equal(agent._guarded(), true, 'original mode must keep legal proactive retention/hook pipeline enabled')
  assert.equal(agent._canWatchNativeResults(), true, 'AGY Native original mode qualifies for PreInvocation/PostToolUse hook watching')
  await agent._ensureConnected()
  assert.equal(seenConnectOpts.length, 1)
  assert.equal(seenConnectOpts[0].guardPrefix, false, 'original mode must pass guardPrefix: false to openAgyAcp')
})
