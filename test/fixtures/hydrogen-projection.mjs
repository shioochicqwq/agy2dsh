// Opt-in acceptance. --loopback uses the local fixture and no account.
// --live sends synthetic content through the existing AGY login.
// --live-compaction runs two short Native turns and one manual Basic summary.
import { createRequire } from 'node:module'
import { randomBytes, randomInt, randomUUID, createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { mkdtempSync, realpathSync, mkdirSync, symlinkSync, rmSync, statSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { BUILDS } from '../../src/acp/compatible-runtime.mjs'
import { nativeTokenPath } from '../../src/acp/agy-auth.mjs'
import { conversationStorePath, verifyImport } from '../../src/acp/conversation-store.mjs'
import { extractMessageText, transcriptDigest } from '../../src/acp/reconcile.mjs'
import { one } from '../../src/acp/protobuf.mjs'
import { openAgyAcp } from '../../src/acp/agy-acp.mjs'
import { createAgyLlmAdapter } from '../../src/dsh-plugin/llm-provider.mjs'

const emit = record => process.stdout.write(JSON.stringify(record) + '\n')
let stage = 'usage: hydrogen-projection.mjs --live | --loopback | --live-compaction'
const check = ok => { if (!ok) throw new Error(stage) }
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const loopback = process.argv[2] === '--loopback'
const compact = process.argv[2] === '--live-compaction'
const route = { provider: 'antigravity-acp', model: loopback ? 'gemini-4-neon' : 'gemini-4-hydrogen', reasoningEffort: 'low' }
const code = value => /^[A-Z0-9_]{2,48}$/.test(value) ? value : undefined

async function main() {
  // Third-party errors may include prompts, accounts, or full request bodies.
  for (const key of ['log', 'info', 'debug', 'warn', 'error']) console[key] = () => {}
  check(process.argv.length === 3 && (compact || loopback || process.argv[2] === '--live'))
  stage = 'local prerequisites'
  const anchor = join(process.env.DSH_INSTALL_DIR, 'package.json')
  const require = createRequire(anchor)
  check(require(anchor).version === '0.3.0-rc.2')
  const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)))
  const origin = nativeTokenPath()
  check(loopback || statSync(origin).isFile())
  const root = mkdtempSync(join(realpathSync(homedir()), '.agy2dsh-hydrogen-'))
  await using cleanup = new AsyncDisposableStack()
  cleanup.defer(() => { if (realpathSync(root) === root && root !== homedir()) rmSync(root, { recursive: true }) })
  const cwd = join(root, 'workspace'), geminiDir = join(root, '.gemini')
  mkdirSync(cwd)
  mkdirSync(join(geminiDir, 'antigravity-cli'), { recursive: true })
  let endpoint
  if (loopback) {
    const mock = spawn('/usr/bin/python3', [fileURLToPath(new URL('./agy-loopback-gemini.py', import.meta.url))],
      { env: { HOME: root, PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'inherit'] })
    cleanup.defer(() => mock.kill())
    const lines = createInterface({ input: mock.stdout })
    endpoint = await new Promise(resolve => lines.once('line', resolve))
    check(/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint))
    writeFileSync(join(geminiDir, 'antigravity-cli/settings.json'), '{"modelProvider":"gemini"}')
  } else symlinkSync(origin, nativeTokenPath({ geminiDir }))
  const dshHome = join(root, 'dsh')
  const executable = join(dshHome, 'agy2dsh/runtime/1.5.28/linux_amd64/dsh-guarded/agy')
  process.env.DSH_HOME = dshHome
  process.argv[1] = join(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
  const config = { stateFile: join(root, 'session.json'), acp: { executable: join(homedir(), '.local/bin/agy'), geminiDir, turnTimeoutMs: 120_000 },
    compactor: { fallbackEnabled: false } }
  if (compact) {
    // Keep the catalog probe, native worker and auxiliary summary out of the
    // checkout and real home. Only the existing login is linked, never copied.
    const originalCwd = process.cwd()
    process.chdir(cwd)
    cleanup.defer(() => process.chdir(originalCwd))
    process.env.HOME = join(root, 'home')
    process.env.TMPDIR = join(root, 'tmp')
    mkdirSync(process.env.HOME)
    mkdirSync(process.env.TMPDIR)
    for (const name of Object.keys(process.env)) if (name.startsWith('XDG_')) delete process.env[name]
  }
  const budget = compact ? { summaries: 0, turns: 0 } : undefined
  const mount = stack => mountHost({ load, config, root, cleanup: stack, budget })
  await using warm = new AsyncDisposableStack()
  const { ctx, adapter, service, llm } = await mount(warm)
  stage = 'durable storage preflight'
  const probeId = `probe_${randomUUID()}`
  const probe = await ctx.agents.create({ sessionId: probeId, meta: { cwd, agentPreset: 'agy-native' }, agentOptions: route })
  const sample = llm.createUserMessage({ content: [{ type: 'text', text: 'storage check' }], source: { kind: 'user' } })
  probe.agent.session.append('user/message', sample, { surfaceOp: 'append' })
  await ctx.sessions.flush(probe.agent.session)
  await probe.dispose()
  const reopened = await ctx.agents.resume({ resumeSessionId: probeId, agentOptions: route })
  await reopened.dispose()
  stage = 'verified runtime'
  const runtime = await service.prepareRuntime()
  check(runtime.path === executable && runtime.sha256 === BUILDS.linux_amd64.dsh)
  if (!loopback) {
    stage = 'catalog'
    const models = await adapter.listModels()
    const found = models.some(m => m.id === route.model)
    const status = service.catalogStatus()
    emit({ stage, found, source: status.source, issue: status.issue, modelCount: models.length })
    check(found && status.source === 'live')
  }
  if (compact) return await inventoryTask({ ctx, llm, cwd, mount, warm, budget })
  await projectionTask({ ctx, llm, service, cwd, endpoint, geminiDir, executable })
}

export async function mountHost({ load, config, root, cleanup, budget }) {
  stage = 'rc.2 session services'
  const { Context } = await load('cordis')
  const ctx = new Context()
  cleanup.defer(() => ctx.fiber.dispose())
  const llm = await load('dsh-llm')
  await ctx.plugin(llm.LlmRuntime)
  await ctx.plugin((await load('cordis-plugin-loader')).Loader)
  await ctx.plugin((await load('dsh-session-store')).SessionStore)
  await ctx.plugin(await load('dsh-session-persistence-jsonl'), { root: join(root, 'sessions') })
  await ctx.plugin((await load('dsh-session-data-persisted')).PersistedSessionDataService)
  await ctx.plugin((await load('dsh-session-projection')).SessionProjectionRegistry)
  await ctx.plugin((await load('dsh-system-prompt')).SystemPrompt, { includeHarnessIdentity: false })
  await ctx.plugin((await load('dsh-tools')).default)
  await ctx.plugin(await load('dsh-tool-registry-native'))
  await ctx.plugin((await load('dsh-agent')).AgentRegistry)
  await ctx.plugin((await load('dsh-agent-preset-registry')).AgentPresetRegistry, { default: 'standard' })
  await ctx.plugin((await load('dsh-token-meter')).TokenMeter)
  await ctx.plugin((await load('dsh-compaction-basic')).BasicCompactionEngine, { compactionRetries: 0,
    ...(budget && { auto: false, maxOverflowRetries: 0 }) })
  ctx.provide('approval', { request: async () => 'rejected' })
  await ctx.plugin(await import('../../src/index.mjs'), config)
  const adapter = createAgyLlmAdapter(config, { ctx, enableLiveProbe: !loopback })
  cleanup.defer(() => adapter.disposeAll())
  const service = ctx.get('agy2dsh')
  cleanup.defer(service.bindModelCatalog(adapter))
  if (budget) {
    // Native turns go directly to ACP. Only the one Basic summary may use
    // the adapter. Count logical calls, not AGY's opaque internal HTTP retries.
    const stream = adapter.stream.bind(adapter)
    adapter.stream = options => {
      check(stage === 'manual compaction' && !budget.summaries && options.purpose === 'compaction' &&
        options.provider === route.provider && options.model === route.model)
      budget.summaries++
      return stream(options)
    }
  }
  ctx.llm.registerAdapter([route.provider], adapter)
  await ctx.plugin(await import('../../src/dsh-plugin/agent-factory.mjs'))
  return { ctx, llm, service, adapter }
}

export async function inventoryTask({ ctx, llm, cwd, mount, warm, budget }) {
  stage = 'synthetic inventory'
  const sessionId = `inventory_${randomUUID()}`
  const order = `ORD-${randomBytes(5).toString('hex')}`
  const bin = `BIN-${randomBytes(5).toString('hex')}`
  const needed = randomInt(110, 190), available = randomInt(350, 480)
  const file = join(cwd, 'inventory.txt')
  // A modest set of closed records gives Basic useful history to shrink.
  // The only active stock record and bin appear exclusively in the tool result.
  const archive = Array.from({ length: 80 }, (_, i) =>
    `Closed shipment S${1000 + i} | delivered and reconciled | no pending reservation.`).join('\n')
  const current = `Active bin ${bin} contains ${available} available units.`
  const inventory = `Archived shipments, ignore these for the current order.\n${archive}\n${current}\n`
  writeFileSync(file, inventory, { mode: 0o600, flag: 'wx' })
  const first = `Order ${order} needs ${needed} units. Use read_file exactly once on ${file} to check whether the active bin can fill it. ` +
    'No other tools, commands or writes. Ignore closed shipments. Keep the exact order ID, requested quantity, bin ID and stock ' +
    'for a follow-up allocation calculation, including in any handoff summary. Reply only READY if sufficient or SHORT if insufficient.'
  const followUp = 'No tools or file access. From the prior inventory check, give the exact order ID, active bin ID and ' +
    'units remaining after filling the order. Reply with only these three values in that order, separated by spaces.'
  const of = (events, type) => events.filter(e => e.type === type)
  const semantic = {}
  const turn = async (agent, text, cold) => {
    const { session } = agent
    stage = cold ? 'cold allocation' : 'inventory check'
    check(session.id === sessionId && budget.turns === Number(cold))
    budget.turns++
    const start = session.snapshotEvents().length
    agent.send(llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    const timer = setTimeout(() => agent.cancel(), 150_000)
    try { await agent.whenIdle() } finally { clearTimeout(timer) }
    const events = session.snapshotEvents().slice(start)
    const reason = of(events, 'turn/end').at(-1)?.data.reason
    const users = of(events, 'user/message')
    const answer = of(events, 'assistant/message').at(-1)?.data.message
    const model = agent.configOptions.find(o => o.category === 'model')?.currentValue
    const effort = agent.configOptions.find(o => o.category === 'thought_level')?.currentValue
    const selected = ((model === route.model && effort === route.reasoningEffort) || model === `${route.model}-low`) &&
      answer?.source?.model === route.model && answer.source.provider === route.provider && session.requestHeader()?.config?.provider === route.provider
    const logical = users.length === 1 && extractMessageText(users[0].data) === text
    const calls = of(events, 'tool/call'), results = of(events, 'tool/result')
    const checkpoint = Boolean(agent.nativeCheckpoint && agent.nativeCheckpoint.conversationId === agent.nativeId)
    const complete = selected && logical && checkpoint && reason?.kind === 'completed' && of(events, 'turn/start').length === 1 &&
      of(events, 'turn/end').length === 1 && !of(events, 'compaction/start').length && calls.length === Number(!cold) && results.length === calls.length
    emit({ stage, evidence: 'mechanical', ...route, selected, logical, checkpoint, tools: calls.length, results: results.length,
      status: reason?.kind, error: code(reason?.error?.code), complete })
    check(complete)
    return { answer: extractMessageText(answer), user: users[0], call: calls[0], result: results[0], events }
  }

  const handle = await ctx.agents.create({ sessionId, meta: { cwd, agentPreset: 'agy-native' }, agentOptions: route })
  const { agent } = handle
  const { session } = agent
  let nativeId, generation, compactionId, retainedDigest, summaryDigest, importContext
  try {
    agent.model.select(route)
    const { answer, user, call, result, events } = await turn(agent, first, false)
    stage = 'read receipt'
    const callBlock = events.find(e => e.type === 'assistant/message' &&
      e.data.message.content.some(p => p.type === 'tool-call' && p.id === call.data.callId && p.name === 'read'))
    const paired = call.data.name === 'read' && callBlock?.seq < call.seq && call.seq < result.seq &&
      result.data.message.toolCallId === call.data.callId && result.data.meta?.agy?.status === 'completed' && !result.data.message.isError
    const exactFile = resolve(cwd, JSON.parse(call.data.arguments).file_path ?? '') === file &&
      extractMessageText(result.data.message).includes(current) && readFileSync(file, 'utf8') === inventory
    emit({ stage, evidence: 'mechanical', paired, exactFile, bytes: Buffer.byteLength(inventory) })
    check(paired && exactFile)
    semantic.initialDecision = answer === 'READY'
    emit({ stage, evidence: 'semantic', ...semantic })
    await ctx.sessions.flush(session)
    const before = agent.nativeId, previous = agent.generation
    stage = 'manual compaction'
    const compacted = await ctx.compaction.compactNow(agent, AbortSignal.timeout(120_000))
    check(compacted)
    compactionId = compacted.compactionId
    const log = session.snapshotEvents()
    const summary = session.eventAt(compacted.summarySeq).data
    const end = session.eventAt(compacted.endSeq).data
    const committed = ['compaction/start', 'compaction/summary', 'compaction/end'].every(type => {
      const entries = of(log, type)
      return entries.length === 1 && entries[0].data.compactionId === compactionId
    }) && !end.error && summary.provider === route.provider && summary.model === route.model && budget.summaries === 1
    const visible = session.deriveMessages()
    const shadowed = [user, callBlock, result].every(e => summary.shadowedSeqs.includes(e.seq) && !session.surface.nodes.includes(e.seq))
    const checkpoint = visible.find(m => m.source?.kind === 'compact-checkpoint' && m.source.compactionId === compactionId)
    retainedDigest = transcriptDigest(visible)
    summaryDigest = digest(JSON.stringify(summary.summary))
    nativeId = agent.nativeId
    generation = agent.generation
    const rebound = Boolean(checkpoint && nativeId !== before && generation === previous + 1 && agent.appliedCompactionId === compactionId &&
      agent.nativeImport?.conversationId === nativeId && agent.nativeImport.digest === retainedDigest && !agent.nativeContextDirty)
    emit({ stage, evidence: 'mechanical', committed, shadowed, rebound, summaries: budget.summaries,
      shadowedNodes: summary.shadowedSeqs.length, retainedNodes: visible.length, importSteps: agent.nativeImport?.checkpoint.steps })
    check(committed && shadowed && rebound)
    const summaryText = extractMessageText({ content: summary.summary })
    const tail = JSON.stringify(visible.filter(m => m !== checkpoint))
    emit({ stage, evidence: 'semantic', order: summaryText.includes(order), bin: summaryText.includes(bin),
      needed: summaryText.includes(String(needed)), available: summaryText.includes(String(available)),
      orderInTail: tail.includes(order), binInTail: tail.includes(bin) })
    importContext = agent._importContext()
    await ctx.sessions.flush(session)
  } finally { await handle.dispose() }

  // Tear down the whole host before reading evidence from a new service graph.
  // No answer values are present in the follow-up and the file is gone.
  stage = 'cold restore'
  await warm.disposeAsync()
  check(realpathSync(file) === file && realpathSync(cwd) === cwd && readFileSync(file, 'utf8') === inventory)
  rmSync(file)
  await using cold = new AsyncDisposableStack()
  const fresh = await mount(cold)
  stage = 'cold restore'
  const resumed = await fresh.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: route })
  try {
    const next = resumed.agent
    const log = next.session.snapshotEvents()
    const summaries = of(log, 'compaction/summary')
    const durable = summaries.length === 1 && summaries[0].data.compactionId === compactionId &&
      digest(JSON.stringify(summaries[0].data.summary)) === summaryDigest && transcriptDigest(next.session.deriveMessages()) === retainedDigest
    const coldBinding = next !== agent && next.session !== session && !next.conn && next.nativeId === nativeId &&
      next.appliedCompactionId === compactionId && next.generation === generation && next.nativeImport?.conversationId === nativeId
    check(durable && coldBinding)
    const verified = verifyImport(importContext, next.nativeImport, retainedDigest)
    emit({ stage, evidence: 'mechanical', durable, coldBinding, verifiedImport: verified.conversationId === nativeId })
    const { answer } = await turn(next, followUp, true)
    const sameImport = next.nativeId === nativeId && next.generation === generation && next.appliedCompactionId === compactionId && !next.nativeImport
    const all = next.session.snapshotEvents()
    const once = of(all, 'tool/call').length === 1 && of(all, 'tool/result').length === 1 && of(all, 'compaction/summary').length === 1
    await fresh.ctx.sessions.flush(next.session)
    emit({ stage, evidence: 'mechanical', sameImport, once, ...budget })
    check(sameImport && once)
    const remaining = String(available - needed)
    semantic.order = answer.includes(order)
    semantic.bin = answer.includes(bin)
    semantic.remaining = answer.split(/\s+/).includes(remaining)
    semantic.exact = answer === `${order} ${bin} ${remaining}`
    const ok = Object.values(semantic).every(Boolean)
    emit({ stage, evidence: 'semantic', ...semantic })
    emit({ ok, mechanical: true, semantic: ok, ...budget })
    if (!ok) process.exitCode = 1
  } finally { await resumed.dispose() }
}

async function projectionTask({ ctx, llm, service, cwd, endpoint, geminiDir, executable }) {
  const sessionId = `synthetic_${randomUUID()}`
  const nonce = () => randomBytes(5).toString('hex')
  const a = nonce(), b = nonce(), c = nonce()
  const start = `This entire multipart message is one data integrity test. No tools or actions. Entry A=${a}.\n`
  const middle = `\nEntry B=${b}.\n`
  const end = `\nEntry C=${c}. End of test. Do not use tools. Reply only with the three values A, B, C in that order.`
  const input = start + 'abcdefgh'.repeat(18000) + middle + '01234567'.repeat(19000) + 'z'.repeat(4000 - Buffer.byteLength(start + middle + end)) + end
  check(Buffer.byteLength(input) === 300000)
  let nativeId
  for (const cold of [false, true]) {
    stage = cold ? 'resume' : 'create'
    const handle = cold ? await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: route })
      : await ctx.agents.create({ sessionId, meta: { cwd, agentPreset: 'agy-native' }, agentOptions: route })
    const { agent } = handle
    if (loopback) agent.connect = opts => openAgyAcp({ ...opts, executable, extraEnv: { ...opts.extraEnv,
      HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1', GEMINI_API_KEY: 'fixture', GOOGLE_GEMINI_BASE_URL: endpoint } })
    try {
      const { session } = agent
      const offset = session.snapshotEvents().length
      if (cold) check(agent.nativeId === nativeId && session.deriveMessages().filter(m => m.role === 'user').length === 1)
      const text = cold ? 'Do not use tools. Give only the previous values of C and A in reverse entry order (C, A).' : input
      agent.model.select(route)
      stage = cold ? 'cold continuation' : 'single 300000-byte input'
      agent.send(llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      const timer = setTimeout(() => agent.cancel(), 150000)
      try { await agent.whenIdle() } finally { clearTimeout(timer) }
      const events = session.snapshotEvents().slice(offset)
      const reason = events.findLast(e => e.type === 'turn/end')?.data.reason
      const user = events.filter(e => e.type === 'user/message')
      const response = events.filter(e => e.type === 'assistant/message')
      const answer = response.at(-1)?.data.message.content.filter(p => p.type === 'text').map(p => p.text).join('') ?? ''
      const tools = events.filter(e => e.type === 'tool/call').length
      const model = agent.configOptions.find(o => o.category === 'model')?.currentValue
      const effort = agent.configOptions.find(o => o.category === 'thought_level')?.currentValue
      const selected = (model === route.model && effort === 'low' || model === route.model + '-low') &&
        response.at(-1)?.data.message.source?.model === route.model && session.requestHeader()?.config?.provider === route.provider
      const facts = loopback ? answer.includes('MOCK_AGY_BYOK_OK') : (cold ? [c, a] : [a, b, c]).every((v, i, arr) => answer.includes(v) && (!i || answer.indexOf(v) > answer.indexOf(arr[i - 1])))
      const logical = user.length === 1 && digest(user[0].data.content[0].text) === digest(text)
      const retained = !cold || nativeId === agent.nativeId
      const { lastCall } = service.catalogStatus()
      const summaries = events.filter(e => e.type === 'compaction/summary').length
      emit({ stage, ...route, loopback, selected, logical, retained, lastCall, summaries, responses: response.length, tools, status: reason?.kind,
        facts, error: code(reason?.error?.code), checkpoint: Boolean(agent.nativeCheckpoint) })
      check(reason?.kind === 'completed' && selected && logical && retained && !tools && response.length === 1)
      check(lastCall === 'success' && !summaries && agent.nativeCheckpoint)
      nativeId = agent.nativeId
      if (!cold) {
        stage = 'sqlite physical steps'
        const file = conversationStorePath(geminiDir, nativeId)
        const db = new DatabaseSync(file, { readOnly: true })
        try {
          const rows = db.prepare('SELECT step_payload FROM steps WHERE step_type=14 ORDER BY idx').all()
          const parts = rows.map(({ step_payload }) => {
            const body = one(step_payload, 19)
            const raw = one(body, 2)
            check(raw.equals(one(one(body, 3), 1)) && raw.length <= 190000)
            return raw.toString()
          })
          const receipt = JSON.parse(readFileSync(file + '.checkpoints', 'utf8').split('\n')[0])
          const group = receipt.projection.groups.at(-1)
          const exact = parts.length === group.partCount && parts.every((part, i) =>
            part.startsWith(`[agy2dsh:v1 role=user group=${group.group} partIndex=${i} partCount=${parts.length}]\n`)) &&
            digest(parts.map(p => p.slice(p.indexOf('\n') + 1)).join('')) === digest(input)
          emit({ stage, bytes: Buffer.byteLength(input), parts: parts.map(p => Buffer.byteLength(p)), exact,
            schema: receipt.schema, version: receipt.projection.version, dispatch: group.parts.at(-1).dispatch })
          check(exact && parts.length > 1 && group.parts.at(-1).dispatch)
        } finally { db.close() }
      }
      stage = 'answer order'
      check(facts)
      await ctx.sessions.flush(session)
    } finally { await handle.dispose() }
  }
  emit({ ok: true })
}
if (import.meta.main) main().catch(error => {
  const line = error.stack?.match(/[\w.-]+\.m?js:(\d+):\d+/g)?.slice(0, 6)
  emit({ failed: stage, line, error: code(error.code) })
  process.exitCode = 1
})
