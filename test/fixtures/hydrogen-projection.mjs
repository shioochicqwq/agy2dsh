// Opt-in acceptance. --loopback uses the local fixture and no account.
// --live sends synthetic content through the existing AGY login.
import { createRequire } from 'node:module'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { mkdtempSync, realpathSync, mkdirSync, symlinkSync, rmSync, statSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { BUILDS } from '../../src/acp/compatible-runtime.mjs'
import { nativeTokenPath } from '../../src/acp/agy-auth.mjs'
import { conversationStorePath } from '../../src/acp/conversation-store.mjs'
import { one } from '../../src/acp/protobuf.mjs'
import { openAgyAcp } from '../../src/acp/agy-acp.mjs'
import { createAgyLlmAdapter } from '../../src/dsh-plugin/llm-provider.mjs'

const emit = record => process.stdout.write(JSON.stringify(record) + '\n')
// Third-party errors may include prompts, accounts, or full request bodies.
for (const key of ['log', 'info', 'debug', 'warn', 'error']) console[key] = () => {}
let stage = 'usage: hydrogen-projection.mjs --live | --loopback'
const check = ok => { if (!ok) throw new Error(stage) }
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const loopback = process.argv[2] === '--loopback'
const route = { provider: 'antigravity-acp', model: loopback ? 'gemini-4-neon' : 'gemini-4-hydrogen', reasoningEffort: 'low' }
const code = value => /^[A-Z0-9_]{2,48}$/.test(value) ? value : undefined

async function main() {
  check(loopback || process.argv[2] === '--live')
  stage = 'local prerequisites'
  const anchor = join(process.env.DSH_INSTALL_DIR, 'package.json')
  const require = createRequire(anchor)
  check(require(anchor).version === '0.3.0-rc.2')
  const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)))
  const executable = join(process.env.DSH_HOME, 'agy2dsh/runtime/1.5.28/linux_amd64/dsh/agy')
  const origin = nativeTokenPath()
  check(statSync(executable).isFile() && (loopback || statSync(origin).isFile()))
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
  process.env.DSH_HOME = join(root, 'dsh')
  process.argv[1] = join(process.env.DSH_INSTALL_DIR, 'lib/bin.js')
  const config = { stateFile: join(root, 'session.json'), acp: { executable: join(homedir(), '.local/bin/agy'), geminiDir, turnTimeoutMs: 120_000 },
    compactor: { fallbackEnabled: false, nativeCheckpointExecutable: executable, nativeCheckpointSha256: BUILDS.linux_amd64.dsh } }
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
  await ctx.plugin((await load('dsh-compaction-basic')).BasicCompactionEngine, { compactionRetries: 0 })
  ctx.provide('approval', { request: async () => 'rejected' })
  await ctx.plugin(await import('../../src/index.mjs'), config)
  const adapter = createAgyLlmAdapter(config, { ctx, enableLiveProbe: !loopback })
  cleanup.defer(() => adapter.disposeAll())
  const service = ctx.get('agy2dsh')
  cleanup.defer(service.bindModelCatalog(adapter))
  ctx.llm.registerAdapter([route.provider], adapter)
  await ctx.plugin(await import('../../src/dsh-plugin/agent-factory.mjs'))
  stage = 'durable storage preflight'
  const probeId = `probe_${randomUUID()}`
  const probe = await ctx.agents.create({ sessionId: probeId, meta: { cwd, agentPreset: 'agy-native' }, agentOptions: route })
  const sample = llm.createUserMessage({ content: [{ type: 'text', text: 'storage check' }], source: { kind: 'user' } })
  probe.agent.session.append('user/message', sample, { surfaceOp: 'append' })
  await ctx.sessions.flush(probe.agent.session)
  await probe.dispose()
  const reopened = await ctx.agents.resume({ resumeSessionId: probeId, agentOptions: route })
  await reopened.dispose()
  if (!loopback) {
    stage = 'verified runtime'
    await ctx.get('agy2dsh').prepareRuntime()
    stage = 'catalog'
    const models = await adapter.listModels()
    const found = models.some(m => m.id === route.model)
    const status = service.catalogStatus()
    emit({ stage, found, source: status.source, issue: status.issue, modelCount: models.length })
    check(found && status.source === 'live')
  }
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
    if (loopback) agent.connect = opts => openAgyAcp({ ...opts, extraEnv: { ...opts.extraEnv,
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
main().catch(error => {
  const line = error.stack?.match(/[\w.-]+\.m?js:(\d+):\d+/g)?.slice(0, 6)
  emit({ failed: stage, line, error: code(error.code) })
  process.exitCode = 1
})
