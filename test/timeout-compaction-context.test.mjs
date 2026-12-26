import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test, { mock } from 'node:test'
import { agyEnv, openAgyAcp } from '../src/acp/agy-acp.mjs'
import { AgyBridgeHost } from '../src/acp/agy-bridge-host.mjs'
import { AgyStateStore } from '../src/acp/state-store.mjs'
import { DEFAULT_CONFIG, normalizeConfig } from '../src/config.mjs'
import { createAgyLlmAdapter, getCompactionFallbackRoute } from '../src/dsh-plugin/llm-provider.mjs'
import { nodeRuntimeEnv } from '../src/node-runtime.mjs'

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
  assert.deepEqual(
    agyEnv({ HOME: '/a', PATH: '/bin', DSH_SECRET: 'x', AGY_CLI_AUTO_COMPACT_OVERRIDE: '85%' }),
    { HOME: '/a', PATH: '/bin' },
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

test('agyEnv keeps the Windows OS baseline needed to spawn and persist native AGY state', () => {
  const windows = agyEnv({
    Path: 'C:\\Windows\\System32',
    HOME: 'C:\\Users\\dev',
    USERPROFILE: 'C:\\Users\\dev',
    HOMEDRIVE: 'C:',
    HOMEPATH: '\\Users\\dev',
    USERNAME: 'dev',
    SystemRoot: 'C:\\Windows',
    WINDIR: 'C:\\Windows',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    APPDATA: 'C:\\Users\\dev\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
    TEMP: 'C:\\Users\\dev\\AppData\\Local\\Temp',
    TMP: 'C:\\Users\\dev\\AppData\\Local\\Temp',
    LANG: 'C.UTF-8',
    DSH_SECRET: 'do-not-forward',
    DEEPSEEK_API_KEY: 'do-not-forward',
  }, 'win32')
  assert.deepEqual(windows, {
    Path: 'C:\\Windows\\System32',
    HOME: 'C:\\Users\\dev',
    USERPROFILE: 'C:\\Users\\dev',
    HOMEDRIVE: 'C:',
    HOMEPATH: '\\Users\\dev',
    USERNAME: 'dev',
    SystemRoot: 'C:\\Windows',
    WINDIR: 'C:\\Windows',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    APPDATA: 'C:\\Users\\dev\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
    TEMP: 'C:\\Users\\dev\\AppData\\Local\\Temp',
    TMP: 'C:\\Users\\dev\\AppData\\Local\\Temp',
    LANG: 'C.UTF-8',
  })
})

test('Desktop Electron runs MCP helper scripts as Node instead of opening another app', () => {
  assert.deepEqual(nodeRuntimeEnv({}), [])
  assert.deepEqual(nodeRuntimeEnv({ electron: '41.0.0', node: '24.22.3' }),
    [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }])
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
  assert.equal('nativeAutoCompactOverride' in capturedTransportOpts, false)
  const usageChunk = chunks.find((c) => c.type === 'usage')
  assert.equal(usageChunk.usage.inputTokens, 4320, 'no double-counting when inputTokens includes cachedReadTokens')
  assert.equal(usageChunk.usage.cacheReadTokens, 10000)
  assert.equal(usageChunk.usage.totalTokens, 14910)

  const resolved = await adapter.resolveModel('antigravity-acp', 'claude-sonnet-5-5')
  assert.equal(resolved.context.contextWindow, 180_000, 'resolveModel clamps Claude capacity to prior local window with original-mode 90% headroom')
  await adapter.disposeAll()
})

test('AGY auxiliary compaction resolves DSH request image data, not byte length', async () => {
  const data = Uint8Array.from([1, 2, 3, 4])
  const ref = { attachmentId: 'sha256:fixture', mediaType: 'image/png', bytes: 4, width: 1, height: 1 }
  const reads = []
  const disposals = []
  let resolved
  const adapter = createAgyLlmAdapter({}, {
    enableLiveProbe: false,
    ctx: { get: (key) => key === 'attachments' ? {
      async readImageRequest(image, target) {
        reads.push({ image, target })
        return { data, bytes: data.byteLength, mediaType: 'image/png' }
      },
    } : undefined },
    createHost: () => ({
      async *stream(options, { resolveImage }) {
        resolved = await resolveImage(ref)
        yield { type: 'text-delta', text: 'summary' }
      },
      async dispose(options) { disposals.push(options) },
    }),
  })
  for await (const chunk of adapter.stream({
    sessionId: 'summary-test',
    provider: 'antigravity-acp',
    model: 'claude-sonnet-5-5',
    purpose: 'compaction',
    messages: [{ role: 'user', content: [{ type: 'image', attachment: ref }] }],
  })) {}
  assert.deepEqual(resolved, { data: 'AQIDBA==', mimeType: 'image/png' })
  assert.equal(reads.length, 1)
  assert.deepEqual(disposals, [{ deleteOwned: true }])
  assert.equal(adapter.getSessionHost('summary-test'), undefined)
})

test('AGY compaction that overflows the replay budget is summarized by the fallback route', async () => {
  const overflow = {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: {
        code: 'CONTEXT_WINDOW_EXCEEDED',
        message: 'Antigravity CLI conversation replay is 154629 bytes, above the 150000-byte limit. Compact the conversation or start a new session; the prompt was not sent.',
      },
    },
  }
  const delegated = []
  const disposals = []
  const summary = [
    { type: 'text-delta', text: '<compacted-summary>' },
    { type: 'text-delta', text: 'work so far' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const makeAdapter = (config, { defaultSelection } = {}) => createAgyLlmAdapter(config, {
    enableLiveProbe: false,
    ctx: {
      get: (key) => key === 'agentDefaultModel' && defaultSelection
        ? { currentSelection: () => defaultSelection }
        : undefined,
      llm: {
        async *stream(request) {
          delegated.push(request)
          yield* summary
        },
      },
    },
    createHost: () => ({
      async *stream() {
        yield overflow
      },
      async dispose(options) { disposals.push(options) },
    }),
  })
  const request = {
    sessionId: 'conv-overflow',
    provider: 'antigravity-acp',
    model: 'claude-opus-5-5',
    purpose: 'compaction',
    system: 'system prompt',
    maxTokens: 4096,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'long history' }] }],
  }
  const collect = async (adapter, options = request) => {
    const chunks = []
    for await (const chunk of adapter.stream(options)) chunks.push(chunk)
    return chunks
  }

  // 1. Configured fallback route replaces the failed AGY summary, not the error.
  const configured = makeAdapter({ compactor: { fallbackProvider: 'deepseek-official', fallbackModel: 'deepseek-flash' } })
  const chunks = await collect(configured)
  assert.deepEqual(chunks, summary)
  assert.deepEqual(getCompactionFallbackRoute(chunks.at(-1)), { provider: 'deepseek-official', model: 'deepseek-flash' })
  assert.equal(getCompactionFallbackRoute(summary.at(-1)), undefined, 'never annotate a shared provider chunk')
  assert.equal(delegated.length, 1)
  assert.equal(delegated[0].provider, 'deepseek-official')
  assert.equal(delegated[0].model, 'deepseek-flash')
  assert.equal(delegated[0].purpose, 'compaction')
  assert.equal(delegated[0].sessionId, undefined, 'an auxiliary summary must not inherit the AGY session')
  assert.equal(delegated[0].system, 'system prompt')
  assert.equal(delegated[0].maxTokens, 4096)
  assert.deepEqual(delegated[0].messages, request.messages)
  assert.deepEqual(disposals, [{ deleteOwned: true }])
  const legacy = overflow.reason.failure.message
  overflow.reason.failure.message = 'AGY tool step is 48001 bytes, above the safe 48000-byte limit. Compact the retained history. No prompt was sent.'
  assert.deepEqual(await collect(configured), [overflow])
  assert.deepEqual(await collect(configured, { ...request, purpose: undefined }), [overflow])
  overflow.reason.failure.message = legacy
  overflow.reason.failure.code = 'AGY_STEP_TOO_LARGE'
  assert.deepEqual(await collect(configured), [overflow])
  overflow.reason.failure.code = 'CONTEXT_WINDOW_EXCEEDED'
  assert.equal(delegated.length, 1)
  await configured.disposeAll()

  // 2. Unset falls back to the deployment default model, not to AGY.
  delegated.length = 0
  const auto = makeAdapter({}, { defaultSelection: { provider: 'deepseek-official', model: 'deepseek-flash' } })
  assert.deepEqual(await collect(auto), summary)
  assert.equal(delegated[0].provider, 'deepseek-official')
  await auto.disposeAll()

  // 3. A default that is still AGY changes nothing: the error surfaces as before.
  delegated.length = 0
  const sameRoute = makeAdapter({}, { defaultSelection: { provider: 'antigravity-acp', model: 'claude-opus-5-5' } })
  assert.deepEqual(await collect(sameRoute), [overflow])
  assert.equal(delegated.length, 0)
  await sameRoute.disposeAll()

  // 4. A broken fallback route must not hide the original overflow.
  delegated.length = 0
  const broken = createAgyLlmAdapter({ compactor: { fallbackProvider: 'missing', fallbackModel: 'missing' } }, {
    enableLiveProbe: false,
    ctx: {
      get: () => undefined,
      llm: { async *stream() { throw new Error('unknown provider: missing') } },
    },
    createHost: () => ({
      async *stream() { yield overflow },
      async dispose() {},
    }),
  })
  assert.deepEqual(await collect(broken), [overflow])
  await broken.disposeAll()

  // 5. A normal turn is never rerouted; only compaction may borrow another route.
  const sessionTurn = makeAdapter({ compactor: { fallbackProvider: 'deepseek-official', fallbackModel: 'deepseek-flash' } })
  assert.deepEqual(await collect(sessionTurn, { ...request, purpose: undefined }), [overflow])
  assert.equal(delegated.length, 0)
  await sessionTurn.disposeAll()

  // Disabling fallback blocks explicit and automatic routes without clearing either.
  assert.equal(normalizeConfig({}).compactor.fallbackEnabled, true)
  for (const pair of [{}, { fallbackProvider: 'other', fallbackModel: 'summary' }]) {
    const config = normalizeConfig({ compactor: { ...pair, fallbackEnabled: false } })
    assert.equal(config.compactor.fallbackEnabled, false)
    assert.equal(config.compactor.fallbackModel, pair.fallbackModel ?? '')
    const disabled = makeAdapter(config, { defaultSelection: { provider: 'default', model: 'digest' } })
    assert.deepEqual(await collect(disabled), [overflow])
    assert.equal(delegated.length, 0)
    await disabled.disposeAll()
  }
})

test('imageRequestPricing prices retained images, offloaded placeholders, and text-only models synchronously', async () => {
  const retained = {
    type: 'image',
    attachment: { attachmentId: 'sha256:abcdef0123456789', mediaType: 'image/png', bytes: 2048, width: 800, height: 600 },
  }
  const offloaded = {
    type: 'image',
    offloaded: true,
    attachment: { attachmentId: 'sha256:9876543210fedcba', mediaType: 'image/jpeg', bytes: 1024, width: 400, height: 300 },
  }

  const makeProbeAdapter = ({ imageSupported, modelId }) =>
    createAgyLlmAdapter(
      { acp: { executable: '/fake/agy' } },
      {
        enableLiveProbe: true,
        connect: () => ({
          request: async (method) => {
            if (method === 'initialize') {
              return {
                protocolVersion: 1,
                agentInfo: { name: 'Antigravity ACP Server', version: '1.5.26' },
                agentCapabilities: { promptCapabilities: { image: imageSupported }, sessionCapabilities: {} },
              }
            }
            if (method === 'session/new') {
              return {
                sessionId: 'probe-1',
                configOptions: [
                  {
                    id: 'model',
                    type: 'select',
                    category: 'model',
                    currentValue: modelId,
                    options: [{ value: modelId, name: modelId }],
                  },
                ],
              }
            }
            return {}
          },
          shutdown: async () => {},
          close: () => {},
        }),
      },
    )

  const adapter = makeProbeAdapter({ imageSupported: true, modelId: 'gemini-4-neon' })
  assert.equal(adapter.imageRequestPricing('other-provider', 'gemini-4-neon'), undefined)
  assert.equal(adapter.imageRequestPricing('antigravity-acp', ''), undefined)

  // Before live probe completes, AGY routes default to multimodal pricing.
  const beforeProbe = adapter.imageRequestPricing('antigravity-acp', 'gemini-4-neon')
  assert.ok(beforeProbe)
  assert.deepEqual(beforeProbe.priceImages([retained, offloaded]), [
    { visualTokens: Math.ceil(4800 / 3.5), text: '' },
    { visualTokens: 0, text: '[Omitted image attachment sha256:9876543210fedcba]' },
  ])

  await adapter.listModels()
  const multimodal = adapter.imageRequestPricing('antigravity-acp', 'gemini-4-neon')
  assert.deepEqual(multimodal.priceImages([retained]), [
    { visualTokens: Math.ceil(4800 / 3.5), text: '' },
  ])
  await adapter.disposeAll()

  // After live probe reports image: false, models switch to deterministic text-only placeholders.
  const textOnlyAdapter = makeProbeAdapter({ imageSupported: false, modelId: 'text-only-agy' })
  await textOnlyAdapter.listModels()
  const textOnly = textOnlyAdapter.imageRequestPricing('antigravity-acp', 'text-only-agy')
  assert.ok(textOnly)
  assert.deepEqual(textOnly.priceImages([retained]), [
    { visualTokens: 0, text: '[image omitted because this model accepts text only; attachment sha256:abcdef01]' },
  ])
  await textOnlyAdapter.disposeAll()
})

test('compaction summaryOnly requests do not append deferred MCP tool catalog to system prompt', async () => {
  const seenSystemPrompts = []
  const makeHost = () => new AgyBridgeHost({
    progressiveDisclosure: 'native',
    startTransport: async (opts) => {
      let exit
      return {
        pid: 9999,
        exited: new Promise((resolve) => { exit = resolve }),
        close: async () => { exit?.(0) },
        sessionMcpServers: [],
        hasEagerBridge: true,
        hasLazyBridge: true,
        lazyServerName: 'dsh-deferred',
        connection: {
          initialize: async () => ({
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.26' },
            agentCapabilities: { loadSession: true },
          }),
          newSession: async (params) => {
            seenSystemPrompts.push(params?._meta?.antigravity?.systemPrompt?.append ?? '')
            return { sessionId: `conv-${seenSystemPrompts.length}`, configOptions: [] }
          },
          loadSession: async () => ({ configOptions: [] }),
          closeSession: async () => ({}),
          setSessionConfigOption: async () => ({ configOptions: [] }),
          cancel: async () => {},
          prompt: async ({ sessionId }) => {
            opts.onUpdate({
              sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Summary OK' } },
            })
            return { stopReason: 'end_turn' }
          },
        },
      }
    },
  })

  const tools = [
    { name: 'read', description: 'Read file', inputSchema: { type: 'object' } },
    { name: 'web_search', description: 'Search web', inputSchema: { type: 'object' }, deferLoading: true },
  ]

  const compactHost = makeHost()
  for await (const _chunk of compactHost.stream({
    provider: 'antigravity-acp',
    model: 'gemini-4-neon',
    purpose: 'compaction',
    system: 'Condense conversation.',
    tools,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  })) {}
  await compactHost.dispose()

  const normalHost = makeHost()
  for await (const _chunk of normalHost.stream({
    provider: 'antigravity-acp',
    model: 'gemini-4-neon',
    system: 'Normal conversation.',
    tools,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  })) {}
  await normalHost.dispose()

  assert.equal(seenSystemPrompts.length, 2)
  assert.equal(seenSystemPrompts[0], 'Condense conversation.')
  assert.doesNotMatch(seenSystemPrompts[0], /dsh-deferred|web_search/)
  assert.match(seenSystemPrompts[1], /dsh-deferred/)
  assert.match(seenSystemPrompts[1], /web_search/)
})

test('compaction handoff applies AGY identity rewrite to stock DSH system prompts while preserving custom prompts', async () => {
  const seenSystemPrompts = []
  const makeHost = () => new AgyBridgeHost({
    progressiveDisclosure: 'native',
    startTransport: async (opts) => {
      let exit
      return {
        pid: 9999,
        exited: new Promise((resolve) => { exit = resolve }),
        close: async () => { exit?.(0) },
        sessionMcpServers: [],
        hasEagerBridge: true,
        hasLazyBridge: true,
        lazyServerName: 'dsh-deferred',
        connection: {
          initialize: async () => ({
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.26' },
            agentCapabilities: { loadSession: true },
          }),
          newSession: async (params) => {
            seenSystemPrompts.push(params?._meta?.antigravity?.systemPrompt?.append ?? '')
            return { sessionId: `conv-${seenSystemPrompts.length}`, configOptions: [] }
          },
          loadSession: async () => ({ configOptions: [] }),
          closeSession: async () => ({}),
          setSessionConfigOption: async () => ({ configOptions: [] }),
          cancel: async () => {},
          prompt: async ({ sessionId }) => {
            opts.onUpdate({
              sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Summary OK' } },
            })
            return { stopReason: 'end_turn' }
          },
        },
      }
    },
  })

  const stockCompactHost = makeHost()
  for await (const _chunk of stockCompactHost.stream({
    provider: 'antigravity-acp',
    model: 'gemini-4-neon',
    purpose: 'compaction',
    agyIdentity: true,
    messages: [
      {
        role: 'system',
        content: [
          { type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' },
          { type: 'text', text: 'You are a coding agent powered by the gemini-4-neon model.' },
          { type: 'text', text: 'Keep project instructions.' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    ],
  })) {}
  await stockCompactHost.dispose()

  const customCompactHost = makeHost()
  for await (const _chunk of customCompactHost.stream({
    provider: 'antigravity-acp',
    model: 'gemini-4-neon',
    purpose: 'compaction',
    agyIdentity: true,
    system: 'Condense conversation.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  })) {}
  await customCompactHost.dispose()

  assert.equal(seenSystemPrompts.length, 2)
  assert.match(seenSystemPrompts[0], /<identity>[\s\S]*You are Antigravity/)
  assert.match(seenSystemPrompts[0], /Keep project instructions\./)
  assert.doesNotMatch(seenSystemPrompts[0], /DeepSeek Harness/)
  assert.equal(seenSystemPrompts[1], 'Condense conversation.')
})
