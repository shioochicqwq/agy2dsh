import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test, { mock } from 'node:test'
import { agyEnv, openAgyAcp } from '../src/acp/agy-acp.mjs'
import { AgyBridgeHost } from '../src/acp/agy-bridge-host.mjs'
import { NATIVE_COMPACT_MAX_OVERRIDE, agyTranscriptDir } from '../src/acp/agy-compactor.mjs'
import { AgyStateStore } from '../src/acp/state-store.mjs'
import { DEFAULT_CONFIG, normalizeConfig } from '../src/config.mjs'
import { AgyAcpAgent } from '../src/dsh-plugin/acp-agent.mjs'
import { createAgyLlmAdapter } from '../src/dsh-plugin/llm-provider.mjs'

function createMockChild() {
  const child = new EventEmitter()
  child.pid = 424242
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.exitCode = null
  child.signalCode = null
  child.killed = false
  child.kill = () => {
    child.killed = true
    child.exitCode = 0
    child.emit('exit', 0, null)
    child.emit('close', 0, null)
  }
  const sent = []
  let buf = ''
  child.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line) sent.push(JSON.parse(line))
    }
  })
  const pushStdout = (msg) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
  return { child, sent, pushStdout }
}

test('agy-acp.mjs: normal prompt survives >30min silence while ordinary RPCs, explicit deadline & exit still trigger cleanly', async () => {
  assert.equal(DEFAULT_CONFIG.acp.turnTimeoutMs, 0)
  assert.equal(DEFAULT_CONFIG.compactor.nativeAutoCompactOverride, NATIVE_COMPACT_MAX_OVERRIDE)
  assert.deepEqual(
    agyEnv({ HOME: '/a', PATH: '/bin', DSH_SECRET: 'x', AGY_CLI_AUTO_COMPACT_OVERRIDE: '85%' }),
    { HOME: '/a', PATH: '/bin', AGY_CLI_AUTO_COMPACT_OVERRIDE: '85%' },
  )

  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    // 1) Unbounded session/prompt survives 60 minutes with zero ACP frames
    const { child, sent, pushStdout } = createMockChild()
    const conn = openAgyAcp({
      executable: '/fake/agy',
      cwd: '/tmp',
      spawnChild: () => child,
    })
    const promptPromise = conn.request('session/prompt', { sessionId: 's1', prompt: [] }, null)
    mock.timers.tick(60 * 60_000)
    assert.equal(child.killed, false)
    pushStdout({ id: sent[0].id, result: { stopReason: 'end_turn' } })
    assert.equal((await promptPromise).stopReason, 'end_turn')
    conn.close()

    // 2) Ordinary RPC keeps finite 60s timeout
    const rpcMock = createMockChild()
    const rpcConn = openAgyAcp({ executable: '/fake/agy', cwd: '/tmp', spawnChild: () => rpcMock.child })
    const initPromise = rpcConn.request('initialize', { protocolVersion: 1 })
    mock.timers.tick(60_000)
    await assert.rejects(initPromise, { code: 'agy-acp-timeout', status: 504 })

    // 3) Process exit rejects unbounded prompt immediately
    const exitMock = createMockChild()
    const exitConn = openAgyAcp({ executable: '/fake/agy', cwd: '/tmp', spawnChild: () => exitMock.child })
    const exitPrompt = exitConn.request('session/prompt', { sessionId: 's1', prompt: [] }, null)
    exitMock.child.emit('exit', 1, null)
    await assert.rejects(exitPrompt, { code: 'agy-disconnected', status: 502 })
  } finally {
    mock.timers.reset()
  }
})

test('AgyAcpAgent: AGY Native baseline omits AGY_CLI_AUTO_COMPACT_OVERRIDE; external mode passes 100%, uses null prompt timeout, and emits real 0 post-compaction context', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy2dsh-tcc-'))
  try {
    const geminiDir = join(root, 'gemini')
    mkdirSync(geminiDir, { recursive: true })
    const stateStore = new AgyStateStore(join(root, 'state.json'))
    const connectCalls = []
    const promptTimeouts = []
    let rotationNum = 0

    const fakeConnect = ({ extraEnv, onUpdate }) => {
      connectCalls.push({ extraEnv })
      let nativeId
      return {
        request(method, params, timeout, opts) {
          if (method === 'initialize') {
            return Promise.resolve({
              protocolVersion: 1,
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.26' },
              agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
            })
          }
          if (method === 'session/new') {
            nativeId = `nat-${++rotationNum}`
            return Promise.resolve({ sessionId: nativeId, configOptions: [] })
          }
          if (method === 'session/close') return Promise.resolve({})
          if (method === 'session/prompt') {
            promptTimeouts.push({ timeout, opts })
            if (rotationNum === 3) {
              // Summarizer turn
              const summary = [
                '## Primary Request and Intent',
                '- Validate external compaction reset and native threshold override.',
                '## Key Technical Concepts',
                '- Preserve AGY Native baseline when external compaction is disabled.',
                '## Files and Code',
                '- src/dsh-plugin/acp-agent.mjs',
                '## Errors and Fixes',
                '- (none)',
                '## Pending Jobs',
                '- (none)',
                '## Current Work',
                '- Compaction checkpoint test.',
                '## Next Step',
                '- Done.',
                '## Critical Context',
                '- Zero occupancy emitted via request/context.',
              ].join('\n')
              onUpdate?.({ sessionId: nativeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: summary } } })
              return Promise.resolve({ stopReason: 'end_turn' })
            }
            if (rotationNum === 4) {
              onUpdate?.({ sessionId: nativeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Ready.' } } })
              return Promise.resolve({ stopReason: 'end_turn' })
            }
            onUpdate?.({ sessionId: nativeId, update: { sessionUpdate: 'usage_update', used: 0, size: 1048576 } })
            onUpdate?.({ sessionId: nativeId, update: { sessionUpdate: 'usage_update', used: 12000, size: 1048576 } })
            onUpdate?.({ sessionId: nativeId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello.' } } })
            const tDir = agyTranscriptDir(nativeId, geminiDir)
            mkdirSync(tDir, { recursive: true })
            writeFileSync(join(tDir, 'transcript.jsonl'), [
              JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>Hi</USER_REQUEST>' }),
              JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Hello.', input_tokens: 4000, cache_read_tokens: 8000, output_tokens: 20 }),
            ].join('\n') + '\n')
            return Promise.resolve({ stopReason: 'end_turn' })
          }
          return Promise.reject(new Error(`unexpected ${method}`))
        },
        notify() {},
        respond() {},
        close() {},
        shutdown() { return Promise.resolve() },
      }
    }

    const makeSession = (id) => {
      const appended = []
      return {
        id,
        header: { cwd: root },
        appended,
        snapshotEvents: () => appended,
        append(type, data) {
          const ev = { seq: appended.length + 1, type, data }
          appended.push(ev)
          return ev
        },
      }
    }

    // 1) AGY Native default baseline (compactor.mode = 'native'): NO override injected!
    const nativeSession = makeSession('sess-native')
    const nativeAgent = new AgyAcpAgent({
      ctx: { get: () => undefined },
      agentCtx: {},
      session: nativeSession,
      config: normalizeConfig({ acp: { executable: '/fake/agy', geminiDir } }),
      stateStore,
      presetId: 'agy-native',
      connect: fakeConnect,
    })
    nativeAgent.send('hello')
    await nativeAgent.whenIdle()
    assert.equal(connectCalls[0].extraEnv, undefined, 'AGY Native baseline must not inject AGY_CLI_AUTO_COMPACT_OVERRIDE')
    assert.deepEqual(promptTimeouts[0], { timeout: null, opts: { resetOnActivity: false } })
    const nativeCtxEvents = nativeSession.appended.filter((e) => e.type === 'request/context')
    assert.equal(nativeCtxEvents[0].data.usedTokens, 0, 'real 0 usage_update is recorded in request/context')
    assert.equal(nativeCtxEvents[1].data.usedTokens, 12000)
    await nativeAgent.dispose()

    // 2) External compactor enabled: passes AGY_CLI_AUTO_COMPACT_OVERRIDE='100%' and resets request/context to 0 after compaction!
    const extSession = makeSession('sess-external')
    const extAgent = new AgyAcpAgent({
      ctx: { get: () => undefined },
      agentCtx: {},
      session: extSession,
      config: normalizeConfig({
        acp: { executable: '/fake/agy', geminiDir },
        compactor: { mode: 'external', thresholdTokens: 10_000 },
      }),
      stateStore,
      presetId: 'agy-native',
      connect: fakeConnect,
    })
    extAgent.send('compact me')
    await extAgent.whenIdle()
    assert.deepEqual(connectCalls[1].extraEnv, { AGY_CLI_AUTO_COMPACT_OVERRIDE: '100%' })
    const extCtxEvents = extSession.appended.filter((e) => e.type === 'request/context')
    assert.equal(extCtxEvents.at(-1).data.usedTokens, 0, 'post-compaction emits standard DSH request/context reset with usedTokens: 0')
    assert.equal(extCtxEvents.at(-1).data.contextWindow, 1048576)
    await extAgent.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('AgyBridgeHost & LlmAdapter: tracks real per-model contextWindow from usage_update.size without double-counting cached tokens', async () => {
  let capturedTransportOpts
  const adapter = createAgyLlmAdapter(
    { acp: { executable: '/fake/agy' } },
    {
      enableLiveProbe: false,
      startTransport: async (opts) => {
        capturedTransportOpts = opts
        return {
          pid: 9999,
          exited: new Promise(() => {}),
          close() {},
          sessionMcpServers: [],
          hasEagerBridge: false,
          hasLazyBridge: false,
          connection: {
            initialize: async () => ({ protocolVersion: 1 }),
            newSession: async () => ({
              sessionId: 'conv-1',
              configOptions: [
                {
                  id: 'model',
                  category: 'model',
                  currentValue: 'claude-sonnet-5-5',
                  options: [{ value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }],
                },
              ],
            }),
            loadSession: async () => ({ configOptions: [] }),
            closeSession: async () => ({}),
            setSessionConfigOption: async () => ({ configOptions: [] }),
            cancel: async () => {},
            prompt: async ({ sessionId }) => {
              opts.onUpdate({
                sessionId,
                update: { sessionUpdate: 'usage_update', used: 14320, size: 1_000_000 },
              })
              opts.onUpdate({
                sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } },
              })
              return {
                stopReason: 'end_turn',
                // Case where inputTokens already includes cachedReadTokens (totalTokens = 14320 + 410 + 180 = 14910)
                usage: {
                  inputTokens: 14320,
                  cachedReadTokens: 10000,
                  outputTokens: 410,
                  thoughtTokens: 180,
                  totalTokens: 14910,
                },
              }
            },
          },
        }
      },
    },
  )

  const chunks = []
  for await (const chunk of adapter.stream({
    sessionId: 'dsh-s1',
    provider: 'antigravity-acp',
    model: 'claude-sonnet-5-5',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })) {
    chunks.push(chunk)
  }

  assert.equal(capturedTransportOpts.turnTimeoutMs, 0)
  assert.equal(capturedTransportOpts.nativeAutoCompactOverride, '100%')
  const usageChunk = chunks.find((c) => c.type === 'usage')
  assert.equal(usageChunk.usage.inputTokens, 4320, 'no double-counting when inputTokens includes cachedReadTokens')
  assert.equal(usageChunk.usage.cacheReadTokens, 10000)
  assert.equal(usageChunk.usage.totalTokens, 14910)

  const resolved = await adapter.resolveModel('antigravity-acp', 'claude-sonnet-5-5')
  assert.equal(resolved.context.contextWindow, 1_000_000, 'resolveModel returns real ACP-observed model capacity')
  await adapter.disposeAll()
})
