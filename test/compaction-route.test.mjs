import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempDisposableSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { AgyBridgeHost, BRIDGE_AGENT_NAME, classifyDshFailure } from '../src/acp/agy-bridge-host.mjs'
import { admissionTokens } from '../src/acp/context-admission.mjs'
import { planCompactionHandoff, reconcileCompactionMessages, replayPrompt, toAcpContentBlocks, transcriptDigest } from '../src/acp/reconcile.mjs'
import { AGY_PROVIDER_ID, DSH_PINNED_VERSION, isSupportedDshVersion, normalizeConfig } from '../src/config.mjs'
import { ANTIGRAVITY_IDENTITY } from '../src/dsh-native/agy-identity.mjs'
import { createAgyLlmAdapter, getCompactionFallbackRoute, shrinkCompactionToolOutputs } from '../src/dsh-plugin/llm-provider.mjs'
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
  assert.deepEqual(project([call, offload]).slice(0, 2), [call, offload])
  assert.throws(() => project([offload], [call, offload]), /attachments/)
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

test('0.4 RC1 keeps concurrent custom ranges isolated through developer filtering, trim rejection and fallback', async t => {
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
  const session = { id: 'same', seq: 100, header: { agentPreset: 'standard' },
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
  assert.deepEqual(seen.map(list => list.length), [3, 3], '0.4 RC1 filters the selected developer update')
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
  // Pure Provider boundary: non-AGY providers (e.g. third-party summarizers) are
  // never intercepted, gated, or re-routed by agy2dsh.
  const external = { provider: 'other', model: 'backup', sessionId: session.id, purpose: 'compaction',
    messages: [prompt('partial non-prefix selection')] }
  assert.equal((await Array.fromAsync(ctx.llm.stream(external))).at(-1).reason.kind, 'stop')
  assert.deepEqual(retries.at(-1), external.messages)
  assert.equal((await Array.fromAsync(ctx.llm.stream({ ...external, messages: [prompt('stale')] }))).at(-1).reason.kind, 'stop')
})

async function compactionRuntime(root, cleanup) {
  const host = createRequire(join(cli, 'package.json'))
  assert.equal(isSupportedDshVersion(host('./package.json').version), true,
    `unsupported DSH ${host('./package.json').version}`)
  const load = name => import(pathToFileURL(host.resolve(`@deepseek-ai/${name}`)).href)
  const { Context } = await load('cordis')
  const llm = await load('dsh-llm')
  const { BasicCompactionEngine } = await load('dsh-compaction-basic')
  const ctx = new Context()
  ctx.provide('profileContext', { installAnchor: join(cli, 'package.json') })
  cleanup.defer(() => ctx.fiber.dispose())
  await ctx.plugin((await load('dsh-session-store')).SessionStore)
  await ctx.plugin(await load('dsh-session-persistence-jsonl'), { root: root.path })
  await ctx.plugin((await load('dsh-session-data-persisted')).PersistedSessionDataService)
  await ctx.plugin((await load('dsh-session-projection')).SessionProjectionRegistry)
  await ctx.plugin(llm.LlmRuntime)
  await ctx.plugin((await load('dsh-token-meter')).TokenMeter)
  return { ctx, llm, load, host, BasicCompactionEngine }
}

// Capture both ACP setup calls and the selected rows actually imported into
// SQLite. The last input (including Basic's instruction) travels via prompt.
function capturePrompts(f, requests, reply) {
  const configOptions = [{ id: 'model', currentValue: primary.model, options: [{ value: primary.model }] }]
  return async ({ onUpdate, onCall, eagerTools, lazyTools }) => {
    const servers = lazyTools.length ? [{ name: 'dsh-tools', command: 'fixture', args: [], env: [] }] : []
    const exit = Promise.withResolvers()
    let created, loaded, rows, loadedId
    const connection = {
      initialize: async () => hello,
      async newSession({ _meta, mcpServers }) {
        assert.deepEqual(mcpServers, servers)
        created = _meta?.antigravity.systemPrompt.append
        return { sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions }
      },
      async loadSession({ sessionId, _meta, mcpServers }) {
        assert.deepEqual(mcpServers, servers)
        loadedId = sessionId
        loaded = _meta?.antigravity.systemPrompt.append
        rows = f.withDb(sessionId, db => Buffer.concat(db.prepare('SELECT step_payload FROM steps ORDER BY idx').all()
          .map(row => row.step_payload)))
        return { sessionId, configOptions }
      },
      setSessionConfigOption: async ({ configId, value }) => ({ configOptions: [{ id: configId, currentValue: value }] }),
      closeSession: async () => ({}),
      async prompt({ sessionId, prompt }) {
        assert.equal(sessionId, loadedId)
        const input = prompt.map(p => p.text).join('')
        requests.push({ created, loaded, rows, input, eagerTools, lazyTools })
        const text = await reply(input, onCall)
        onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
        return { stopReason: 'end_turn' }
      },
    }
    return {
      connection, sessionMcpServers: servers, lazyServerName: 'dsh-tools',
      exited: exit.promise, close: () => exit.resolve(0),
    }
  }
}

test('RC Standard keeps one ACP identity across /compact, automatic re-compaction and resume', async t => {
  if (!cli) return t.skip('Pinned DSH runtime unavailable')
  const f = fixture(t)
  using root = mkdtempDisposableSync(join(tmpdir(), 'agy-identity-'))
  await using cleanup = new AsyncDisposableStack()
  const { ctx, llm, load, host, BasicCompactionEngine } = await compactionRuntime(root, cleanup)
  const { parseEntryYaml } = await load('cordis-plugin-include')
  const preset = host.resolve('@deepseek-ai/dsh-web-app/presets/standard.patch.yml')
  const { plugins } = parseEntryYaml(readFileSync(preset, 'utf8'))[0].insert[0].config
  await ctx.plugin((await load('dsh-system-prompt')).SystemPrompt)
  await ctx.plugin(await load('dsh-persona'), plugins.find(p => p.id === 'persona').config)
  ctx.provide('webApp', { getAdvertisedUrl: () => 'http://localhost:9000/' })
  await ctx.plugin(await load('dsh-harness-dev-context'))
  await ctx.plugin((await load('dsh-tools')).default)
  await ctx.plugin(await load('dsh-tool-registry-native'))
  await ctx.plugin((await load('dsh-agent')).AgentRegistry)
  await ctx.plugin((await load('dsh-agent-loop')).AgentLoop)
  await ctx.plugin(BasicCompactionEngine, { thresholdRatio: 0.27 })
  await ctx.plugin((await load('dsh-commands')).CommandRuntime)
  await ctx.plugin(await load('dsh-command-compact'))
  const requests = []
  let summaries = 0
  const adapter = createAgyLlmAdapter({ acp: { geminiDir: f.cwd } }, {
    ctx, enableLiveProbe: false,
    startTransport: capturePrompts(f, requests, input =>
      input.includes('CONTEXT CHECKPOINT COMPACTION') ? `SUMMARY_${++summaries}` : 'OK'),
  })
  cleanup.defer(() => adapter.disposeAll())
  // Trigger at 24,300 tokens. The new default quotes recent messages
  // inside the checkpoint instead of leaving the tail on the surface.
  adapter.observeLocalMax(primary.model, 100_000)
  ctx.llm.registerAdapter([primary.provider], adapter)
  const sessionId = randomUUID()
  let handle = await ctx.agents.create({ sessionId, meta: { cwd: f.cwd }, agentOptions: primary })
  cleanup.defer(() => handle.dispose())
  async function send(text) {
    const { agent } = handle
    agent.send(llm.createUserMessage({ source: { kind: 'user' }, content: prompt(text).content }), 'next-turn', true)
    await agent.whenIdle()
    const end = agent.session.snapshotEvents().findLast(e => e.type === 'turn/end')
    assert.equal(end.data.reason.kind, 'completed', JSON.stringify(end.data.reason))
  }
  const { session } = handle.agent
  const checkpoints = () => session.snapshotEvents().filter(e => e.type === 'compaction/summary')
  const quoted = 'You are an AI agent powered by DeepSeek Harness.'
  await send(quoted + '\nORIGINAL ' + 'abcd'.repeat(650))
  const head = structuredClone(session.deriveMessages()[0])
  assert.equal(head.role, 'system')
  assert.match(JSON.stringify(head.content), /powered by DeepSeek Harness/)
  assert.match(JSON.stringify(head.content), /DeepSeek Harness Web GUI/)
  await ctx.commands.execute(handle.agent, '/compact', [], new AbortController().signal)
  assert.equal(checkpoints().length, 1)
  const manual = requests.at(-1)
  assert.match(manual.input, /CONTEXT CHECKPOINT COMPACTION/)
  assert.ok(manual.rows.includes(quoted), 'quoted user text survives the projection')
  assert.ok(!manual.rows.includes('Current DeepSeek Harness Web GUI URL'))
  await send('MIDDLE ' + 'abcd'.repeat(19_000))
  await send('RETAINED ' + 'abcd'.repeat(8_000))
  await send('continue')
  assert.equal(checkpoints().length, 2)
  const automatic = requests.find(r => r !== manual && r.input.includes('CONTEXT CHECKPOINT COMPACTION'))
  assert.equal(automatic.input, manual.input)
  assert.ok(automatic.rows.includes('SUMMARY_1') && automatic.rows.includes('MIDDLE'))
  assert.ok(automatic.rows.includes('RETAINED'))
  assert.match(JSON.stringify(session.deriveMessages()), /<recent-messages>/)
  await ctx.sessions.flush(session)
  await handle.dispose()
  handle = await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: primary })
  await send('after resume')
  // On resume DSH may reseed the head with a new message ID.
  assert.deepEqual(handle.agent.session.deriveMessages()[0].content, head.content)
  assert.ok(requests.at(-1).rows.includes('SUMMARY_2'))
  assert.ok(requests.at(-1).rows.includes('<recent-messages>'))
  assert.ok(requests.at(-1).rows.includes('RETAINED'))
  for (const { created, loaded, input } of requests) {
    assert.equal(created, ANTIGRAVITY_IDENTITY, `session/new: ${input.slice(0, 55)}`)
    assert.equal(loaded, ANTIGRAVITY_IDENTITY, `session/load: ${input.slice(0, 55)}`)
  }
})

const stockSystem = 'You are an AI agent powered by DeepSeek Harness.\n\n' +
  `You are a coding agent powered by the ${primary.model} model.`

test('summary preserves the normal MCP prefix and paired history without executing tools', async t => {
  const f = fixture(t)
  const requests = []
  const tools = [
    { name: 'read', parameters: { type: 'object' } },
    { name: 'web_search', deferLoading: true, description: 'Search web',
      parameters: { type: 'object', properties: { query: { type: 'string' } } } },
  ]
  const messages = [
    { role: 'system', content: [...stockSystem.split('\n\n'), 'Keep project instructions.'].map(text => ({ type: 'text', text })) },
    prompt('Find the reference'),
    { role: 'assistant', content: [{ type: 'tool-call', id: 'search-1', name: 'web_search', arguments: '{"query":"cedar"}' }] },
    { role: 'tool', toolCallId: 'search-1', toolName: 'web_search', content: 'Reference: CEDAR-413' },
  ]
  const blocked = []
  const adapter = createAgyLlmAdapter({ acp: { geminiDir: f.cwd } }, {
    enableLiveProbe: false,
    ctx: { workingDirectory: { defaultDirectory: f.cwd } },
    startTransport: capturePrompts(f, requests, async (input, onCall) => {
      if (input.includes('probe rejection')) blocked.push(await onCall('web_search', { query: 'forbidden' }))
      return 'OK'
    }),
  })
  t.after(() => adapter.disposeAll())
  const sessionId = randomUUID()
  async function dispatch(instruction, purpose) {
    const chunks = await Array.fromAsync(adapter.stream({ ...primary, tools, sessionId, purpose,
      messages: [...messages, prompt(instruction)] }))
    assert.ok(!chunks.some(c => c.type === 'block-start' && c.blockType === 'tool-call'))
    const finish = chunks.at(-1)
    assert.equal(finish.type, 'finish')
    return finish.reason
  }
  const system = ANTIGRAVITY_IDENTITY + '\n\nKeep project instructions.'
  assert.equal((await dispatch('Continue')).kind, 'stop')
  assert.equal((await dispatch('Summarize in Spanish.', 'compaction')).kind, 'stop')
  assert.equal(requests.length, 2)
  const [main, summary] = requests
  assert.ok(main.created.startsWith(system + '\n\n<mcp_servers>'))
  assert.match(main.created, /dsh-tools[\s\S]*web_search: Search web/)
  assert.equal(main.loaded, main.created)
  assert.equal(summary.created, main.created)
  assert.equal(summary.loaded, main.loaded)
  assert.match(summary.input, /Summarize in Spanish\./)
  assert.ok(summary.rows.includes('web_search') && summary.rows.includes('cedar') && summary.rows.includes('CEDAR-413'))
  assert.deepEqual(summary.eagerTools, main.eagerTools)
  assert.deepEqual(summary.lazyTools, main.lazyTools)
  assert.equal(summary.eagerTools[0].name, 'read')
  assert.equal(summary.lazyTools[0].name, 'web_search')
  assert.deepEqual(summary.lazyTools[0].inputSchema, tools[1].parameters)

  const reason = await dispatch('probe rejection', 'compaction')
  assert.equal(requests.length, 3)
  assert.equal(reason.kind, 'error')
  assert.match(reason.failure.message, /compaction requested a tool; no execution occurred/)
  assert.equal(blocked.length, 1)
  assert.equal(blocked[0].isError, true)
})

test('third-party summaries respect the prompt toggle, persona, final instruction and provider boundary', async t => {
  const f = fixture(t)
  const requests = [], delegated = []
  const ctx = {
    workingDirectory: { defaultDirectory: f.cwd },
    llm: { async *stream(o) { delegated.push(o); yield* summary('fallback'); yield stop } },
  }
  const creator = 'You help the user customize DeepSeek Harness itself.'
  const custom = 'Summarize as a librarian.\n<mcp_servers>Keep my instructions.</mcp_servers>\n\n' + stockSystem
  const existing = stockSystem + '\n\n<identity>Custom</identity>'
  const startTransport = capturePrompts(f, requests, input => {
    if (input.includes('overflow')) throw Object.assign(new Error('AGY_PREFIX_TRIM'), { code: 'AGY_PREFIX_TRIM' })
    if (input.includes('limited')) return '⚠ RESOURCE_EXHAUSTED (code 429): quota reached'
    return 'OK'
  })
  for (const [system, expected, enabled, instruction = 'Summarize in French.'] of [
    [stockSystem, stockSystem, false],
    [custom, custom],
    [existing, existing],
    [`${stockSystem} ${creator}`, `${ANTIGRAVITY_IDENTITY}\n\n${creator}`],
    [stockSystem, ANTIGRAVITY_IDENTITY, true, 'limited'],
    [stockSystem, ANTIGRAVITY_IDENTITY, true, 'overflow'],
  ]) {
    const adapter = createAgyLlmAdapter({
      acp: { geminiDir: f.cwd }, prompt: { identity: { enabled } },
      compactor: { fallbackProvider: 'other', fallbackModel: 'backup' },
    }, { ctx, enableLiveProbe: false, startTransport })
    try {
      const messages = [prompt(stockSystem), prompt(instruction)]
      const chunks = await Array.fromAsync(adapter.stream({ ...primary, purpose: 'compaction', system, messages }))
      const reason = chunks.at(-1).reason
      if (instruction === 'limited') {
        assert.equal(reason.failure.status, 429)
        assert.equal(reason.failure.code, 'QUOTA')
      } else assert.equal(reason.kind, 'stop', JSON.stringify(reason))
      const { created, loaded, input, rows } = requests.at(-1)
      assert.equal(created, expected)
      assert.equal(loaded, expected)
      assert.ok(input.includes(instruction) && rows.includes(stockSystem))
      assert.deepEqual(messages, [prompt(stockSystem), prompt(instruction)])
    } finally { await adapter.disposeAll() }
  }
  assert.equal(requests.length, 6)
  assert.equal(delegated.length, 1)
  assert.equal(delegated[0].provider, 'other')
  assert.equal(delegated[0].system, stockSystem)
  assert.deepEqual(delegated[0].messages, [prompt(stockSystem), prompt('overflow')])
  assert.ok(!('agyIdentity' in delegated[0]))
})

test('compaction budgets price the projected identity once before deciding to shrink a tool result', () => {
  const options = { ...primary, purpose: 'compaction', agyIdentity: true, system: stockSystem, messages: [
    prompt('Read'), { role: 'assistant', content: [{ type: 'tool-call', id: 'a', name: 'read', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'a', toolName: 'read', content: 'x'.repeat(2050) }, prompt('Summarize'),
  ] }
  const disabled = shrinkCompactionToolOutputs({ ...options, agyIdentity: false })
  const projected = shrinkCompactionToolOutputs({ ...options, system: ANTIGRAVITY_IDENTITY })
  assert.ok(projected.estimatedTokens > disabled.estimatedTokens)
  assert.deepEqual(shrinkCompactionToolOutputs(options), projected)
  assert.equal(shrinkCompactionToolOutputs(options, { targetTokens: disabled.estimatedTokens }).shrunkCount, 1)
  assert.equal(shrinkCompactionToolOutputs(options, { targetTokens: projected.estimatedTokens }).shrunkCount, 0)
  assert.equal(options.messages[2].content.length, 2050)
})

test('RC Basic keeps the manual no-savings guard and sees cached ACP pressure on the next pre-step', async t => {
  if (!cli) return t.skip('Pinned DSH runtime unavailable')
  const f = fixture(t)
  using root = mkdtempDisposableSync(join(tmpdir(), 'agy-pressure-'))
  await using cleanup = new AsyncDisposableStack()
  const { ctx, llm, load, BasicCompactionEngine } = await compactionRuntime(root, cleanup)
  await ctx.plugin((await load('dsh-system-prompt')).SystemPrompt, { includeHarnessIdentity: false })
  await ctx.plugin((await load('dsh-tools')).default)
  await ctx.plugin(await load('dsh-tool-registry-native'))
  await ctx.plugin((await load('dsh-agent')).AgentRegistry)
  await ctx.plugin((await load('dsh-agent-loop')).AgentLoop)
  await ctx.plugin(BasicCompactionEngine, { thresholdRatio: 0.01, retainTokens: 1 })

  const configOptions = [{ id: 'model', currentValue: primary.model, options: [{ value: primary.model }] }]
  const summaries = ['oversized '.repeat(300), 'OK']
  const replies = ['REPLY_0 ' + 'abcd'.repeat(126), 'YES', 'done']
  const adapter = createAgyLlmAdapter({ acp: { geminiDir: f.cwd }, compactor: { fallbackEnabled: false } }, {
    ctx, enableLiveProbe: false,
    hostOptions: { readBoundary: () => ({ generation: null, maxContextTokens: 256_000 }) },
    startTransport: async ({ onUpdate }) => {
      const exit = Promise.withResolvers()
      return { exited: exit.promise, close: () => exit.resolve(0), connection: {
        initialize: async () => hello,
        newSession: async () => ({ sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions }),
        closeSession: async () => ({}),
        loadSession: async ({ sessionId }) => ({ sessionId, configOptions }),
        setSessionConfigOption: async ({ configId, value }) => ({ configOptions: [{ id: configId, currentValue: value }] }),
        async prompt({ sessionId, prompt }) {
          const text = prompt.some(p => p.text?.includes('CONTEXT CHECKPOINT COMPACTION')) ? summaries.shift() : replies.shift()
          onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
          const usage = text === 'YES'
            ? { inputTokens: 1902, cachedReadTokens: 200, outputTokens: 202, thoughtTokens: 200, totalTokens: 2304 }
            : { inputTokens: 1000, outputTokens: 128, totalTokens: 1128 }
          return { stopReason: 'end_turn', usage }
        },
      } }
    },
  })
  cleanup.defer(() => adapter.disposeAll())
  ctx.llm.registerAdapter([primary.provider], adapter)
  const { agent, dispose } = await ctx.agents.create({
    sessionId: randomUUID(), meta: { cwd: f.cwd }, agentOptions: primary,
  })
  cleanup.defer(() => dispose())
  const { session } = agent
  const events = type => session.snapshotEvents().filter(e => e.type === type).map(e => e.data)
  async function send(text) {
    agent.send(llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }), 'next-turn', true)
    await agent.whenIdle()
    const { reason } = events('turn/end').at(-1)
    assert.equal(reason.kind, 'completed', JSON.stringify(reason))
  }

  await send('ALPHA')
  const previous = session.surface.nodes.slice()
  await assert.rejects(ctx.compaction.compactNow(agent, new AbortController().signal))
  assert.match(events('compaction/end')[0].error, /summary is not smaller than the shadowed content/)
  assert.deepEqual(session.surface.nodes, previous)
  await send('next?')
  assert.equal(events('compaction/summary').length, 0)
  // 256000 × 90% local headroom × 1% pressure. The UI displays prompt tokens only.
  const pressure = ctx.tokenMeter.measure(session)
  assert.equal(pressure.totalTokens, 2304)
  assert.equal(ctx.tokenMeter.contextPressure(session).pressureTokens, 2102)
  await send('continue')
  const rows = events('compaction/summary')
  assert.equal(rows.length, 1)
  const removed = new Set(rows[0].shadowedSeqs)
  assert.equal(rows[0].shadowedTokenCount, pressure.nodes.filter(n => removed.has(n.seq))
    .reduce((sum, n) => sum + n.heuristicTokens, 0))
  assert.deepEqual(rows[0].summary, [{ type: 'text', text: 'OK' }])
  assert.deepEqual({ provider: rows[0].provider, model: rows[0].model }, primary)
  assert.equal(replies.length, 0)
})

test('RC Basic prices the selected images under a usage anchor, then quotes answered history at default pressure', async t => {
  if (!cli) return t.skip('Pinned DSH runtime unavailable')
  using root = mkdtempDisposableSync(join(tmpdir(), 'agy-image-pressure-'))
  await using cleanup = new AsyncDisposableStack()
  const { ctx, llm, load, BasicCompactionEngine } = await compactionRuntime(root, cleanup)
  await ctx.plugin((await load('dsh-attachment-local')).LocalAttachmentStore, { dshHome: root.path })
  await ctx.plugin((await load('dsh-system-prompt')).SystemPrompt, { includeHarnessIdentity: false })
  await ctx.plugin((await load('dsh-tools')).default)
  await ctx.plugin(await load('dsh-tool-registry-native'))
  await ctx.plugin((await load('dsh-agent')).AgentRegistry)
  await ctx.plugin((await load('dsh-agent-loop')).AgentLoop)
  await ctx.plugin(BasicCompactionEngine)
  const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  const attachment = await ctx.attachments.saveImage({ data, name: 'chart.png', mediaType: 'image/png' })
  const image = { type: 'image', attachment }
  const selected = []
  let withUsage = true
  const adapter = createAgyLlmAdapter({ compactor: { fallbackEnabled: false } }, {
    ctx, enableLiveProbe: false, createHost: () => ({
      async *stream(options) {
        if (options.purpose === 'compaction') selected.push(options.messages)
        for (const chunk of summary('OK')) if (withUsage || chunk.type !== 'usage') yield chunk
        yield stop
      },
      async dispose() {},
    }),
  })
  cleanup.defer(() => adapter.disposeAll())
  adapter.observeLocalMax(primary.model, 256_000)
  ctx.llm.registerAdapter([primary.provider], adapter)
  const { agent, dispose } = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: root.path }, agentOptions: primary })
  cleanup.defer(() => dispose())
  const { session } = agent
  const images = list => list.flatMap(m => m.content).filter(b => b.type === 'image').length
  const send = async count => {
    agent.send(llm.createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'text', text: 'frame' }, ...Array(count).fill(image)] }), 'next-turn', true)
    await agent.whenIdle()
    const end = session.snapshotEvents().findLast(e => e.type === 'turn/end')
    assert.equal(end.data.reason.kind, 'completed', JSON.stringify(end.data.reason))
  }
  await send(1)
  const first = ctx.tokenMeter.measure(session)
  assert.equal(first.baseline.kind, 'usage')
  assert.equal(first.totalTokens, 2002)
  assert.equal(first.nodes.at(-2).tokens, 10 + 1120 + 4)
  assert.ok(first.nodes.at(-2).heuristicTokens < 103)
  await ctx.compaction.compactNow(agent, new AbortController().signal)
  assert.equal(images(selected[0]), 1)
  assert.ok(ctx.tokenMeter.measure(session).nodes.at(-1).tokens < first.nodes.at(-2).tokens)
  assert.equal(images(session.deriveMessages()), 0)
  const events = () => session.snapshotEvents().filter(e => e.type === 'compaction/summary').map(e => e.data)
  assert.equal(events()[0].shadowedTokenCount, first.nodes.slice(-2).reduce((sum, n) => sum + n.heuristicTokens, 0))

  withUsage = false
  // 256k × 90% minus 32,768 tokens of headroom.
  const trigger = 197_632
  for (let i = 0; i < 22; i++) await send(8)
  const full = ctx.tokenMeter.measure(session)
  assert.equal(full.baseline.kind, 'estimated')
  assert.ok(full.totalTokens > trigger)
  assert.equal(events().length, 1, 'pressure runs on the next step')
  await send(0)
  assert.equal(events().length, 2)
  const removed = new Set(events()[1].shadowedSeqs)
  const tail = full.nodes.filter(n => n.seq > events()[1].shadowedRange.end)
  assert.equal(tail.length, 0)
  assert.equal(full.nodes.filter(n => removed.has(n.seq)).reduce((n, item) => n + item.heuristicTokens, 0),
    events()[1].shadowedTokenCount)
  assert.equal(images(selected[1]), 22 * 8)
  assert.equal(images(session.deriveMessages()), 0)
  assert.match(JSON.stringify(session.deriveMessages()), /<recent-messages>/)
  assert.ok(ctx.tokenMeter.measure(session).totalTokens < trigger)
})

test('RC image projections and compaction agree on text-only and explicitly offloaded images', async t => {
  if (!cli) return t.skip('Pinned DSH runtime unavailable')
  using root = mkdtempDisposableSync(join(tmpdir(), 'agy-image-projection-'))
  await using cleanup = new AsyncDisposableStack()
  const { ctx, llm, load } = await compactionRuntime(root, cleanup)
  const seen = []
  let probes = 0
  const adapter = createAgyLlmAdapter({ acp: { geminiDir: root.path, executable: '/fixture/agy' } }, {
    ctx, enableLiveProbe: true,
    connect: () => ({
      request: async method => {
        if (method === 'initialize') {
          probes++
          return { ...hello, agentCapabilities: { promptCapabilities: { image: false } } }
        }
        if (method === 'session/new') return { sessionId: 'probe', configOptions: [
          { id: 'model', category: 'model', type: 'select', currentValue: primary.model, options: [{ value: primary.model }] },
        ] }
        return {}
      },
      shutdown: async () => {},
    }),
    createHost: () => ({
      async *stream(options) { seen.push(options); yield* summary('OK'); yield stop },
      async dispose() {},
    }),
  })
  cleanup.defer(() => adapter.disposeAll())
  ctx.llm.registerAdapter([primary.provider], adapter)
  const image = { type: 'image', attachment: { attachmentId: 'sha256:' + 'a'.repeat(64), name: 'chart.png',
    width: 1920, height: 1080, bytes: 400, mediaType: 'image/png' } }
  const offloaded = { ...image, offloaded: true }
  const live = adapter.imageRequestPricing(primary.provider, 'gemini-4-hydrogen')
  const [retained, omitted] = live.priceImages([image, offloaded])
  assert.equal(retained.visualTokens, 2765)
  assert.deepEqual(omitted, { visualTokens: 0, text: llm.offloadedImageText(image.attachment) })
  const digest = name => transcriptDigest([{ role: 'user', content: [
    { ...offloaded, attachment: { ...image.attachment, name } },
  ] }])
  assert.notEqual(digest('one.png'), digest('two.png'), 'the name is part of the model-visible placeholder')
  assert.equal(probes, 0, 'pricing is synchronous and does not trigger discovery')
  assert.deepEqual((await adapter.resolveModel(primary.provider, primary.model)).inputModalities, ['text'])
  const prices = adapter.imageRequestPricing(primary.provider, primary.model).priceImages([image, offloaded])
  const placeholder = llm.textOnlyImageText(image.attachment)
  assert.deepEqual(prices, Array(2).fill({ visualTokens: 0, text: placeholder }))
  assert.deepEqual(adapter.imageRequestPricing(primary.provider, 'gemini-4-hydrogen').priceImages([image]), [retained])
  assert.equal(probes, 1)
  const options = { ...primary, sessionId: randomUUID(), purpose: 'compaction',
    messages: [{ role: 'user', content: [image, offloaded] }, prompt('summarize')] }
  const response = await Array.fromAsync(ctx.llm.stream(options))
  assert.equal(response.at(-1).reason.kind, 'stop', JSON.stringify(response.at(-1)))
  assert.deepEqual(seen[0].messages[0].content, Array(2).fill({ type: 'text', text: placeholder }))
  const tampered = structuredClone(seen[0])
  tampered.messages[0].content[1].text += 'unexpected'
  assert.throws(() => reconcileCompactionMessages(planCompactionHandoff(options), tampered, { textOnly: true }),
    { code: 'AGY_STATE_CONFLICT' })
  const estimate = await load('dsh-token-meter/estimate')
  assert.ok(estimate.estimateMessage(seen[0].messages[0]) < 100)
  const model = 'gemini-4-hydrogen'
  const blocks = await toAcpContentBlocks([image], async () => ({ data: 'AQID', width: 2048, height: 1536 }))
  assert.equal(admissionTokens(blocks, undefined, model), 4008)
  assert.equal(admissionTokens([], { steps: [{ role: 'tool', images: blocks }] }, model), 4203)
  const system = 'System text'
  const tools = [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: {} } }]
  const plan = shrinkCompactionToolOutputs({ model, system, tools, messages: [
    { role: 'user', content: [image, image, offloaded] }, prompt('summarize'),
  ] })
  assert.equal(plan.estimatedTokens, estimate.estimateSystemMessage(prompt(system)) + estimate.estimateToolsTokens({ tools })
    + estimate.estimateMessage(prompt('summarize')) + estimate.ROLE_OVERHEAD
    + 2 * retained.visualTokens + estimate.estimateContent([retained, retained, omitted].map(p => ({ type: 'text', text: p.text }))))
})

// Exercise the installed 0.4 RC1 waterfall, summarizer, region commit, and JSONL
// replay. Only the two providers and the idle-agent reservation are scripted.
for (const preset of ['standard', 'third-party']) {
  test(`DSH 0.4 persists each successful summary route independently (${preset})`, { timeout: 20_000 }, async t => {
    if (!cli) return t.skip('Pinned DSH runtime unavailable')
    using root = mkdtempDisposableSync(join(tmpdir(), 'agy-summary-'))
    await using cleanup = new AsyncDisposableStack()
    const { ctx, llm, BasicCompactionEngine } = await compactionRuntime(root, cleanup)
    const { BlockAssembler, createAssistantMessage, createToolResultMessage, createUserMessage, LlmAdapter } = llm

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
    if (preset === 'standard') {
      // Exercise the strict failure path without Basic silently omitting
      // older messages to fit the input after an AGY overflow.
      await scope.plugin(BasicCompactionEngine, { maxSummaryOmissions: 0 })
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
          session.append('turn/start', { turn: 1 })
          // Every individual step fits. The combined history reaches 160 KB.
          const history = Array(expected === primary ? 1 : 4).fill('history '.repeat(5000))
          for (const text of history) {
            session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' })
          }
          session.append('step/start', { turn: 1, step: 1 })
          // Only answered history is eligible for manual compaction.
          session.append('assistant/message', { turn: 1, step: 1, message: createAssistantMessage({
            content: [{ type: 'text', text: 'answered' }], source: { ...primary },
          }), stream: [] }, { surfaceOp: 'append' })
          session.append('step/end', { turn: 1, step: 1 })
          if (!inTurn) session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
          session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'retained request' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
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
        session.append('step/start', { turn: 1, step: 2 })
        session.append('assistant/message', { turn: 1, step: 2, message: createAssistantMessage({
          content: [{ type: 'text', text: 'read logs' }], source: { ...primary },
        }), stream: [] }, { surfaceOp: 'append' })
        session.append('step/end', { turn: 1, step: 2 })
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
