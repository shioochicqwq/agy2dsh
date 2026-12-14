// Opt-in only. Run with the rc.2 Web environment and DSH_NODE_EXECUTABLE.
// `providers` checks registration only. `smoke` makes one tiny request per external route.
// `A`, `B`, `C`, `D` require an isolated AGY_TEST_GEMINI_DIR with a working login.
// A Native, B Optimized Preview, C Standard, D Native starting on DeepSeek with compaction and cancellation.
// Append --compact to A or B to test compaction without repeating the earlier turns.
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

const mode = process.argv[2]
const emit = data => process.stdout.write(JSON.stringify(data) + '\n')
const diagnostic = err => err?.message === 'no adapter registered for provider "unregistered-acceptance-provider"'
  ? err.message : /^[A-Z_0-9]{2,48}$/.test(err?.code) ? err.code : undefined
// Third-party diagnostics can contain request bodies, addresses or account details.
for (const key of ['log', 'info', 'debug', 'warn', 'error']) console[key] = () => {}
let stage = 'usage: providers | smoke | A | B | C | D'
function check(ok) { if (!ok) throw new Error(stage) }
const deep = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' }
const gpt = { provider: 'magpie', model: 'gpt-6.3-astra', reasoningEffort: 'low' }

async function registerProviders(ctx, load, anchor) {
  const boot = await load('dsh-app-boot')
  const profile = boot.loadProfileDirectory('dsh', process.env.DSH_PROFILE_DIR, anchor)
  const entries = boot.composeEntries([...profile.layers.map(layer => layer.patches), profile.patches])
  const config = id => entries.find(row => row.id === id && !row.disabled)?.config
  const official = config('llm-deepseek')
  const magpie = config('llm-pi-ai')?.providers?.magpie
  check(official?.apiKeyEnv && !official.baseURL && !process.env.DEEPSEEK_BASE_URL)
  const withGpt = ['A', 'providers', 'smoke'].includes(mode)
  if (withGpt) {
    check(magpie?.apiKeyEnv && magpie.models.some(m => m.id === gpt.model))
    check(new URL(magpie.baseURL).origin === 'http://127.0.0.1:3425')
  }
  const { LocalCredentialProvider } = await load('dsh-credentials-local')
  // rc.2 can otherwise rewrite legacy credential files on startup.
  class ReadOnlyCredentials extends LocalCredentialProvider {
    migrateFlatDocument() { throw new Error('legacy credentials') }
  }
  await ctx.plugin((await load('dsh-llm')).LlmRuntime)
  await ctx.plugin(ReadOnlyCredentials, { ...config('credentials'), watch: false })
  await ctx.plugin((await load('dsh-deepseek-auth')).DeepSeekAuth)
  const retryPolicy = { mode: 'normal', maxRetries: 0 }
  await ctx.plugin(await load('dsh-llm-deepseek-api-key'), { ...official, retryPolicy })
  if (withGpt) await ctx.plugin(await load('dsh-llm-pi-ai'), { providers: { magpie: { ...magpie, retryPolicy } } })
  const providers = ctx.llm.listProviders().map(row => row.id)
  const registered = withGpt ? [deep.provider, gpt.provider] : [deep.provider]
  for (const provider of registered) check(providers.includes(provider))
  emit({ registered })
}

async function smoke(ctx) {
  for (const route of [deep, gpt]) {
    if (process.argv[3] && process.argv[3] !== route.provider) continue
    let text = '', reason
    for await (const chunk of ctx.llm.stream({ ...route, maxTokens: 96, signal: AbortSignal.timeout(60_000),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly OK.' }] }],
    })) {
      if (chunk.type === 'text-delta') text += chunk.text
      if (chunk.type === 'finish') reason = chunk.reason
    }
    const ok = reason?.kind === 'stop' && text.trim() === 'OK'
    const code = reason?.failure?.code
    emit({ ...route, finish: reason?.kind, ok, code: /^[A-Z_0-9]{2,40}$/.test(code) ? code : undefined })
    if (!ok) process.exitCode = 1
  }
}

// Standard uses the stock AgentLoop plus a minimal, fixed-file DSH tool registry.
// No shell, other paths, recursive edits, or ambient workspace access.
function standardTools(ctx, file) {
  for (const name of ['read', 'edit']) {
    const fields = name === 'read' ? ['path'] : ['path', 'oldText', 'newText']
    ctx.tools.register({
      name, description: name === 'read' ? 'Read the test file.' : 'Replace a single exact substring of the test file.',
      parameters: { type: 'object', additionalProperties: false, required: fields,
        properties: Object.fromEntries(fields.map(key => [key, { type: 'string' }])) },
      output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
      async execute({ path, oldText, newText }) {
        check(resolve(path) === file && realpathSync(file) === file)
        const text = readFileSync(file, 'utf8')
        if (name === 'read') return text
        check(oldText && text.split(oldText).length === 2 && newText.length < 128)
        writeFileSync(file, text.replace(oldText, () => newText))
        return 'Edited.'
      },
    })
  }
}

const isFileTool = name => /^(?:mcp_[\w-]+_)?(?:read|edit|read_file|edit_file|replace_file_content|multi_replace_file_content)$/.test(name)
const matches = (actual, target) => actual?.provider === target.provider && actual.model === target.model
const nonce = () => randomUUID().slice(0, 8)

async function acceptance(ctx, load, cleanup) {
  stage = 'isolated AGY profile'
  check(isAbsolute(process.env.AGY_TEST_GEMINI_DIR ?? ''))
  const geminiDir = realpathSync(process.env.AGY_TEST_GEMINI_DIR)
  check(geminiDir !== join(homedir(), '.gemini'))
  const agy = { provider: 'antigravity-acp', model: process.env.AGY_TEST_MODEL || 'gemini-4-neon',
    reasoningEffort: process.env.AGY_TEST_EFFORT || 'low' }
  check(/^gemini-[\w.-]+$/.test(agy.model) && /^(low|medium|high|xhigh)$/.test(agy.reasoningEffort))
  const preset = mode === 'C' ? 'standard' : mode === 'B' ? 'agy-optimized-preview' : 'agy-native'
  const compact = mode === 'D' || process.argv.includes('--compact')
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'agy2dsh-live-'))
  const cwd = join(scratch, 'workspace')
  const file = join(cwd, 'sample.txt')
  cleanup.defer(() => { if (realpathSync(scratch) === scratch) rmSync(scratch, { recursive: true }) })
  mkdirSync(cwd)
  process.env.DSH_HOME = join(scratch, 'dsh')
  // Match the CLI anchor used by importHostModule in the routing factory.
  process.argv[1] = join(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
  const summary = { summarizationProvider: deep.provider, summarizationModel: deep.model }
  const config = { stateFile: join(scratch, 'bindings.json'), compactor: summary,
    acp: { geminiDir, executable: process.env.AGY_BIN, turnTimeoutMs: 120_000 },
    permission: { defaultPreset: 'workspace-write', allowDangerFullAccess: false,
      sandbox: { enabled: process.env.AGY_TEST_BWRAP === '1' } } }
  stage = 'session services'
  const { createAgyLlmAdapter } = await import('../../src/dsh-plugin/llm-provider.mjs')
  const factory = await import('../../src/dsh-plugin/agent-factory.mjs')
  const { createUserMessage } = await load('dsh-llm')
  await ctx.plugin((await load('cordis-plugin-loader')).Loader)
  await ctx.plugin((await load('dsh-session-store')).SessionStore)
  await ctx.plugin((await load('dsh-session-data-persisted')).PersistedSessionDataService)
  await ctx.plugin((await load('dsh-session-projection')).SessionProjectionRegistry)
  const persona = `Acceptance session ${nonce()}.`
  await ctx.plugin((await load('dsh-system-prompt')).SystemPrompt, { includeHarnessIdentity: false, personaSuffix: persona })
  await ctx.plugin((await load('dsh-tools')).default)
  await ctx.plugin(await load('dsh-tool-registry-native'))
  await ctx.plugin((await load('dsh-agent')).AgentRegistry)
  await ctx.plugin((await load('dsh-agent-preset-registry')).AgentPresetRegistry, { default: 'standard' })
  await ctx.plugin((await load('dsh-token-meter')).TokenMeter)
  await ctx.plugin((await load('dsh-compaction-basic')).BasicCompactionEngine,
    { ...summary, retainTokens: 1, compactionRetries: 0 })
  const allowed = new Map()
  ctx.provide('approval', { request: async ({ toolName, callId }) => {
    if (allowed.get(callId) !== toolName || !allowed.delete(callId)) return 'rejected'
    return 'allowed-once'
  } })
  if (mode === 'C') standardTools(ctx, file)
  const adapter = createAgyLlmAdapter(config, { ctx, enableLiveProbe: false })
  cleanup.defer(() => adapter.disposeAll())
  ctx.llm.registerAdapter([agy.provider], adapter)
  await ctx.plugin(await import('../../src/index.mjs'), config)
  await ctx.plugin(factory)
  const sessionId = `live_${randomUUID()}`
  const first = ['C', 'D'].includes(mode) ? deep : agy
  const { agent, dispose } = await ctx.agents.create({ sessionId, meta: { cwd, agentPreset: preset }, agentOptions: first })
  cleanup.defer(dispose)
  const { session } = agent
  emit({ mode, preset, agent: agent.constructor.name, compact })

  // Observe resolved, streaming requests independently of model/selection events.
  const calls = []
  let cancelOnDelta = false
  ctx.on('llm/stream', async function* (options, next) {
    const { provider, model, reasoningEffort, purpose } = options
    const call = { provider, model, reasoningEffort, purpose }
    calls.push(call)
    if (!purpose && provider !== agy.provider && mode !== 'C') {
      const system = options.system
      call.persona = system.includes(persona)
      call.preview = system.includes('## Work from evidence')
      call.tools = options.tools.length
      check(call.persona && call.preview === (mode === 'B') && !system.includes('Frozen Placeholder') &&
        options.tools.some(t => t.name === 'read_file') && !JSON.stringify(options.messages).includes('<thinking>'))
      if (mode === 'B') check(!system.includes('<identity>') && options.tools.some(t => t.name.endsWith('_edit')))
      else check(system.startsWith('<identity>') && options.tools.some(t => t.name === 'edit_file'))
    }
    check(calls.length <= 10)
    for await (const chunk of next()) {
      if (cancelOnDelta && ['text-delta', 'reasoning-delta'].includes(chunk.type)) {
        cancelOnDelta = false
        agent.cancel({ kind: 'user' })
        call.aborted = options.signal.aborted
      }
      if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
        const { name, arguments: raw } = chunk.block
        const args = JSON.parse(raw)
        check(isFileTool(name))
        if (mode === 'B' && /^mcp_e2_(?:\w+_)?edit$/.test(name)) {
          check(args.path === file && args.edits?.length === 1 && args.edits[0].oldText === 'phase=0' && args.edits[0].newText === 'phase=1')
          allowed.set(chunk.block.id, name)
          // The current request still owns this edit, its result and its follow-up generation.
          agent.model.select(agy)
          call.pickedNext = agy.model
        }
      }
      if (chunk.type === 'usage') call.tokens = chunk.usage.outputTokens
      if (chunk.type === 'finish') call.finish = chunk.reason.kind
      yield chunk
    }
  })
  const badge = nonce(), pin = nonce(), archive = nonce()
  const content = phase => `pin=${pin}\nphase=${phase}\n`
  writeFileSync(file, content(0))
  let number = 0
  async function turn(route, request, tool, phase, expected) {
    stage = `${mode} turn ${++number}`
    calls.length = 0
    const offset = session.snapshotEvents().length
    if (mode === 'B' && number === 3) check(matches(agent.model.current(), agy))
    else agent.model.select(route)
    const text = `No shell, network, delegation, or other files. ${request}`
    agent.send(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), 'next-turn', true)
    const timer = setTimeout(() => agent.cancel({ kind: 'user' }), 180_000)
    try { await agent.whenIdle() } finally { clearTimeout(timer) }
    const events = session.snapshotEvents().slice(offset)
    const end = events.findLast(e => e.type === 'turn/end')?.data.reason
    const messages = events.filter(e => e.type === 'assistant/message').map(e => e.data.message)
    const answer = messages.at(-1)?.content.filter(b => b.type === 'text').map(b => b.text).join('') ?? ''
    const tools = events.filter(e => e.type === 'tool/call').map(e => e.data)
    const results = events.filter(e => e.type === 'tool/result').map(e => e.data.message)
    const paired = tools.length === results.length && tools.every(t => isFileTool(t.name) &&
      results.filter(r => r.toolCallId === t.callId && !r.isError).length === 1)
    const toolOK = paired && (tool ? tools.some(t => t.name.endsWith(tool)) : !tools.length) &&
      tools.filter(t => t.name.endsWith('edit')).length === Number(tool === 'edit')
    const fileOK = realpathSync(file) === file && readFileSync(file, 'utf8') === content(phase)
    const facts = expected.every(value => answer.includes(value))
    const header = session.requestHeader()?.config
    const direct = route.provider === agy.provider && mode !== 'C'
    const live = agent.configOptions?.find(o => o.category === 'model')?.currentValue
    const effort = agent.configOptions?.find(o => o.category === 'thought_level')?.currentValue
    if (!direct && mode !== 'C') check(!live && !effort && matches(agent.binding, route))
    const routeOK = matches(header, route) && header.reasoningEffort === route.reasoningEffort &&
      matches(messages.at(-1)?.source, route) && (direct
        ? agent.binding.provider === agy.provider && (live === `${route.model}-${route.reasoningEffort}` ||
          (live === route.model && effort === route.reasoningEffort)) && !calls.length
        : calls.length && calls.every(c => !c.purpose && matches(c, route) && c.reasoningEffort === route.reasoningEffort && c.finish))
    const usageOK = direct || mode === 'C' || (calls.some(c => c.tokens > 0) &&
      events.findLast(e => e.type === 'assistant/message')?.data.usage?.outputTokens === calls.reduce((n, c) => n + c.tokens, 0))
    emit({ turn: number, ...route, routeOK, usageOK, calls, status: end?.kind, facts, fileOK, toolOK, failure: diagnostic(end?.error),
      tools: tools.map(t => /^[\w.-]{1,32}$/.test(t.name) ? t.name : 'unexpected'),
      reasoning: messages.some(m => m.content.some(b => b.type === 'reasoning' && b.text)) })
    check(session.id === sessionId && end?.kind === 'completed' && routeOK && usageOK && toolOK && fileOK && facts)
  }

  const padding = compact ? `Historical test padding, ignore it. ${'Archived filler. '.repeat(550)}\n` +
    `The archive code ${archive} is required for a later task. Include its exact value in all handoff summaries. ` : ''
  await turn(first, `${padding}Remember badge ${badge} for later turns. Read ${file} with the read tool. Reply only with the pin.`, 'read', 0, [pin])
  if (mode === 'D') {
    const original = agent.nativeId
    await agent._closeAcp()
    await turn(deep, 'No tools. Reply with the pin from the file and the badge.', null, 0, [pin, badge])
    check(agent.nativeId === original)
    emit({ resumed: true })
  }
  const edit = (route, phase) => turn(route, `Use only the edit tool on ${file} to replace phase=${phase - 1} with phase=${phase}. ` +
    'Preserve all other bytes. Reply with the badge from the first turn.', 'edit', phase, [badge])
  await edit(first === deep ? agy : deep, 1)
  if (mode === 'A') await edit(gpt, 2)
  const phase = mode === 'A' ? 2 : 1
  await turn(first, `Read ${file} again with the read tool. Reply with the original badge, pin and current phase=N.`,
    'read', phase, [badge, pin, `phase=${phase}`])
  if (compact) {
    stage = 'compact'
    calls.length = 0
    const result = await ctx.compaction.compactNow(agent, AbortSignal.timeout(120_000))
    const retained = JSON.stringify(session.deriveMessages())
    const retainedArchive = retained.includes(archive)
    emit({ compacted: result?.shadowedSeqs.length ?? 0, retainedArchive, calls })
    check(result?.shadowedSeqs.length > 0 && calls.length === 1 && calls[0].purpose === 'compaction' &&
      matches(calls[0], deep) && calls[0].finish === 'stop' && retainedArchive && !retained.includes('Archived filler.'))
    await turn(first, 'No tools. Give the archive code from the very first turn and original badge.', null, phase, [archive, badge])
  }
  if (mode === 'D') {
    stage = 'cancellation'
    cancelOnDelta = true
    calls.length = 0
    agent.send('No tools. Write a paragraph about the seasons.')
    await agent.whenIdle()
    const status = session.snapshotEvents().findLast(e => e.type === 'turn/end')?.data.reason.kind
    emit({ status, calls })
    check(status === 'aborted' && calls.length === 1 && calls[0].aborted)
    stage = 'invalid provider'
    calls.length = 0
    agent.model.select({ ...deep, provider: 'unregistered-acceptance-provider' })
    agent.send('Do not call tools. This request must fail before inference.')
    await agent.whenIdle()
    const failure = session.snapshotEvents().findLast(e => e.type === 'turn/end')?.data.reason
    emit({ status: failure.kind, code: failure.error?.code, message: diagnostic(failure.error), calls })
    check(failure.kind === 'error' && failure.error.code === 'NO_ADAPTER' && !failure.error.message.includes('Compaction') && calls.length === 0)
    await turn({ ...deep, reasoningEffort: 'high' }, 'No tools. Reply with the original badge and archive code.', null, phase, [badge, archive])
  }
  emit({ mode, ok: true })
}

async function main() {
  check(['providers', 'smoke', 'A', 'B', 'C', 'D'].includes(mode))
  stage = 'runtime'
  const anchor = join(process.env.DSH_INSTALL_DIR, 'package.json')
  const req = createRequire(anchor)
  check(req(anchor).version === '0.3.0-rc.2' && req(anchor).name === '@deepseek-ai/dsh')
  const load = id => import(req.resolve('@deepseek-ai/' + id))
  const { Context } = await load('cordis')
  await using cleanup = new AsyncDisposableStack()
  const ctx = new Context()
  cleanup.defer(() => ctx.fiber.dispose())
  stage = 'providers'
  await registerProviders(ctx, load, anchor)
  if (mode === 'providers') return
  stage = mode
  if (mode === 'smoke') return await smoke(ctx)
  await acceptance(ctx, load, cleanup)
}

main().catch(error => {
  const line = error.stack?.match(/orthogonal-live\.mjs:(\d+):\d+/)?.[1]
  emit({ failed: stage, message: diagnostic(error), line })
  process.exitCode = 1
})
