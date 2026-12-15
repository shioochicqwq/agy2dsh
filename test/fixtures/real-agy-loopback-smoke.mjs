import { ChildProcess, execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { AgyAcpAgent } from '../../src/dsh-plugin/acp-agent.mjs'
import { AgyStateStore } from '../../src/acp/state-store.mjs'
import { conversationStorePath } from '../../src/acp/conversation-store.mjs'
import { projectedError, verifyNativeImage } from './retention-tools.mjs'
import { createAgyLlmAdapter } from '../../src/dsh-plugin/llm-provider.mjs'
import { normalizeConfig } from '../../src/config.mjs'
import { nativeReplayPrompt } from '../../src/dsh-plugin/native-checkpoint.mjs'
import { createRequire } from 'node:module'

const [bin, serverScript = fileURLToPath(new URL('./agy-loopback-gemini.py', import.meta.url))] = process.argv.slice(2).filter(arg=>!arg.startsWith('--')).map(p=>resolve(p))
const overlap = process.argv.includes('--tool-overlap')
const failCandidate = process.argv.includes('--handoff-failure')
const cancelHandoff = process.argv.includes('--handoff-cancel')
const multi = process.argv.includes('--handoff-multi')
const hookImage = process.argv.includes('--hook-image')
const hookMulti = process.argv.includes('--hook-multi')
const hookSkip = process.argv.includes('--hook-skip')
const hookWrite = process.argv.includes('--hook-write')
const scenario = process.argv.find(arg => arg.startsWith('--retention='))?.slice('--retention='.length)
const pressureTools = scenario === 'tools' || scenario === 'tool-summary'
const probe = process.argv.find(a => a.startsWith('--native-size='))?.split('=')[1]
const sidecar = probe === 'mcp' && process.argv.includes('--guarded-sidecar')
const firstRead = probe === 'error' && process.argv.includes('--first-read')
const useHooks = !!probe || hookWrite || hookImage || hookMulti || hookSkip || process.argv.includes('--hook-read')
const hookPressure = useHooks && !probe && !hookImage && !hookSkip
const previousInput = 'Retained fixture input. '.repeat(2000) + 'FIXTURE_OLD_INPUT_END'
const activeInput = 'Use the fixture tool once and report the result. FIXTURE_ACTIVE_INPUT_END'
const nativeMcp = pressureTools || ['mcp', 'blocks', 'error'].includes(probe)
const hookTool = nativeMcp ? 'mcp_fixture_large' : probe === 'command' ? 'run_command' : hookWrite ? 'write_file' : 'read_file'
const handoff = useHooks || failCandidate || cancelHandoff || multi || process.argv.includes('--tool-handoff')
const toolCancel = process.argv.includes('--tool-cancel')
const toolGate = handoff || toolCancel || overlap || process.argv.includes('--tool-gate')
assert.ok(scenario === undefined || (!toolGate && /^(markers|agy|incoming|blocked|tools|tool-summary|guard|retry|branch|fallback|no-fallback)$/.test(scenario)))
if (!bin || !serverScript || !existsSync(bin) || !existsSync(serverScript) || process.platform !== 'linux') process.exit(2)
const anchor = resolve(process.env.AGY2DSH_DSH_DIR ?? join(homedir(), '.local/lib/dsh-runtimes/0.3.0-rc.2/app'),
  'node_modules/@deepseek-ai/dsh/package.json')
assert.equal(JSON.parse(readFileSync(anchor, 'utf8')).version, '0.3.0-rc.2')
const req = createRequire(anchor)
const load = name => import(req.resolve('@deepseek-ai/' + name))
const [{ Context }, { SessionStore }, { PersistedSessionDataService }, { SessionProjectionRegistry },
  { AgentRegistry }, { LlmRuntime, LlmAdapter }, { TokenMeter }, { BasicCompactionEngine }] = await Promise.all([
  'cordis', 'dsh-session-store', 'dsh-session-data-persisted', 'dsh-session-projection',
  'dsh-agent', 'dsh-llm', 'dsh-token-meter', 'dsh-compaction-basic',
].map(load))
const retention = scenario && (await import('./retention-loopback.mjs')).retentionFixture(scenario)
const scratch = mkdtempSync(join(tmpdir(), 'agy2dsh-product-loopback-'))
const marker = join(scratch, 'native-tool-finished')
const started = join(scratch, 'native-tool-started')
const approvedCommand = probe ? `printf x >> '${marker.replaceAll("'", "'\\''")}' && /usr/bin/awk 1 sample.txt` : overlap || handoff
  ? `printf s >> ${started}; for i in $(seq 1 300); do if test -f ${join(scratch,'finish-task')}; then printf FIXTURE_NATIVE_OUTPUT; printf x >> ${marker}; exit 0; fi; sleep .05; done; exit 1`
  : toolCancel
  ? `printf s >> ${started}; sleep 6; printf FIXTURE_NATIVE_OUTPUT; printf x >> ${marker}`
  : `sleep 3; printf FIXTURE_NATIVE_OUTPUT; printf x >> ${marker}`
const toolSummary = 'Write the isolated native tool fixture marker after a short delay'
const commands = multi ? [approvedCommand, approvedCommand.replace('FIXTURE_NATIVE_OUTPUT','FIXTURE_NATIVE_OUTPUT_2')] : [approvedCommand]
const specs = commands.map(CommandLine => ({ CommandLine, toolSummary, WaitMsBeforeAsync: 5 }))
const workspace = join(scratch, 'agy-native/workspace')
const sample = join(workspace, hookImage ? 'sample.png' : 'sample.txt')
const probeData = (probe || pressureTools) && ['START_TOKEN', ...Array.from({length: 600}, (_, n) => `${n} ` + '长消息'.repeat(15)), 'END_TOKEN'].join('\n')
const hookArgs = nativeMcp ? [{toolSummary:'Get the synthetic sample once'}]
  : probe === 'command' ? [{ ...specs[0], WaitMsBeforeAsync: 5000 }]
  : hookWrite ? [{ Path: sample, Content: 'FIXTURE_NATIVE_OUTPUT' }]
  : hookMulti ? [{ Path: sample }, { Path: sample + '.second' }] : [{ Path: sample }]
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const server = spawn('/usr/bin/python3', [serverScript, '--max-requests', retention ? '48' : '12',
  ...(retention ? ['--retention-dir', retention.dir] : []), ...(toolGate ? [
  ...(firstRead ? ['--first-read', `${sample}.short`] : []),
  ...(probe ? ['--save-contents', scratch] : []), ...(handoff || overlap ? ['--handoff-dir', scratch] : []), ...(handoff ? [] : ['--hold-dir', scratch]),
  ...(failCandidate ? ['--fail-candidate'] : []), '--fixture-tool', useHooks ? hookTool : 'run_command',
  '--fixture-args', JSON.stringify(useHooks ? hookArgs : multi ? specs : specs[0]),
] : [])], {
  env: {PATH:'/usr/bin:/bin',HOME:scratch}, stdio: ['ignore','pipe','pipe'],
})
const serverClosed = new Promise(resolve=>server.once('close',resolve))
const stderr = []
server.stderr.setEncoding('utf8')
server.stderr.on('data', c=>stderr.push(c.slice(0,4096)))
const spawnChild = ChildProcess.prototype.spawn
try {
  const lines = createInterface({input:server.stdout})
  const endpoint = await Promise.race([
    new Promise(resolve => lines.once('line',resolve)),
    new Promise((_,reject)=>setTimeout(()=>reject(new Error('loopback startup')),3000).unref()),
  ])
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d{1,5}$/)
  const version = execFileSync(bin, ['--version'], {env:{PATH:'/usr/bin:/bin',HOME:scratch},timeout:3000,encoding:'utf8'})
  assert.match(version,/\b1\.5\.(?:26|28)\b/)
  console.log('AGY supported fixture version: PASS')
  for (const mode of toolGate || retention ? ['agy-native'] : ['agy-native','agy-optimized-preview','dsh-llm-adapter']) {
    const root = join(scratch,mode), home=join(root,'home'), cwd=join(root,'workspace')
    const geminiDir=join(home,'.gemini'), cfg=join(geminiDir,'antigravity-cli')
    mkdirSync(cfg,{recursive:true});mkdirSync(cwd)
    writeFileSync(join(cfg,'settings.json'),JSON.stringify({modelProvider:'gemini'}))
    if (nativeMcp) mkdirSync(join(geminiDir, 'config'), { recursive: true })
    if (nativeMcp) writeFileSync(join(geminiDir, 'config', 'mcp_config.json'), JSON.stringify({mcpServers:{fixture:{
      command: process.execPath, args: [fileURLToPath(new URL('./native-size-mcp.mjs',import.meta.url)), sample, marker, pressureTools ? 'error' : probe],
      tools: { large: { eager: true } },
    }}}))
    if (useHooks) {
      if (firstRead) writeFileSync(`${sample}.short`, 'Small first result')
      if (!hookWrite) writeFileSync(sample, probe ? probeData : hookImage ? Buffer.from(png, 'base64') : 'FIXTURE_NATIVE_OUTPUT')
      if (hookMulti) writeFileSync(hookArgs[1].Path, 'FIXTURE_SECOND_OUTPUT')
    }
    const blackhole='http://127.0.0.1:9'
    const env={HOME:home,PATH:'/usr/bin:/bin',ANTIGRAVITY_GEMINI_DIR:join(root,'state'),
      ...(!handoff || useHooks ? { GEMINI_API_KEY:'mock-only-not-a-real-account',GOOGLE_GEMINI_BASE_URL:endpoint } : {}),
      HTTP_PROXY:blackhole,HTTPS_PROXY:blackhole,ALL_PROXY:blackhole,NO_PROXY:'127.0.0.1,localhost',
      http_proxy:blackhole,https_proxy:blackhole,all_proxy:blackhole,no_proxy:'127.0.0.1,localhost'}
    // The launcher verifies the executable and strips Gemini env overrides.
    // Supply the synthetic local endpoint only in this test's ACP child.
    process.env.DSH_HOME = join(scratch, 'dsh')
    let original = false
    ChildProcess.prototype.spawn = function (opts) {
      if (opts.args.includes('acp')) {
        if (probe && !sidecar) {
          const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex')
          assert.equal(hash(opts.file), hash(bin))
          original = true
        }
        const worker = retention?.worker(opts.file)
        const childEnv = scenario === 'tool-summary' ? { ...env, GOOGLE_GEMINI_BASE_URL: `${endpoint}/worker-${worker}` } : env
        const allowed = retention ? /^(AGY2DSH_INVOCATION|AGY_CLI_\w+)=/ : /^(AGY2DSH_INVOCATION|GEMINI_API_KEY|GOOGLE_GEMINI_BASE_URL|AGY_CLI_\w+)=/
        const pairs = opts.envPairs.filter(p => allowed.test(p))
        opts.envPairs = [...pairs, ...Object.entries(childEnv).map(([k,v])=>`${k}=${v}`)]
      }
      return spawnChild.call(this, opts)
    }
    const raw={acp:{executable:bin,geminiDir,turnTimeoutMs:10_000,mcpChannelMode:'unified'},
      compactor:{nativeAutoCompactOverride:''}}
    if (!useHooks && handoff) raw.acp.nativeStepEndpoint = endpoint
    if (probe && !sidecar) raw.compactor.interceptNativeAutoCheckpoint = false
    const text='Say MOCK_AGY_BYOK_OK only. Do not use tools.'
    let output=''
    try {
      await using cleanup = new AsyncDisposableStack()
      const ctx = new Context()
      cleanup.defer(() => ctx.fiber.dispose())
      await ctx.plugin(SessionStore)
      if (retention) await ctx.plugin(await load('dsh-session-persistence-jsonl'), { root: join(retention.dir, 'session') })
      await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(LlmRuntime)
      if (hookImage) await ctx.plugin((await load('dsh-attachment-local')).LocalAttachmentStore, { dshHome: process.env.DSH_HOME })
      if (retention) {
        await retention.run({ ctx, anchor, cwd, raw, root, TokenMeter, BasicCompactionEngine, load, sample, marker, probeData })
        continue
      }
      const data = await ctx.sessionData.create(handoff ? 'fixture-handoff' : mode,
        { cwd, agentPreset: mode === 'dsh-llm-adapter' ? 'standard' : mode })
      cleanup.defer(() => data.close())
      const session = ctx.sessions.prepare(data, { mode: 'create' })
      await data.flush()
      cleanup.defer(ctx.sessions.enter(session))
      ctx.sessions.announce(session)
      if (mode==='dsh-llm-adapter') {
        const adapter=createAgyLlmAdapter(raw,{ctx,enableLiveProbe:false})
        try {
          for await(const c of adapter.stream({provider:'antigravity-acp',model:'gemini-4-neon',
            sessionId:session.id,messages:[{role:'user',content:[{type:'text',text}]}],tools:[],
          })) if(c.type==='text-delta')output+=c.text
        } finally { await adapter.disposeAll() }
      } else {
        let sourceCalls = 0
        const digest = 'Use the existing fixture tool results without repeating the calls.'
        if (hookPressure) {
          const { createUserMessage } = await load('dsh-llm')
          session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: previousInput }] }),
            { surfaceOp: 'append' })
          await ctx.sessions.flush(session)
        }
        if (handoff && (!probe || sidecar || process.argv.includes('--low-pressure'))) {
          const main = createAgyLlmAdapter(raw, { enableLiveProbe: false })
          cleanup.defer(() => main.disposeAll())
          main.resolveModel = async (provider, id) => ({ provider, id, name:id, inputModalities:['text', 'image'],
            context:{contextWindow:probe ? 1_000_000 : useHooks ? 1_048_576 : 2048} })
          ctx.llm.registerAdapter(['antigravity-acp'], main)
          ctx.llm.registerAdapter(['fixture-summary'], new class extends LlmAdapter {
            async *stream(options) {
              assert.equal(options.purpose, 'compaction')
              assert.equal(existsSync(join(scratch,'release')), false)
              assert.equal(existsSync(marker), false)
              if (hookPressure) {
                assert.equal(session.snapshotEvents().filter(e => e.type === 'tool/result').length, hookArgs.length)
                assert.match(options.messages.at(-1).content.map(p => p.text).join(''), /CONTEXT CHECKPOINT COMPACTION/)
                assert.deepEqual(options.messages.slice(0, -1).map(m => m.role), ['user'])
                assert.ok(options.messages[0].content.map(p => p.text).join('') === previousInput)
                assert.ok(!JSON.stringify(options.messages).includes('FIXTURE_ACTIVE_INPUT_END'))
              }
              sourceCalls++
              yield { type:'block-start', index:0, blockType:'text' }
              const summary = digest
              yield { type:'text-delta', index:0, text:summary }
              yield { type:'block-end', index:0, block:{ type:'text', text:summary } }
              yield { type:'finish', reason:{kind:'stop'} }
            }
          }())
          await ctx.plugin(TokenMeter)
          await ctx.plugin(BasicCompactionEngine, { headroomTokens:128, retainTokens:1, summarizationProvider:'fixture-summary', summarizationModel:'digest',
            ...(hookPressure ? { thresholdRatio: .02 } : {}) })
        }
        // AgyAcpAgent uses its default openAgyAcp connection.
        // Only the fixed scratch command from this local fixture may receive a
        // one-shot approval. The normal agent policy/callback is not replaced.
        let approved = false
        const approval={request:async ({reason})=>{
          if (nativeMcp && reason?.includes('large')) return 'allowed-once'
          if (typeof reason !== 'string' || !commands.some(command => reason === command || reason.includes(command))) return 'rejected'
          approved = true
          return 'allowed-once'
        }}
        if (toolGate) ctx.provide('approval', approval)
        const agent=new AgyAcpAgent({ctx,agentCtx:ctx,session,config:normalizeConfig(raw),
          stateStore:new AgyStateStore(join(root,'state.json')),presetId:mode})
        const unregister = ctx.agents.register(agent)
        cleanup.defer(unregister)
        try {
          await unregister
          agent.send(hookPressure ? activeInput : probe ? 'Use the fixture tool once and report the result.' : handoff ? 'Retained fixture input. '.repeat(hookSkip ? 1 : 550)+'Use the fixture tool once and report the result.' :
            toolGate ? 'Run the fixture command once, then answer MOCK_AGY_BYOK_OK.' : text)
          if (handoff && !useHooks) {
            for (let i=0;i<200&&!existsSync(join(scratch,'candidate-pending'));i++) await delay(25)
            assert.ok(existsSync(join(scratch,'candidate-pending')),'product candidate must infer while old task is pending')
            assert.ok(existsSync(started))
            assert.equal(existsSync(marker),false)
            if (cancelHandoff) agent.cancel({kind:'user'})
            else writeFileSync(join(scratch,'finish-task'),'')
          }
          if (toolCancel) {
            for (let i=0;i<200&&!session.snapshotEvents().some(e=>e.type==='tool/call');i++) await delay(25)
            assert.ok(session.snapshotEvents().some(e=>e.type==='tool/call'),'the native command was not admitted')
            assert.equal(approved,true,'only the isolated command may be approved')
            for (let i=0;i<200&&!existsSync(started);i++) await delay(25)
            assert.ok(existsSync(started),'the native command did not start before cancel')
            assert.equal(existsSync(marker),false)
            agent.cancel({kind:'user'})
            for (let i=0;i<160&&!existsSync(marker);i++) await delay(50)
            await agent.whenIdle()
            const recorded = session.snapshotEvents()
            const result = recorded.find(e=>e.type==='tool/result')
            assert.ok(result,'cancel must settle the admitted native call')
            assert.equal(result.data.message.isError,true)
            // The stock ACP cancel retires the whole turn and its child
            // process. Treat a surviving command as a new capability to verify,
            // not as a silent success for early handoff.
            assert.equal(existsSync(marker),false,'session/cancel must not be assumed to preserve a running native task')
            console.log('Native task cannot survive session/cancel (early handoff unsupported): PASS')
          }
          if (overlap) {
            for (let i=0;i<200&&(!existsSync(join(scratch,'reached'))||!existsSync(started));i++) await delay(25)
            assert.ok(approved && existsSync(started) && existsSync(join(scratch,'reached')), 'old command and generation must be live')
            const conn = agent.conn, old = agent.nativeId
            const candidate = await conn.request('session/new',{cwd,mcpServers:[]},3000)
            assert.notEqual(candidate.sessionId,old)
            const early = await conn.request('session/prompt',{sessionId:candidate.sessionId,prompt:[{type:'text',text:'agy-acp/run_command: task is pending. Acknowledge the pending state.'}]},3000)
            assert.equal(early.stopReason,'end_turn')
            assert.equal(existsSync(marker),false,'candidate must complete while native command is still running')
            assert.equal(session.snapshotEvents().some(e=>e.type==='turn/end'),false)
            writeFileSync(join(scratch,'finish-task'),'')
            for (let i=0;i<200&&!session.snapshotEvents().some(e=>e.type==='tool/result'&&e.data.meta?.agy?.rawOutput?.exit_code===0);i++) await delay(25)
            const receipt = session.snapshotEvents().find(e=>e.type==='tool/result'&&e.data.meta?.agy?.rawOutput?.exit_code===0)
            assert.match(receipt?.data.meta.agy.rawOutput.output ?? '',/FIXTURE_NATIVE_OUTPUT/)
            assert.equal(readFileSync(join(scratch,'wire-call-id'),'utf8'),receipt.data.message.toolCallId)
            const replay = await nativeReplayPrompt([receipt.data.message], {role:'user', content:[{type:'text',text:'agy-acp/run_command: historical result; do not rerun.'}]})
            const done = await conn.request('session/prompt',{sessionId:candidate.sessionId,prompt:replay},3000)
            assert.equal(done.stopReason,'end_turn')
            assert.ok(existsSync(join(scratch,'candidate-result')))
            assert.equal(readFileSync(started,'utf8'),'s')
            assert.equal(readFileSync(marker,'utf8'),'x')
            conn.notify('session/cancel',{sessionId:old})
            await agent.whenIdle()
            assert.equal(session.snapshotEvents().findLast(e=>e.type==='turn/end')?.data.reason.kind,'aborted')
            assert.equal(existsSync(join(scratch,'release')),false)
            console.log('Two sessions on one real ACP worker: candidate inferred before task release and received terminal output afterward: PASS')
            continue
          }
          if (toolGate && !handoff && !toolCancel) {
            for (let i=0;i<100&&!existsSync(join(scratch,'reached'));i++) await delay(50)
            assert.ok(existsSync(join(scratch,'reached')), 'generation did not reach the fixture gate')
            assert.equal(approved,true,'only the isolated command may be approved')
            assert.equal(existsSync(marker),false,'fixture command must still be running when generation reaches the gate')
            for (let i=0;i<100&&!existsSync(marker);i++) await delay(50)
            assert.ok(existsSync(marker),'native background command did not complete while generation was held')
            assert.equal(session.snapshotEvents().some(e=>e.type==='turn/end'),false)
            writeFileSync(join(scratch,'release'),'')
            console.log('Native tool finished while old generation was held: PASS')
          }
          await agent.whenIdle()
          const recorded = session.snapshotEvents()
          if (probe) {
            const count = type => recorded.filter(e => e.type === type).length
            const data = recorded.findLast(e => e.type === 'tool/result')?.data
            const dsh = data?.message.content.map(p => p.text ?? '').join('') ?? ''
            const requests = []
            for (let i = 1; existsSync(join(scratch,`contents-${i}.json`)); ++i) requests.push(JSON.parse(readFileSync(join(scratch, `contents-${i}.json`))))
            const replies = requests.filter(c => c.some(t => t.parts.some(p => p.functionResponse?.name === hookTool)))
            const parts = replies.flat(1).flatMap(t => t.parts.map(p => ({ ...p, role:t.role })))
            const results = parts.flatMap(p => p.functionResponse?.name === hookTool ? [p.functionResponse] : [])
            const out = results[0]?.response?.output ?? results[0]?.response?.error ?? ''
            const truncated = Number(out.match(/<truncated (\d+) bytes>/)?.[1] ?? 0)
            const status = recorded.findLast(e=>e.type==='turn/end')?.data.reason.kind
            const hash = value => createHash('sha256').update(value).digest('hex')
            let steps = []
            let reconstructed = out
            if (probe === 'error' && agent.generation > 1) {
              const path = conversationStorePath(geminiDir, agent.nativeId)
              const receipt = JSON.parse(readFileSync(`${path}.checkpoints`, 'utf8').split('\n')[0])
              const group = receipt.projection.groups.find(g => g.callId === data.message.toolCallId)
              const projection = projectedError(parts, group)
              assert.equal(results[0].id, group.callId)
              assert.equal(parts.filter(p => p.functionCall?.id === group.callId).length, 1)
              steps = projection.steps
              reconstructed = projection.reconstructed
            }
            console.log(JSON.stringify({ probe, firstRead, original, canImport: agent.canImport, hooks: !!agent.invocationHooks,
              lowPressure: process.argv.includes('--low-pressure'), status, toolStatus: data?.meta?.agy?.status,
              input:Buffer.byteLength(probeData), dsh:Buffer.byteLength(dsh), firstField:Buffer.byteLength(out), steps, responses:results.length,
              preview:/^The tool's output was truncated/.test(out), partial:/^Partial read/.test(out), truncated, end:reconstructed.includes('END_TOKEN'),
              equal: dsh === reconstructed, ...(probe === 'error' && { sha256: hash(reconstructed) }),
              generation: agent.generation, calls: count('tool/call'), results: count('tool/result'), summaries: count('compaction/summary'),
              runs: existsSync(marker) ? readFileSync(marker).length : undefined }))
            assert.equal(original, !sidecar)
            if (sidecar) {
              const { readNativeReference } = await import('../../src/acp/native-sources.mjs')
              const refs = agent.stateStore.get(session.id).nativeReferences
              const receipt = refs.find(r => r.type === 'output' && r.callId === data.message.toolCallId)
              assert.ok(receipt, JSON.stringify(agent.nativeStatus.sourceIssues))
              assert.equal(receipt.sha256, hash(probeData))
              assert.equal(receipt.bytes, Buffer.byteLength(probeData))
              assert.equal(readNativeReference({ ...agent._nativeProfile(), nativeId: receipt.nativeId }, receipt), probeData)
              const visible = session.deriveMessages().filter(m => m.role === 'tool')
              assert.equal(visible.length, 1)
              assert.equal(dsh, probeData)
              assert.equal(readFileSync(marker,'utf8'),'x')
              assert.equal(count('tool/call'), 1)
              assert.equal(count('tool/result'), 2)
              assert.equal(count('compaction/summary'), 0)
              assert.equal(status, 'completed')
              assert.equal(agent.generation, 2)
              assert.equal(results.length, 1)
              assert.equal(results[0].id, receipt.callId)
              assert.equal(parts.filter(p => p.functionCall?.id === receipt.callId).length, 1)
              const payload = [out, ...parts.flatMap(p => p.text?.startsWith('[agy2dsh:v1 role=tool') ? [p.text] : [])]
                .map(t => t.replace(/^\[agy2dsh:v1 [^\n]*\]\n/, '')).join('')
              assert.equal(hash(payload), receipt.sha256)
              console.log(JSON.stringify({ verifiedOutput: receipt.sha256, parts: 2, toolRuns: 1 }))
              continue
            }
            assert.equal(status,'completed')
            assert.equal(agent.canImport,true)
            assert.equal(sourceCalls,0)
            assert.equal(count('compaction/summary'),0)
            assert.equal(count('turn/start'),1)
            assert.equal(data?.meta?.agy?.status, probe === 'error' ? 'failed' : 'completed')
            if (probe === 'command' || nativeMcp) assert.equal(readFileSync(marker,'utf8'),'x')
            assert.equal(count('tool/call'), firstRead ? 2 : 1)
            assert.equal(count('tool/result'), firstRead ? 2 : 1)
            if (firstRead) assert.equal(parts.filter(p => p.functionResponse?.name === 'read' && p.functionResponse.response.output.includes('Small first result')).length,1)
            assert.equal(results.length, 1)
            assert.equal(replies.length, 1)
            if (probe === 'error') {
              assert.ok(dsh === probeData && !truncated && dsh === reconstructed)
              assert.equal(agent.generation, 2)
              assert.equal(count('developer/message'), 1)
              assert.equal(count('user/message'), 1)
            } else {
              assert.equal(agent.generation, 1)
              assert.ok(dsh === out && Buffer.byteLength(dsh) < 48_000)
              assert.ok(probe === 'read' ? dsh.includes('46080-byte limit') : dsh.startsWith("The tool's output was truncated"))
            }
            continue
          }
          if (failCandidate || cancelHandoff) {
            const outcome = recorded.findLast(e=>e.type==='turn/end')?.data.reason.kind
            if (failCandidate) console.log(`Candidate failure observation: rejected=${existsSync(join(scratch,'candidate-rejected'))}; outcome=${outcome}; generation=${agent.generation}`)
            assert.equal(outcome,cancelHandoff?'aborted':'error')
            assert.equal(sourceCalls,1)
            assert.equal(agent.generation,1)
            assert.equal(existsSync(marker),!cancelHandoff)
            assert.equal(existsSync(join(scratch,'old-inference-forwarded')),false)
            assert.equal(recorded.filter(e=>e.type==='tool/call').length,1)
            const results = recorded.filter(e=>e.type==='tool/result')
            assert.equal(results.length,1)
            assert.equal(results[0].data.message.toolCallId,recorded.find(e=>e.type==='tool/call').data.callId)
            assert.equal(results[0].data.message.isError,cancelHandoff)
            if (failCandidate) {
              assert.equal(existsSync(join(scratch,'candidate-rejected')),true)
              assert.equal(existsSync(join(scratch,'candidate-result')),false)
              assert.ok(session.deriveMessages().some(m=>m.role==='tool' && m.content.some(b=>b.text?.includes('FIXTURE_NATIVE_OUTPUT'))),
                'the retained DSH tool result must contain the terminal output')
              agent.send('FIXTURE_NEXT_TURN: recover from the saved checkpoint without running tools.')
              await agent.whenIdle()
              assert.equal(session.snapshotEvents().findLast(e=>e.type==='turn/end')?.data.reason.kind,'completed')
              assert.equal(agent.generation,2)
              assert.equal(sourceCalls,1,'recovery must not summarize the committed checkpoint again')
              if (agent.canImport) {
                const parts = JSON.parse(readFileSync(join(scratch,'first-candidate.json'))).flatMap(t => t.parts)
                const recovered = parts.flatMap(p => p.functionResponse ?? [])
                assert.equal(recovered.length, 1)
                assert.equal(recovered[0].id, results[0].data.message.toolCallId)
                assert.match(recovered[0].response.output, /FIXTURE_NATIVE_OUTPUT/)
              } else assert.ok(existsSync(join(scratch,'candidate-result')),'recovery must deliver the original terminal output')
              assert.equal(readFileSync(started,'utf8'),'s')
              assert.equal(readFileSync(marker,'utf8'),'x','recovery must not rerun the original command')
            }
            console.log(`${cancelHandoff?'User cancellation':'Candidate failure'} kept both inference and task ownership consistent: PASS`)
            continue
          }
          output=recorded.filter(e=>e.type==='assistant/message')
            .flatMap(e=>e.data.message.content).filter(block=>block.type==='text').map(b=>b.text).join('')
          if (toolCancel) output='MOCK_AGY_BYOK_OK'
          if (!toolCancel) assert.equal(recorded.findLast(e=>e.type==='turn/end')?.data.reason.kind,'completed')
          if (useHooks) {
            assert.equal(sourceCalls,hookPressure ? 1 : 0)
            assert.equal(recorded.filter(e=>e.type==='turn/start').length,1)
            assert.equal(recorded.filter(e=>e.type==='step/start').length,hookImage || hookSkip ? 1 : 2)
            const results = recorded.filter(e=>e.type==='tool/result')
            if (hookImage) await verifyNativeImage({ results, session, agent, attachments: ctx.attachments, png })
            else assert.equal(results.length,hookArgs.length)
            assert.equal(new Set(results.map(e=>e.data.message.toolCallId)).size,hookArgs.length)
            assert.ok(results.every(e=>e.data.meta.agy.name===hookTool && e.data.meta.agy.status==='completed'))
            const notice = recorded.find(e=>e.type==='developer/message' && e.data.message.source?.kind==='agy-native-handoff')
            const projected = agent.canImport && !hookImage && !hookSkip
            if (hookImage || hookSkip) {
              assert.equal(notice,undefined)
              assert.equal(agent.generation,1)
              assert.ok(existsSync(join(scratch,'old-inference-forwarded')))
              console.log(`${hookImage ? 'Verified native PNG and normalized DSH image' : 'Below pressure threshold'}, kept the original prompt: PASS`)
            } else {
              const summary = recorded.filter(e => e.type === 'compaction/summary')
              assert.equal(summary.length, 1)
              assert.deepEqual(summary[0].data.shadowedSeqs, [recorded.find(e => e.type === 'user/message').seq])
              assert.ok(summary[0].seq > results.at(-1).seq)
              for (const result of results) {
                assert.ok(notice.data.message.content.some(p=>p.text?.includes(JSON.stringify(result.data.message.toolCallId))))
              }
              assert.equal(agent.generation,2)
              if (hookWrite) {
                assert.equal(readFileSync(sample,'utf8'),'FIXTURE_NATIVE_OUTPUT')
                assert.deepEqual(results[0].data.meta.agy.rawOutput,{})
                assert.ok(results[0].data.message.content.some(p=>p.text==='{}'))
                if (!projected) assert.ok(existsSync(join(scratch,'candidate-json')))
              } else if (!projected) assert.ok(existsSync(join(scratch,'candidate-result')))
              if (hookMulti && !projected) assert.ok(existsSync(join(scratch,'second-result')))
              if (projected) {
                const turns = JSON.parse(readFileSync(join(scratch,'first-candidate.json')))
                const parts = turns.flatMap(t => t.parts)
                const calls = parts.flatMap(p => p.functionCall ?? [])
                const responses = parts.flatMap(p => p.functionResponse ?? [])
                const request = turns.filter(c => c.role === 'user').flatMap(c => c.parts.map(p => p.text ?? '')).join('')
                assert.ok(request.includes(digest) && !request.includes('FIXTURE_OLD_INPUT_END'))
                assert.equal(request.split(activeInput).length, 2)
                const retained = session.deriveMessages().filter(m => m.role === 'tool').map(m => m.toolCallId)
                assert.ok(retained.length)
                assert.deepEqual(calls.map(c => c.id).sort(), [...retained].sort())
                assert.deepEqual(responses.map(r => r.id), retained)
                const input = parts.filter(p => p.text?.includes(`agy-acp/${hookTool}`)).map(p => p.text).join('')
                assert.ok(input && !input.includes('conversation-checkpoint'))
                for (const { data: { message } } of results) {
                  const original = message.content.map(p => p.text).join('')
                  const result = responses.find(r => r.id === message.toolCallId)
                  // The real compactor may retain only the second pair. Results
                  // removed by it belong in the existing handoff notice exactly once.
                  if (retained.includes(message.toolCallId)) assert.equal(result.response.output, original)
                  assert.equal(input.split(original).length - 1, result ? 0 : 1)
                }
                console.log(`Verified ${retained.length} retained structured pairs and ${results.length-retained.length} handoff-only results`)
              }
              assert.equal(existsSync(join(scratch,'old-inference-forwarded')),false)
              const continuedId = agent.nativeId
              agent.send('FIXTURE_NEXT_TURN: acknowledge without running tools.')
              await agent.whenIdle()
              assert.equal(session.snapshotEvents().findLast(e=>e.type==='turn/end')?.data.reason.kind,'completed')
              assert.equal(agent.nativeId,continuedId)
              assert.equal(sourceCalls,1)
              console.log(`Official invocation hooks, ${hookArgs.length} ${hookTool}, rawOutput=${typeof results[0].data.meta.agy.rawOutput}, DSH checkpoint and continuation: PASS`)
            }
            assert.equal(existsSync(join(scratch,'candidate-function-response')),projected)
          } else if (handoff) {
            assert.equal(sourceCalls,1)
            assert.equal(recorded.filter(e=>e.type==='turn/start').length,1)
            assert.equal(recorded.filter(e=>e.type==='step/start').length,2,
              `summary=${sourceCalls}; successful=${recorded.filter(e=>e.type==='compaction/end'&&!e.data.error).length}; result=${recorded.filter(e=>e.type==='tool/result').map(e=>[e.data.name,e.data.meta?.agy?.name,typeof e.data.meta?.agy?.rawOutput?.exit_code,typeof e.data.meta?.agy?.rawOutput?.output].join('/')).join(',')}; oldForwarded=${existsSync(join(scratch,'old-inference-forwarded'))}`)
            assert.equal(recorded.filter(e=>e.type==='compaction/end'&&!e.data.error).length,1)
            const receipts=recorded.filter(e=>e.type==='tool/result'&&e.data.meta?.agy?.rawOutput?.exit_code!==undefined)
            assert.equal(receipts.length,commands.length,'one real terminal receipt per admitted native call')
            assert.equal(new Set(receipts.map(e=>e.data.message.toolCallId)).size,commands.length)
            assert.equal(receipts[0].data.meta.agy.rawOutput.exit_code,0)
            assert.match(receipts[0].data.meta.agy.rawOutput.output,/FIXTURE_NATIVE_OUTPUT/)
            const notice=recorded.find(e=>e.type==='developer/message'&&e.data.message.source?.kind==='agy-native-handoff')
            assert.ok(notice,'the continuation must be labelled as old-task history')
            assert.match(JSON.stringify(notice.data.message.content),/agy-acp\/run_command/)
            assert.equal(agent.generation, 2)
            assert.equal(agent.previousNativeIds.length,1)
            assert.notEqual(agent.nativeId,agent.previousNativeIds[0].nativeId)
            assert.ok(existsSync(join(scratch,'candidate-result')))
            assert.equal(existsSync(join(scratch,'old-inference-forwarded')),false)
            assert.equal(readFileSync(marker,'utf8'),'x'.repeat(commands.length))
            assert.equal(readFileSync(started,'utf8'),'s'.repeat(commands.length))
            // The replay to the new ACP session is labelled history text, not a
            // fabricated functionResponse from the retired native call.
            assert.equal(existsSync(join(scratch,'candidate-function-response')),false)
            const continuedId = agent.nativeId
            agent.send('FIXTURE_NEXT_TURN: acknowledge without running tools.')
            await agent.whenIdle()
            assert.equal(session.snapshotEvents().findLast(e=>e.type==='turn/end')?.data.reason.kind,'completed')
            assert.equal(agent.nativeId,continuedId)
            assert.equal(agent.generation,2)
            assert.equal(sourceCalls,1)
            assert.equal(readFileSync(marker,'utf8'),'x'.repeat(commands.length))
          }
          if (toolGate && !toolCancel) {
            assert.equal(session.snapshotEvents().filter(e=>e.type==='tool/call').length,useHooks ? hookArgs.length : commands.length)
            // Native jobs may include a completion notice as well as model
            // text. For this mode only the fixed marker is relevant.
            assert.match(output,/MOCK_AGY_BYOK_OK/)
            output='MOCK_AGY_BYOK_OK'
          }
        } finally { await agent.dispose() }
      }
      assert.equal(output.trim(),'MOCK_AGY_BYOK_OK')
      console.log(mode+': PASS')
    } catch (error) {
      if (retention || (sidecar || hookImage) && error instanceof assert.AssertionError) throw error
      if (handoff && error instanceof assert.AssertionError) console.log(`Fixture assertion at line ${error.stack?.match(/real-agy-loopback-smoke\.mjs:(\d+):/)?.[1] ?? '?'} ${error.message.startsWith('summary=') ? error.message.split('\n')[0] : ''}`)
      if (overlap) console.log(`Overlap fixture failed: ${error.code ?? error.name}; line=${error.stack?.match(/real-agy-loopback-smoke\.mjs:(\d+):/)?.[1] ?? '?'}`)
      if (toolGate) console.log(`Tool fixture: reached=${existsSync(join(scratch,'reached'))}; finished=${existsSync(marker)}`)
      console.log(mode+': NOT VERIFIED (marker or driver status)')
      process.exitCode=1
    }
  }
  console.log('Mock matching HTTP requests: '+stderr.join('').split('\n').filter(l=>l.startsWith('{"method":"POST"')).length)
} finally {
  server.kill('SIGTERM')
  await serverClosed
  rmSync(scratch,{recursive:true,force:true})
}
