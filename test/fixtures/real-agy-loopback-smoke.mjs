import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { AgyAcpAgent } from '../../src/dsh-plugin/acp-agent.mjs'
import { AgyStateStore } from '../../src/acp/state-store.mjs'
import { createAgyLlmAdapter } from '../../src/dsh-plugin/llm-provider.mjs'
import { normalizeConfig } from '../../src/config.mjs'
import { openStepLoopback } from '../../src/acp/step-loopback.mjs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'

const [bin, serverScript = fileURLToPath(new URL('./agy-loopback-gemini.py', import.meta.url))] = process.argv.slice(2).filter(arg=>!['--tool-gate','--tool-handoff','--tool-cancel'].includes(arg)).map(p=>resolve(p))
const handoff = process.argv.includes('--tool-handoff')
const toolCancel = process.argv.includes('--tool-cancel')
const toolGate = handoff || toolCancel || process.argv.includes('--tool-gate')
if (!bin || !serverScript || !existsSync(bin) || !existsSync(serverScript) || process.platform !== 'linux') process.exit(2)
const scratch = mkdtempSync(join(tmpdir(), 'agy2dsh-product-loopback-'))
const marker = join(scratch, 'native-tool-finished')
const started = join(scratch, 'native-tool-started')
const approvedCommand = toolCancel
  ? `printf s >> ${started}; sleep 6; printf FIXTURE_NATIVE_OUTPUT; printf x >> ${marker}`
  : `sleep 3; printf FIXTURE_NATIVE_OUTPUT; printf x >> ${marker}`
const toolSummary = 'Write the isolated native tool fixture marker after a short delay'
const server = spawn('/usr/bin/python3', [serverScript, '--max-requests', '12', ...(toolGate ? [
  ...(handoff ? ['--handoff-dir', scratch] : ['--hold-dir', scratch]), '--fixture-tool', 'run_command', '--fixture-args', JSON.stringify({
    CommandLine: approvedCommand, toolSummary, WaitMsBeforeAsync: 5,
  }),
] : [])], {
  env: {PATH:'/usr/bin:/bin',HOME:scratch}, stdio: ['ignore','pipe','pipe'],
})
const serverClosed = new Promise(resolve=>server.once('close',resolve))
const stderr = []
server.stderr.setEncoding('utf8')
server.stderr.on('data', c=>stderr.push(c.slice(0,4096)))
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'"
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
  for (const mode of toolGate ? ['agy-native'] : ['agy-native','agy-optimized-preview','dsh-llm-adapter']) {
    const root = join(scratch,mode), home=join(root,'home'), cwd=join(root,'workspace')
    const geminiDir=join(home,'.gemini'), cfg=join(geminiDir,'antigravity-cli')
    mkdirSync(cfg,{recursive:true});mkdirSync(cwd)
    writeFileSync(join(cfg,'settings.json'),JSON.stringify({modelProvider:'gemini'}))
    const wrapper=join(root,'fixture-agy')
    const blackhole='http://127.0.0.1:9'
    const relay = handoff ? await openStepLoopback({ upstream: endpoint, fixture: true }) : undefined
    const env={HOME:home,PATH:'/usr/bin:/bin',ANTIGRAVITY_GEMINI_DIR:join(root,'state'),
      GEMINI_API_KEY:'mock-only-not-a-real-account',GOOGLE_GEMINI_BASE_URL:relay?.origin ?? endpoint,
      HTTP_PROXY:blackhole,HTTPS_PROXY:blackhole,ALL_PROXY:blackhole,NO_PROXY:'127.0.0.1,localhost',
      http_proxy:blackhole,https_proxy:blackhole,all_proxy:blackhole,no_proxy:'127.0.0.1,localhost'}
    writeFileSync(wrapper,'#!/bin/sh\nexec env -i '+Object.entries(env).map(([k,v])=>k+'='+quote(v)).join(' ')+' '+quote(bin)+' "$@"\n',{mode:0o700})
    const raw={acp:{executable:wrapper,geminiDir,turnTimeoutMs:10_000,mcpChannelMode:'unified'},
      compactor:{nativeAutoCompactOverride:''}}
    const text='Say MOCK_AGY_BYOK_OK only. Do not use tools.'
    let output=''
    try {
      if (mode==='dsh-llm-adapter') {
        const ctx={get:(k)=>k==='sessions'?{get:()=>({header:{cwd,agentPreset:'standard'}})}:undefined}
        const adapter=createAgyLlmAdapter(raw,{ctx,enableLiveProbe:false})
        try {
          for await(const c of adapter.stream({provider:'antigravity-acp',model:'gemini-4-neon',
            sessionId:'mock-dsh',messages:[{role:'user',content:[{type:'text',text}]}],tools:[],
          })) if(c.type==='text-delta')output+=c.text
        } finally { await adapter.disposeAll() }
      } else {
        const events=[]
        let session={id:mode,header:{cwd},snapshotEvents:()=>events,append(type,data){const ev={type,data,seq:events.length+1};events.push(ev);return ev}}
        let ctx, detach, sourceCalls = 0
        if (handoff) {
          const anchor = join(process.env.AGY2DSH_DSH_ALPHA3_DIR ?? join(homedir(), '.local/lib/dsh-runtimes/0.2.3-alpha.3/app'),
            'node_modules/@deepseek-ai/dsh/package.json')
          const req = createRequire(anchor)
          const load = name => import(req.resolve('@deepseek-ai/' + name))
          const [{ Context }, { Session, SessionStore }, { SessionProjectionRegistry }, { LlmRuntime, LlmAdapter },
            { TokenMeter }, { BasicCompactionEngine }] = await Promise.all([
            'cordis','dsh-session','dsh-session-projection','dsh-llm','dsh-token-meter','dsh-compaction-basic',
          ].map(load))
          ctx = new Context()
          await ctx.plugin(SessionStore)
          await ctx.plugin(SessionProjectionRegistry)
          await ctx.plugin(LlmRuntime)
          const main = createAgyLlmAdapter(raw, { enableLiveProbe: false })
          main.resolveModel = async (provider, id) => ({ provider, id, name:id, context:{contextWindow:2048} })
          ctx.llm.registerAdapter(['antigravity-acp'], main)
          ctx.llm.registerAdapter(['fixture-summary'], new class extends LlmAdapter {
            async *stream(options) {
              assert.equal(options.purpose, 'compaction')
              assert.equal(existsSync(join(scratch,'release')), false)
              assert.equal(existsSync(marker), true)
              sourceCalls++
              yield { type:'block-start', index:0, blockType:'text' }
              yield { type:'text-delta', index:0, text:'The user needs the already running fixture command result, without repeating it.' }
              yield { type:'block-end', index:0, block:{ type:'text', text:'The user needs the already running fixture command result, without repeating it.' } }
              yield { type:'finish', reason:{kind:'stop'} }
            }
          }())
          await ctx.plugin(TokenMeter)
          await ctx.plugin(BasicCompactionEngine, { headroomTokens:128, retainTokens:1, summarizationProvider:'fixture-summary', summarizationModel:'digest' })
          session = Session.create('fixture-handoff')
          detach = ctx.sessions.enter(session)
          ctx.sessions.announce(session)
        }
        // Only the DSH Session observation surface is emulated. Product
        // AgyAcpAgent uses its real, unmodified default openAgyAcp connection.
        // Only the fixed scratch command from this local fixture may receive a
        // one-shot approval. The normal agent policy/callback is not replaced.
        let approved = false
        const approval={request:async ({reason})=>{
          if (typeof reason !== 'string' || !reason.includes(approvedCommand)) return 'rejected'
          approved = true
          return 'allowed-once'
        }}
        let barrierMarker
        const agent=new AgyAcpAgent({ctx:{get:(key)=>toolGate&&key==='approval'?approval:ctx?.get(key)},session,config:normalizeConfig(raw),
          stepBarrier: handoff ? () => {
            // AGY first emits one title/preflight generation, then the prompted
            // turn, then the generation that follows the native tool receipt.
            // Hold that third one; the first two are forwarded untouched.
            const gate = relay.holdNextGeneration({ after: 2 })
            return { ...gate, reached: gate.reached.then(value => { if (value) barrierMarker = existsSync(marker); return value }), close: relay.close }
          } : undefined,
          stateStore:new AgyStateStore(join(root,'state.json')),presetId:mode})
        try {
          agent.send(handoff ? 'Retained fixture input. '.repeat(550)+'Run the fixture command once and report the result.' :
            toolGate ? 'Run the fixture command once, then answer MOCK_AGY_BYOK_OK.' : text)
          if (toolCancel) {
            for (let i=0;i<200&&!events.some(e=>e.type==='tool/call');i++) await delay(25)
            assert.ok(events.some(e=>e.type==='tool/call'),'the native command was not admitted')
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
          if (toolGate && !handoff && !toolCancel) {
            for (let i=0;i<100&&!existsSync(join(scratch,'reached'));i++) await delay(50)
            assert.ok(existsSync(join(scratch,'reached')), 'generation did not reach the fixture gate')
            assert.equal(approved,true,'only the isolated command may be approved')
            assert.equal(existsSync(marker),false,'fixture command must still be running when generation reaches the gate')
            for (let i=0;i<100&&!existsSync(marker);i++) await delay(50)
            assert.ok(existsSync(marker),'native background command did not complete while generation was held')
            assert.equal(events.some(e=>e.type==='turn/end'),false)
            writeFileSync(join(scratch,'release'),'')
            console.log('Native tool finished while old generation was held: PASS')
          }
          await agent.whenIdle()
          const recorded = session.snapshotEvents()
          if (handoff) {
            const reason = recorded.findLast(e=>e.type==='turn/end')?.data.reason
            const message = reason?.error?.message ?? ''
            if (reason?.kind !== 'completed') console.log(`Handoff error tag: ${message.replace(/[^A-Za-z0-9_.$ ():-]/g,'?').slice(0,120)}`)
            if (reason?.kind !== 'completed') console.log(`Handoff diagnostic: summary=${sourceCalls}; candidate=${agent.generation}; events=${recorded.map(e=>e.type).join(',')}; code=${reason?.error?.code}; stage=${/surface|source|message/i.test(message)?'session':/retire|acknowledge/i.test(message)?'retire':/timeout/i.test(message)?'timeout':/token|meter|context/i.test(message)?'pricing':'other'}`)
          }
          output=recorded.filter(e=>e.type==='assistant/message')
            .flatMap(e=>e.data.message.content).filter(block=>block.type==='text').map(b=>b.text).join('')
          if (toolCancel) output='MOCK_AGY_BYOK_OK'
          if (!toolCancel) assert.equal(recorded.findLast(e=>e.type==='turn/end')?.data.reason.kind,'completed')
          if (handoff) {
            assert.equal(sourceCalls,1)
            assert.equal(recorded.filter(e=>e.type==='turn/start').length,1)
            assert.equal(recorded.filter(e=>e.type==='step/start').length,2,
              `summary=${sourceCalls}; successful=${recorded.filter(e=>e.type==='compaction/end'&&!e.data.error).length}; result=${recorded.filter(e=>e.type==='tool/result').map(e=>[e.data.name,e.data.meta?.agy?.name,typeof e.data.meta?.agy?.rawOutput?.exit_code,typeof e.data.meta?.agy?.rawOutput?.output].join('/')).join(',')}; oldForwarded=${existsSync(join(scratch,'old-inference-forwarded'))}`)
            assert.equal(recorded.filter(e=>e.type==='compaction/end'&&!e.data.error).length,1)
            assert.equal(barrierMarker,false,'the native command must still be running when its next generation is held')
            const receipts=recorded.filter(e=>e.type==='tool/result'&&e.data.meta?.agy?.rawOutput?.exit_code!==undefined)
            assert.equal(receipts.length,1,'exactly one real terminal native receipt')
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
            assert.equal(readFileSync(marker,'utf8'),'x')
            // The replay to the new ACP session is labelled history text, not a
            // fabricated functionResponse from the retired native call.
            assert.equal(existsSync(join(scratch,'candidate-function-response')),false)
          }
          if (toolGate && !toolCancel) {
            assert.equal(recorded.filter(e=>e.type==='tool/call').length,1)
            // Native jobs may include a completion notice as well as model
            // text. For this mode only the fixed marker is relevant.
            assert.match(output,/MOCK_AGY_BYOK_OK/)
            output='MOCK_AGY_BYOK_OK'
          }
        } finally { await agent.dispose(); detach?.(); await ctx?.fiber.dispose() }
      }
      assert.equal(output.trim(),'MOCK_AGY_BYOK_OK')
      console.log(mode+': PASS')
    } catch (error) {
      if (handoff && error instanceof assert.AssertionError) console.log(`Fixture assertion at line ${error.stack?.match(/real-agy-loopback-smoke\.mjs:(\d+):/)?.[1] ?? '?'} ${error.message.startsWith('summary=') ? error.message.split('\n')[0] : ''}`)
      if (toolCancel) console.log(`Cancel fixture: ${error.message}; started=${existsSync(started)}; finished=${existsSync(marker)}`)
      if (toolGate) console.log(`Tool fixture: reached=${existsSync(join(scratch,'reached'))}; finished=${existsSync(marker)}`)
      console.log(mode+': NOT VERIFIED (marker or driver status)')
      process.exitCode=1
    } finally {
      await relay?.close()
    }
  }
  console.log('Mock matching HTTP requests: '+stderr.join('').split('\n').filter(l=>l.startsWith('{"method":"POST"')).length)
} finally {
  server.kill('SIGTERM')
  await serverClosed
  rmSync(scratch,{recursive:true,force:true})
}
