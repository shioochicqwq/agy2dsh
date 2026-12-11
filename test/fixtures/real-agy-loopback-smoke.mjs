import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { AgyAcpAgent } from '../../src/dsh-plugin/acp-agent.mjs'
import { AgyStateStore } from '../../src/acp/state-store.mjs'
import { createAgyLlmAdapter } from '../../src/dsh-plugin/llm-provider.mjs'
import { normalizeConfig } from '../../src/config.mjs'

const [bin, serverScript = fileURLToPath(new URL('./agy-loopback-gemini.py', import.meta.url))] = process.argv.slice(2).filter(arg=>arg!=='--tool-gate').map(p=>resolve(p))
const toolGate = process.argv.includes('--tool-gate')
if (!bin || !serverScript || !existsSync(bin) || !existsSync(serverScript) || process.platform !== 'linux') process.exit(2)
const scratch = mkdtempSync(join(tmpdir(), 'agy2dsh-product-loopback-'))
const marker = join(scratch, 'native-tool-finished')
const approvedCommand = `sleep 3; touch ${marker}`
const toolSummary = 'Write the isolated native tool fixture marker after a short delay'
const server = spawn('/usr/bin/python3', [serverScript, '--max-requests', '12', ...(toolGate ? [
  '--hold-dir', scratch, '--fixture-tool', 'run_command', '--fixture-args', JSON.stringify({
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
    const env={HOME:home,PATH:'/usr/bin:/bin',ANTIGRAVITY_GEMINI_DIR:join(root,'state'),
      GEMINI_API_KEY:'mock-only-not-a-real-account',GOOGLE_GEMINI_BASE_URL:endpoint,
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
        const session={id:mode,header:{cwd},snapshotEvents:()=>events,append(type,data){const ev={type,data,seq:events.length+1};events.push(ev);return ev}}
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
        const agent=new AgyAcpAgent({ctx:{get:(key)=>toolGate&&key==='approval'?approval:undefined},session,config:normalizeConfig(raw),
          stateStore:new AgyStateStore(join(root,'state.json')),presetId:mode})
        try {
          agent.send(toolGate ? 'Run the fixture command once, then answer MOCK_AGY_BYOK_OK.' : text)
          if (toolGate) {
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
          output=events.filter(e=>e.type==='assistant/message')
            .flatMap(e=>e.data.message.content).filter(block=>block.type==='text').map(b=>b.text).join('')
          assert.equal(events.findLast(e=>e.type==='turn/end')?.data.reason.kind,'completed')
          if (toolGate) {
            assert.equal(events.filter(e=>e.type==='tool/call').length,1)
            // Native jobs may include a completion notice as well as model
            // text. For this mode only the fixed marker is relevant.
            assert.match(output,/MOCK_AGY_BYOK_OK/)
            output='MOCK_AGY_BYOK_OK'
          }
        } finally { await agent.dispose() }
      }
      assert.equal(output.trim(),'MOCK_AGY_BYOK_OK')
      console.log(mode+': PASS')
    } catch {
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
