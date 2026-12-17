/**
 * REAL @deepseek-ai/dsh@0.3.0-rc.2 Ecosystem Compatibility Test Suite.
 *
 * Mounts REAL DSH 0.3.0-rc.2 Cordis services (`PersistedSessionDataService`, `SessionStore`, `LlmRuntime`,
 * `SystemPrompt`, `ToolService`, `NativeToolRegistry`, `AgentRegistry`,
 * `AgentPresetRegistry`, `AgentLoop`/`ReactLoopAgent`) together with `agy2dsh`
 * and THREE independent standard-DSH third-party test plugins that have ZERO
 * `agy2dsh`-specific code:
 *   1. `acme-third-party-tools`: custom tool, multimodal image tool, dynamic add/remove tool, uninstall
 *   2. `acme-third-party-preset`: independent `@deepseek-ai/dsh-agent-preset` (`acme-custom-harness`)
 *      using `antigravity-acp` directly via stock `ReactLoopAgent` with custom prompt + custom tool
 *   3. `acme-third-party-compactor`: independent `CompactionEngine` (`ctx.compaction`) triggered
 *      on a real DSH Session and seamlessly coordinated with `AntigravityAcpLlmAdapter`
 *   4. Standard-only progressive disclosure (`standard`) keeping third-party tools eager
 *      while deferring built-in secondary Standard tools until `discover_tools` activates them.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { normalizeConfig } from '../src/config.mjs'
import { McpBridge, mcpSchemaResourceUri } from '../src/acp/mcp-bridge.mjs'
import { LAZY_MCP_SERVER_NAME } from '../src/acp/agy-bridge-host.mjs'
import { createAgyLlmAdapter } from '../src/dsh-plugin/llm-provider.mjs'
import { createRoutingAgentFactory, shouldUseNativeAgyAgent } from '../src/dsh-plugin/agent-factory.mjs'
import { observeStandardToolOrigins, defaultStandardDeferred, installStandardToolOrigins } from '../src/dsh-native/standard-tool-origins.mjs'
import * as progressiveToolsPlugin from '../src/dsh-native/progressive-tools.mjs'
import * as thirdPartyToolsPlugin from './fixtures/acme-third-party-tools/index.mjs'
import * as thirdPartyPresetToolPlugin from './fixtures/acme-third-party-preset/tool.mjs'
import { createAcmeCompactionEngine } from './fixtures/acme-third-party-compactor/index.mjs'

const DSH_ROOT = process.env.AGY2DSH_DSH_DIR
  ? resolve(process.env.AGY2DSH_DSH_DIR, 'node_modules/@deepseek-ai/dsh')
  : [join(homedir(), '.local/lib/dsh-runtimes/0.3.0-rc.2/app'), join(homedir(), '.cache/agy2dsh-dsh-0.3.0-rc.2')]
      .map(dir => join(dir, 'node_modules/@deepseek-ai/dsh'))
      .find(dir => existsSync(join(dir, 'package.json')))

async function loadDshModules() {
  const manifest = join(DSH_ROOT, 'package.json')
  assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).version, '0.3.0-rc.2')
  // Resolve from the pinned CLI even when the workspace has its own DSH peer.
  const host = createRequire(manifest)
  const load = spec => import(pathToFileURL(host.resolve(spec)).href)
  const [
    cordis,
    loader,
    dshAgentPresetRegistry,
    dshSessionData,
    dshSession,
    dshSessionProjection,
    dshLlm,
    dshSystemPrompt,
    dshTools,
    dshToolRegistryNative,
    dshAgent,
    dshAgentLoop,
    dshCompaction,
    dshCompactionBasic,
    dshTokenMeter,
    dshSessionFork,
  ] = await Promise.all([
    load('@deepseek-ai/cordis'),
    load('@deepseek-ai/cordis-plugin-loader'),
    load('@deepseek-ai/dsh-agent-preset-registry'),
    load('@deepseek-ai/dsh-session-data-persisted'),
    load('@deepseek-ai/dsh-session-store'),
    load('@deepseek-ai/dsh-session-projection'),
    load('@deepseek-ai/dsh-llm'),
    load('@deepseek-ai/dsh-system-prompt'),
    load('@deepseek-ai/dsh-tools'),
    load('@deepseek-ai/dsh-tool-registry-native'),
    load('@deepseek-ai/dsh-agent'),
    load('@deepseek-ai/dsh-agent-loop'),
    load('@deepseek-ai/dsh-compaction'),
    load('@deepseek-ai/dsh-compaction-basic'),
    load('@deepseek-ai/dsh-token-meter'),
    load('@deepseek-ai/dsh-session'),
  ])
  return {
    load,
    Context: cordis.Context,
    Loader: loader.Loader,
    AgentPresetRegistry: dshAgentPresetRegistry.AgentPresetRegistry,
    PersistedSessionDataService: dshSessionData.PersistedSessionDataService,
    SessionStore: dshSession.SessionStore || dshSession.default,
    SessionProjectionRegistry: dshSessionProjection.SessionProjectionRegistry || dshSessionProjection.default,
    LlmRuntime: dshLlm.LlmRuntime || dshLlm.default,
    LlmAdapter: dshLlm.LlmAdapter,
    createUserMessage: dshLlm.createUserMessage,
    SystemPrompt: dshSystemPrompt.SystemPrompt || dshSystemPrompt.default,
    ToolService: dshTools.ToolService || dshTools.default,
    NativeToolRegistryPlugin: dshToolRegistryNative,
    AgentRegistry: dshAgent.AgentRegistry || dshAgent.default,
    AgentLoop: dshAgentLoop.AgentLoop || dshAgentLoop.default,
    CompactionEngine: dshCompaction.CompactionEngine || dshCompaction.default,
    BasicCompactionEngine: dshCompactionBasic.BasicCompactionEngine,
    TokenMeter: dshTokenMeter.TokenMeter,
    compactCheckpointSource: dshCompaction.compactCheckpointSource,
    buildForkSeed: dshSessionFork.buildForkSeed,
  }
}

/**
 * Real loopback TCP MCP client helper that speaks the exact same NDJSON wire
 * protocol as `agy acp --ide-mcp-port <port>` (`nc` -> `McpBridge`).
 */
function connectLoopbackMcp(port, { onNotification } = {}) {
  const socket = net.createConnection({ host: '127.0.0.1', port })
  let buf = ''
  let nextId = 1
  const pending = new Map()
  socket.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      if (msg.id === undefined) {
        onNotification?.(msg)
        continue
      }
      const job = pending.get(msg.id)
      if (job) {
        pending.delete(msg.id)
        if (msg.error) job.reject(new Error(msg.error.message))
        else job.resolve(msg.result)
      }
    }
  })
  return {
    rpc(method, params = {}) {
      const id = nextId++
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })
    },
    close() {
      socket.destroy()
    },
  }
}

/**
 * Start a scripted ACP transport backed by REAL loopback TCP `McpBridge`s (both
 * eager `--ide-mcp-port` and lazy `dsh-deferred` with `resources/read` + live
 * `notifications/tools/list_changed` refresh on the same transport!).
 * Every tool call flows over real TCP JSON-RPC (`tools/list`, `tools/call`) into
 * `AgyBridgeHost`, then out to REAL DSH `ReactLoopAgent` -> REAL `ctx.tools.execute()`!
 */
function createRealMcpScriptedTransport(scriptFn) {
  const observed = {
    advertisedToolsHistory: [],
    advertisedLazyToolsHistory: [],
    systemPrompts: [],
    prompts: [],
    sessionIds: [],
    mcpCallReplies: [],
    transportStarts: 0,
    listChangedNotifications: 0,
  }

  const startTransport = async (opts) => {
    observed.transportStarts += 1
    const pid = 60000 + observed.transportStarts
    const initialEager = Array.isArray(opts.eagerTools) ? opts.eagerTools : (opts.tools ?? [])
    const initialLazy = Array.isArray(opts.lazyTools) ? opts.lazyTools : []

    const eagerBridge = new McpBridge(initialEager, opts.onCall, undefined, { serverName: 'ide-tools' })
    await eagerBridge.listen()
    const lazyBridge = opts.progressiveDisclosure !== 'fallback'
      ? new McpBridge(initialLazy, opts.onCall, undefined, {
          serverName: LAZY_MCP_SERVER_NAME,
          exposeResources: true,
          allowMultipleConnections: true,
        })
      : null
    if (lazyBridge) await lazyBridge.listen()

    let currentEagerList = []
    let currentLazyList = []
    let pendingEagerRefresh = Promise.resolve()
    let pendingLazyRefresh = Promise.resolve()

    const mcpClient = connectLoopbackMcp(eagerBridge.port, {
      onNotification(msg) {
        if (msg.method === 'notifications/tools/list_changed') {
          observed.listChangedNotifications += 1
          pendingEagerRefresh = mcpClient.rpc('tools/list').then((res) => {
            currentEagerList = res.tools
            observed.advertisedToolsHistory.push(res.tools.map((t) => t.name))
          }).catch(() => {})
        }
      },
    })
    await mcpClient.rpc('initialize', { protocolVersion: '2025-06-18' })
    const listedEager = await mcpClient.rpc('tools/list')
    currentEagerList = listedEager.tools
    observed.advertisedToolsHistory.push(listedEager.tools.map((t) => t.name))

    let lazyMcpClient = null
    if (lazyBridge) {
      lazyMcpClient = connectLoopbackMcp(lazyBridge.port, {
        onNotification(msg) {
          if (msg.method === 'notifications/tools/list_changed') {
            observed.listChangedNotifications += 1
            pendingLazyRefresh = lazyMcpClient.rpc('tools/list').then((res) => {
              currentLazyList = res.tools
              observed.advertisedLazyToolsHistory.push(res.tools.map((t) => t.name))
            }).catch(() => {})
          }
        },
      })
      await lazyMcpClient.rpc('initialize', { protocolVersion: '2025-06-18' })
      const listedLazy = await lazyMcpClient.rpc('tools/list')
      currentLazyList = listedLazy.tools
      observed.advertisedLazyToolsHistory.push(listedLazy.tools.map((t) => t.name))
    }

    let currentSid = null
    let resolveExited
    let pendingSteerResolve = null
    const exited = new Promise((r) => { resolveExited = r })
    const connection = {
      async initialize() {
        return { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' } }
      },
      async newSession(params) {
        currentSid = randomUUID()
        observed.sessionIds.push(currentSid)
        observed.systemPrompts.push(params?._meta?.antigravity?.systemPrompt?.append ?? '')
        return {
          sessionId: currentSid,
          configOptions: [
            { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }] },
            { id: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
          ],
        }
      },
      async loadSession(params) {
        currentSid = params.sessionId
        if (params?._meta?.antigravity?.systemPrompt?.append !== undefined) {
          observed.systemPrompts.push(params._meta.antigravity.systemPrompt.append)
        }
        return { configOptions: [] }
      },
      async closeSession() {
        return {}
      },
      async setSessionConfigOption() {
        return { configOptions: [] }
      },
      async cancel() {
        if (pendingSteerResolve) {
          const r = pendingSteerResolve
          pendingSteerResolve = null
          r({ stopReason: 'cancelled' })
        }
      },
      prompt(params) {
        observed.prompts.push({ sessionId: currentSid, blocks: params.prompt })
        if (pendingSteerResolve) {
          const prev = pendingSteerResolve
          pendingSteerResolve = null
          prev({ stopReason: 'end_turn' })
        }
        const p = scriptFn({
          sessionId: currentSid,
          blocks: params.prompt,
          mcpClient,
          lazyMcpClient,
          advertisedTools: currentEagerList,
          advertisedLazyTools: currentLazyList,
          emitUpdate: (update) => opts.onUpdate({ sessionId: currentSid, update }),
          recordMcpReply: (r) => observed.mcpCallReplies.push(r),
        })
        return new Promise((resolve, reject) => {
          pendingSteerResolve = resolve
          p.then(
            (val) => {
              if (pendingSteerResolve === resolve) pendingSteerResolve = null
              resolve(val)
            },
            (err) => {
              if (pendingSteerResolve === resolve) pendingSteerResolve = null
              reject(err)
            },
          )
        })
      },
    }

    const updateTools = async ({ eagerTools: nextEager = [], lazyTools: nextLazy = [], eagerChanged = false, lazyChanged = false, timeoutMs = 5000 }) => {
      if (eagerChanged) {
        const r = await eagerBridge.updateTools(nextEager, { waitForRefreshMs: timeoutMs })
        if (!r.refreshed) return { refreshed: false }
        await pendingEagerRefresh
      }
      if (lazyChanged) {
        if (!lazyBridge) return { refreshed: false }
        const r = await lazyBridge.updateTools(nextLazy, { waitForRefreshMs: timeoutMs })
        if (!r.refreshed) return { refreshed: false }
        await pendingLazyRefresh
      }
      return { refreshed: true }
    }

    return {
      connection,
      exited,
      pid,
      sessionMcpServers: lazyBridge ? [{ name: LAZY_MCP_SERVER_NAME, command: process.execPath, args: ['relay', String(lazyBridge.port)], env: [] }] : [],
      hasEagerBridge: true,
      hasLazyBridge: Boolean(lazyBridge),
      updateTools,
      close() {
        mcpClient.close()
        lazyMcpClient?.close()
        eagerBridge.close()
        lazyBridge?.close()
        resolveExited(0)
      },
    }
  }

  return { startTransport, observed }
}

async function bootRealDshContext(mods, { startTransport, adapterConfig = {} }) {
  const ctx = new mods.Context()
  await ctx.plugin(mods.Loader)
  await ctx.plugin(mods.SessionStore)
  await ctx.plugin(mods.PersistedSessionDataService)
  await ctx.plugin(mods.SessionProjectionRegistry)
  await ctx.plugin(mods.LlmRuntime)
  await ctx.plugin(mods.SystemPrompt, { includeHarnessIdentity: false })
  await ctx.plugin(mods.ToolService)
  await ctx.plugin(mods.NativeToolRegistryPlugin)
  await ctx.plugin(mods.AgentRegistry)
  await ctx.plugin(mods.AgentPresetRegistry, { default: 'standard' })

  // Mount stock AgentLoop captured by agy2dsh routing factory
  let nativeFactory
  const capturedAgents = new Proxy(ctx.agents, {
    get(target, prop, receiver) {
      if (prop === 'setFactory') {
        return (f) => {
          nativeFactory = f
          return () => {}
        }
      }
      const val = Reflect.get(target, prop, receiver)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
  const shadowCtx = Object.create(ctx, { agents: { value: capturedAgents, enumerable: true } })
  await shadowCtx.plugin(mods.AgentLoop, { maxParallelToolCalls: 4 })

  const workDir = mkdtempSync(join(tmpdir(), 'agy2dsh-eco-'))
  const adapter = createAgyLlmAdapter(
    { ...adapterConfig, acp: { geminiDir: workDir, ...(adapterConfig.acp ?? {}) } },
    { ctx, enableLiveProbe: false, startTransport, hostOptions: { cancelTimeoutMs: 500 } },
  )
  ctx.llm.registerAdapter(['antigravity-acp'], adapter)

  const factory = createRoutingAgentFactory(ctx, { stateFile: join(workDir, 'state.json') }, {
    getNativeFactory: () => nativeFactory,
  })
  ctx.agents.setFactory(factory)

  return { ctx, adapter, workDir, factory }
}

test('DSH 0.3.0-rc.2 ecosystem: third-party tools (calc, error, multimodal image, dynamic add/remove, uninstall) work via real McpBridge + ReactLoopAgent', async (t) => {
  if (!DSH_ROOT) return t.skip('DSH 0.3.0-rc.2 not available')
  const mods = await loadDshModules()

  const { startTransport, observed } = createRealMcpScriptedTransport(
    async ({ sessionId, blocks, mcpClient, emitUpdate, recordMcpReply }) => {
      const lastText = blocks.filter((b) => b.type === 'text').at(-1)?.text ?? ''
      const promptText = blocks.map((b) => b.text || '').join('\n')

      // Steering `<tool_result>` prompt for multimodal image delivery waits briefly
      // for the parked MCP `tools/call` to settle (matching real AGY turn semantics).
      if (promptText.startsWith('<tool_result ') && blocks.some((b) => b.type === 'image')) {
        await new Promise((r) => setTimeout(r, 20))
        emitUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'CHART_IMAGE_RECEIVED' },
        })
        return { stopReason: 'end_turn', usage: { inputTokens: 110, outputTokens: 20 } }
      }

      if (lastText.includes('CALL_EPHEMERAL')) {
        emitUpdate({ sessionUpdate: 'tool_call', title: 'mcp_ide-tools_acme_ephemeral_echo' })
        const rEph = await mcpClient.rpc('tools/call', {
          name: 'acme_ephemeral_echo',
          arguments: { message: 'live-dynamic' },
          _meta: { 'antigravity.google/conversation_id': sessionId },
        })
        recordMcpReply(rEph)
        emitUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `EPHEMERAL=${rEph.content[0].text}` },
        })
        return { stopReason: 'end_turn', usage: { inputTokens: 90, outputTokens: 10 } }
      }

      if (lastText.includes('ENABLE_DYNAMIC_TOOL')) {
        emitUpdate({ sessionUpdate: 'tool_call', title: 'mcp_ide-tools_acme_toggle_tool' })
        const rToggle = await mcpClient.rpc('tools/call', {
          name: 'acme_toggle_tool',
          arguments: { enable: true },
          _meta: { 'antigravity.google/conversation_id': sessionId },
        })
        recordMcpReply(rToggle)
        emitUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'DYNAMIC_ENABLED' },
        })
        return { stopReason: 'end_turn', usage: { inputTokens: 90, outputTokens: 10 } }
      }

      if (lastText.includes('RUN_MULTIMODAL')) {
        emitUpdate({ sessionUpdate: 'tool_call', title: 'mcp_ide-tools_acme_chart' })
        const rChart = await mcpClient.rpc('tools/call', {
          name: 'acme_chart',
          arguments: { label: 'latency' },
          _meta: { 'antigravity.google/conversation_id': sessionId },
        })
        recordMcpReply(rChart)
        emitUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `CHART_REF=${rChart.content.map((c) => c.text).join('|')}` },
        })
        return { stopReason: 'end_turn', usage: { inputTokens: 110, outputTokens: 20 } }
      }

      if (lastText.includes('RUN_CALC_AND_ERROR')) {
        // Call third-party acme_calc(add 7 + 5) over real TCP MCP bridge
        emitUpdate({ sessionUpdate: 'tool_call', title: 'mcp_ide-tools_acme_calc' })
        const r1 = await mcpClient.rpc('tools/call', {
          name: 'acme_calc',
          arguments: { op: 'add', a: 7, b: 5 },
          _meta: { 'antigravity.google/conversation_id': sessionId },
        })
        recordMcpReply(r1)

        // Call third-party acme_calc(div 1 / 0) -> real DSH tool error propagation
        emitUpdate({ sessionUpdate: 'tool_call', title: 'mcp_ide-tools_acme_calc' })
        const rErr = await mcpClient.rpc('tools/call', {
          name: 'acme_calc',
          arguments: { op: 'div', a: 1, b: 0 },
          _meta: { 'antigravity.google/conversation_id': sessionId },
        })
        recordMcpReply(rErr)

        emitUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `CALC=${r1.content[0].text};ERR=${rErr.isError}` },
        })
        return { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } }
      }

      emitUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'PLAIN_REPLY' },
      })
      return { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10 } }
    },
  )

  const { ctx, adapter, workDir } = await bootRealDshContext(mods, { startTransport })
  let disposeAgent
  try {
    // Install independent third-party tool plugin (ZERO agy2dsh code)
    const thirdPartyHandle = thirdPartyToolsPlugin.apply(ctx)

    // Create a normal stock-DSH session using antigravity-acp provider -> runs on ReactLoopAgent!
    assert.equal(shouldUseNativeAgyAgent({ presetId: 'standard' }), false)
    const { agent, dispose } = await ctx.agents.create({
      sessionId: `sess_${randomUUID()}`,
      meta: { cwd: workDir, agentPreset: 'standard' },
      agentOptions: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    disposeAgent = dispose

    // 1. Third-party tool call + error propagation
    agent.send(mods.createUserMessage({ content: [{ type: 'text', text: 'RUN_CALC_AND_ERROR' }], source: { kind: 'user' } }), 'next-turn', true)
    await agent.whenIdle()
    const msgs1 = agent.session.deriveMessages()
    const last1 = msgs1.at(-1)
    assert.equal(last1.role, 'assistant')
    assert.match(last1.content.map((b) => b.text).join(''), /CALC=acme_calc=12;ERR=true/)
    assert.ok(observed.advertisedToolsHistory[0].includes('acme_calc'))
    assert.ok(observed.advertisedToolsHistory[0].includes('acme_chart'))

    // 2. Multimodal image tool output splits cleanly into ACP prompt <tool_result> with real image bytes!
    agent.send(mods.createUserMessage({ content: [{ type: 'text', text: 'RUN_MULTIMODAL' }], source: { kind: 'user' } }), 'next-turn', true)
    await agent.whenIdle()
    const imagePrompt = observed.prompts.find((p) => p.blocks.some((b) => b.type === 'image'))
    assert.ok(imagePrompt, 'multimodal tool image block should be delivered in ACP prompt')

    // 3. Dynamic tool registration -> next step refreshes MCP bridge & calls acme_ephemeral_echo!
    agent.send(mods.createUserMessage({ content: [{ type: 'text', text: 'ENABLE_DYNAMIC_TOOL' }], source: { kind: 'user' } }), 'next-turn', true)
    await agent.whenIdle()
    agent.send(mods.createUserMessage({ content: [{ type: 'text', text: 'CALL_EPHEMERAL' }], source: { kind: 'user' } }), 'next-turn', true)
    await agent.whenIdle()
    assert.ok(
      observed.advertisedToolsHistory.some((list) => list.includes('acme_ephemeral_echo')),
      'dynamically registered tool must appear in refreshed MCP tools/list',
    )
    const lastEph = agent.session.deriveMessages().at(-1)
    assert.match(lastEph.content.map((b) => b.text).join(''), /EPHEMERAL=ephemeral:live-dynamic/)

    // 4. Uninstall third-party plugin -> tools disappear from next MCP tools/list via list_changed on SAME PID!
    thirdPartyHandle.dispose()
    agent.send(mods.createUserMessage({ content: [{ type: 'text', text: 'AFTER_UNINSTALL' }], source: { kind: 'user' } }), 'next-turn', true)
    await agent.whenIdle()
    const finalToolList = observed.advertisedToolsHistory.at(-1)
    assert.ok(!finalToolList.includes('acme_calc'), 'uninstalled third-party tool must no longer be advertised')
    assert.ok(!finalToolList.includes('acme_ephemeral_echo'), 'uninstalled dynamic tool must be removed')
    const host = adapter.getSessionHost(agent.id)
    assert.equal(host.processStarts, 1, 'dynamic add + uninstall must refresh via notifications/tools/list_changed without restarting ACP')
    assert.ok(host.listChangedRefreshes >= 2, `expected >= 2 in-place list_changed refreshes, got ${host.listChangedRefreshes}`)
    assert.equal(observed.transportStarts, 1, 'entire session ran on one single transport/PID')
  } finally {
    await disposeAgent?.().catch(() => {})
    await adapter.disposeAll().catch(() => {})
    await ctx.fiber.dispose().catch(() => {})
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('DSH 0.3.0-rc.2 ecosystem: third-party preset inherits custom prompt & tools without Standard contamination, and third-party CompactionEngine coordinates cleanly', async (t) => {
  if (!DSH_ROOT) return t.skip('DSH 0.3.0-rc.2 not available')
  const mods = await loadDshModules()

  const { startTransport, observed } = createRealMcpScriptedTransport(
    async ({ sessionId, blocks, mcpClient, emitUpdate }) => {
      const lastText = blocks.filter((b) => b.type === 'text').at(-1)?.text ?? ''
      const promptText = blocks.map((b) => b.text || '').join('\n')
      if (lastText.includes('AFTER_COMPACT')) {
        emitUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `OK_SEEN=${promptText.includes('[ACME-COMPACTOR-SUMMARY]') ? 'COMPACTED' : 'RAW'}` },
        })
        return { stopReason: 'end_turn', usage: { inputTokens: 60, outputTokens: 15 } }
      }
      if (lastText.includes('PING_PRESET')) {
        emitUpdate({ sessionUpdate: 'tool_call', title: 'mcp_ide-tools_acme_preset_ping' })
        const res = await mcpClient.rpc('tools/call', {
          name: 'acme_preset_ping',
          arguments: { tag: 'third-party-ok' },
          _meta: { 'antigravity.google/conversation_id': sessionId },
        })
        emitUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `PRESET_TOOL=${res.content[0].text}` },
        })
        return { stopReason: 'end_turn', usage: { inputTokens: 60, outputTokens: 15 } }
      }
      emitUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'GENERIC_OK' },
      })
      return { stopReason: 'end_turn', usage: { inputTokens: 60, outputTokens: 15 } }
    },
  )

  const { ctx, adapter, workDir } = await bootRealDshContext(mods, { startTransport })
  let disposeAgent
  try {
    // Register custom third-party preset's prompt section & preset tool (ZERO agy2dsh code)
    ctx.systemPrompt.section({
      name: 'acme-custom-persona',
      order: 10,
      text: () => 'You are Acme Custom Harness, an independent third-party DSH preset.',
    })
    thirdPartyPresetToolPlugin.apply(ctx)

    // Register independent third-party CompactionEngine on ctx.compaction
    const { AcmeCompactionEngine, calls: compactionCalls } = createAcmeCompactionEngine({
      ctx,
      CompactionEngine: mods.CompactionEngine,
      compactCheckpointSource: mods.compactCheckpointSource,
      createUserMessage: mods.createUserMessage,
      pressureThresholdMessages: 100, // trigger manually via compactNow first
    })
    ctx.plugin(AcmeCompactionEngine)

    // Create session under third-party preset `acme-custom-harness` + `antigravity-acp` provider
    assert.equal(shouldUseNativeAgyAgent({ presetId: 'acme-custom-harness' }), false)
    const { agent, dispose } = await ctx.agents.create({
      sessionId: `sess_${randomUUID()}`,
      meta: { cwd: workDir, agentPreset: 'acme-custom-harness' },
      agentOptions: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    disposeAgent = dispose

    // Turn 1: exercises third-party preset's custom prompt & custom tool
    agent.send(mods.createUserMessage({ content: [{ type: 'text', text: 'PING_PRESET' }], source: { kind: 'user' } }), 'next-turn', true)
    await agent.whenIdle()
    assert.match(observed.systemPrompts[0], /Acme Custom Harness, an independent third-party DSH preset/)
    assert.ok(observed.advertisedToolsHistory[0].includes('acme_preset_ping'))
    assert.ok(!observed.advertisedToolsHistory[0].includes('discover_tools'), 'third-party preset must NOT get Standard progressive disclosure injected')
    const afterT1 = agent.session.deriveMessages().at(-1)
    assert.match(afterT1.content.map((b) => b.text).join(''), /PRESET_TOOL=acme_preset_pong:third-party-ok/)

    const sidBeforeCompact = observed.sessionIds.at(-1)

    // Run third-party CompactionEngine via standard DSH `ctx.compaction.compactNow(agent)`!
    const compactRes = await ctx.compaction.compactNow(agent, new AbortController().signal)
    assert.ok(compactRes && compactionCalls.length === 1)

    // Next turn: AntigravityAcpLlmAdapter automatically detects compacted DSH surface and opens a fresh ACP session!
    agent.send(mods.createUserMessage({ content: [{ type: 'text', text: 'AFTER_COMPACT' }], source: { kind: 'user' } }), 'next-turn', true)
    await agent.whenIdle()
    const sidAfterCompact = observed.sessionIds.at(-1)
    assert.notEqual(sidAfterCompact, sidBeforeCompact, 'compaction must rotate to a fresh native ACP session')
    const afterT2 = agent.session.deriveMessages().at(-1)
    assert.match(afterT2.content.map((b) => b.text).join(''), /OK_SEEN=COMPACTED/)

    // Also test DSH session fork (buildForkSeed) on the real session
    const events = agent.session.snapshotEvents()
    const boundary = events.at(-1).seq
    const seed = mods.buildForkSeed(events, boundary)
    assert.ok(seed.length >= events.length)
    const childId = `sess_${randomUUID()}`
    const childData = await agent.session.readonlyView().fork(childId, {
      at: boundary, meta: { agentPreset: 'acme-custom-harness' },
    })
    const child = await ctx.agents.createFromData(childData, {
      mode: 'create', agentOptions: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    try {
      const childSession = ctx.sessions.get(childId)
      assert.equal(childSession, child.agent.session)
      assert.equal(ctx.agentPresets.presetForSession(childSession), 'acme-custom-harness')
      assert.equal(childSession.inheritedEventCount, events.length)
      assert.deepEqual(await childSession.readonlyView().readEvents(0, seed.length), seed)
      assert.deepEqual(childSession.deriveMessages(), agent.session.deriveMessages())
    } finally {
      await child.dispose()
    }
    assert.equal(ctx.sessions.get(childId), undefined)
    assert.equal(ctx.agents.get(childId), undefined)
  } finally {
    await disposeAgent?.().catch(() => {})
    await adapter.disposeAll().catch(() => {})
    await ctx.fiber.dispose().catch(() => {})
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('DSH 0.3.0-rc.2 Basic compacts between DSH tool steps and continues the same turn through a fresh ACP conversation', { timeout: 15_000 }, async (t) => {
  if (!DSH_ROOT) return t.skip('DSH 0.3.0-rc.2 not available')
  const mods = await loadDshModules()
  const oldText = 'Bulk context that should be shadowed. '.repeat(200)
  const summaryText = 'DSH_CHECKPOINT_FROM_SIDE_ROUTE'
  const toolMarker = 'TOOL_STEP_THEN_CONTINUE'
  let preCompactId, continuingId, sideCalls = 0, toolCalls = 0
  const { startTransport } = createRealMcpScriptedTransport(async ({ sessionId, blocks, mcpClient, emitUpdate }) => {
    const prompt = blocks.map(b => b.text ?? '').join('\n')
    if (prompt.includes(summaryText)) {
      assert.doesNotMatch(prompt, /Bulk context that should be shadowed/)
      assert.match(prompt, /acme_calc=12/)
      continuingId = sessionId
      emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CONTINUED_AFTER_CHECKPOINT' } })
    } else {
      assert.match(prompt, new RegExp(toolMarker))
      preCompactId = sessionId
      toolCalls++
      emitUpdate({ sessionUpdate: 'tool_call', title: 'mcp_ide-tools_acme_calc' })
      await mcpClient.rpc('tools/call', { name: 'acme_calc', arguments: { op: 'add', a: 7, b: 5 },
        _meta: { 'antigravity.google/conversation_id': sessionId } })
    }
    return { stopReason: 'end_turn' }
  })
  const { ctx, adapter, workDir } = await bootRealDshContext(mods, { startTransport })
  let disposeAgent
  try {
    thirdPartyToolsPlugin.apply(ctx)
    // Use only the engine's published configuration. The mock main model's capacity
    // prices the first big input above pressure only after its tool step lands.
    const originalResolveModel = adapter.resolveModel.bind(adapter)
    adapter.resolveModel = async (provider, model) => ({ ...await originalResolveModel(provider, model), context: { contextWindow: 2048 } })
    ctx.llm.registerAdapter(['fixture-summary'], new class extends mods.LlmAdapter {
      async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 8192 } } }
      async *stream(options) {
        assert.equal(options.purpose, 'compaction')
        assert.equal(options.model, 'digest')
        assert.ok(adapter.getSessionHost(options.sessionId)?.hasPendingTurn, 'the main ACP prompt must still be parked')
        sideCalls++
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: summaryText }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: summaryText } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }())
    await ctx.plugin(mods.TokenMeter)
    await ctx.plugin(mods.BasicCompactionEngine, { headroomTokens: 128, retainTokens: 1,
      summarizationProvider: 'fixture-summary', summarizationModel: 'digest' })
    const { agent, dispose } = await ctx.agents.create({
      sessionId: `sess_${randomUUID()}`, meta: { cwd: workDir, agentPreset: 'standard' },
      agentOptions: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    disposeAgent = dispose
    agent.send(mods.createUserMessage({ content: [{ type: 'text', text: oldText + toolMarker }], source: { kind: 'user' } }), 'next-turn', true)
    await agent.whenIdle()
    const events = agent.session.snapshotEvents()
    const committed = events.filter(e => e.type === 'compaction/end' && !e.data.error)
    assert.equal(sideCalls, 1, JSON.stringify(events.filter(e => e.type === 'compaction/end' || e.type === 'turn/end')))
    assert.equal(committed.length, 1)
    assert.equal(toolCalls, 1)
    assert.ok(preCompactId && continuingId)
    assert.notEqual(continuingId, preCompactId)
    const calls = events.filter(e => e.type === 'tool/call')
    const results = events.filter(e => e.type === 'tool/result')
    assert.equal(calls.length, 1)
    assert.equal(results.length, 1)
    assert.equal(results[0].data.message.toolCallId, calls[0].data.callId)
    assert.ok(calls[0].seq < results[0].seq && results[0].seq < committed[0].seq)
    assert.equal(agent.session.deriveMessages().filter(m => m.role === 'tool' && m.toolCallId === calls[0].data.callId).length, 1)
    assert.ok(events.some(e => e.type === 'step/start' && e.data.turn === committed[0].data.turn && e.seq > committed[0].seq))
    assert.equal(events.filter(e => e.type === 'turn/start').length, 1)
    assert.equal(events.findLast(e => e.type === 'turn/end').data.reason.kind, 'completed')
    assert.ok(agent.session.deriveMessages().some(m => m.source?.compactionId === committed[0].data.compactionId))
  } finally {
    await disposeAgent?.().catch(() => {})
    await adapter.disposeAll().catch(() => {})
    await ctx.fiber.dispose().catch(() => {})
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('Standard-only native AGY progressive disclosure routes deferred tools to dsh-deferred (zero discover_tools, zero restarts) while respecting explicit third-party deferLoading', async (t) => {
  if (!DSH_ROOT) return t.skip('DSH 0.3.0-rc.2 not available')
  const mods = await loadDshModules()
  const executedTools = []

  const { startTransport, observed } = createRealMcpScriptedTransport(
    async ({ sessionId, blocks, lazyMcpClient, emitUpdate }) => {
      const promptText = blocks.map((b) => b.text || '').join('\n')
      if (promptText.includes('USE_LAZY_TOOLS')) {
        assert.doesNotMatch(promptText, /<USER_REQUEST>/)
        const uri = mcpSchemaResourceUri(LAZY_MCP_SERVER_NAME, 'web_search')
        const schemaRes = await lazyMcpClient.rpc('resources/read', { uri })
        const schema = JSON.parse(schemaRes.contents[0].text)
        assert.equal(schema.name, 'web_search')

        emitUpdate({
          sessionUpdate: 'tool_call',
          title: 'MCP Tool web_search',
          rawInput: { ServerName: LAZY_MCP_SERVER_NAME, ToolName: 'web_search', Arguments: { q: 'agy-native' } },
        })
        const rWeb = await lazyMcpClient.rpc('tools/call', {
          name: 'web_search',
          arguments: { q: 'agy-native' },
          _meta: { 'antigravity.google/conversation_id': sessionId },
        })

        emitUpdate({
          sessionUpdate: 'tool_call',
          title: 'MCP Tool acme_deferred_lookup',
          rawInput: { ServerName: LAZY_MCP_SERVER_NAME, ToolName: 'acme_deferred_lookup', Arguments: { key: 'k1' } },
        })
        const r3p = await lazyMcpClient.rpc('tools/call', {
          name: 'acme_deferred_lookup',
          arguments: { key: 'k1' },
          _meta: { 'antigravity.google/conversation_id': sessionId },
        })

        emitUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `WEB=${rWeb.content[0].text};3P=${r3p.content[0].text}` },
        })
        return { stopReason: 'end_turn', usage: { inputTokens: 60, outputTokens: 20 } }
      }
      emitUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'DONE' },
      })
      return { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10 } }
    },
  )

  const { ctx, adapter, workDir } = await bootRealDshContext(mods, {
    startTransport,
    adapterConfig: { enhancements: { useStockDshMode: false } },
  })
  let disposeStd
  let disposePtc
  try {
    progressiveToolsPlugin.clearStandardActivatedTools()
    progressiveToolsPlugin.apply(ctx, { mode: 'native' })
    ctx.systemPrompt.section({
      name: 'deployment:persona-prefix',
      order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
      text: 'You are a coding agent powered by the {{model}} model.',
    })
    thirdPartyToolsPlugin.apply(ctx)
    const stockDefinition = {
      name: 'web_search',
      description: 'Upstream-origin web search fixture.',
      parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      async execute(args) {
        executedTools.push({ name: 'web_search', args })
        return `search:${args.q}`
      },
    }
    const stockPlugin = {
      inject: ['tools'],
      apply(scope) { scope.tools.register(stockDefinition) },
    }
    observeStandardToolOrigins(ctx, new Set([stockPlugin.apply]))
    await ctx.plugin(stockPlugin)
    assert.equal(defaultStandardDeferred(stockDefinition), true, 'Cordis accessor captured the exact registered definition')
    const independent = {
      ...stockDefinition, name: 'skill', description: 'A third-party tool with a stock name.',
    }
    ctx.tools.register(independent)
    assert.equal(defaultStandardDeferred(independent), false, 'matching a stock name does not confer stock origin')
    ctx.tools.register({
      name: 'acme_deferred_lookup',
      description: 'Third-party explicitly deferred lookup tool.',
      deferLoading: true,
      parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      async execute(args) {
        executedTools.push({ name: 'acme_deferred_lookup', args })
        return `lookup:${args.key}`
      },
    })

    const stdCreated = await ctx.agents.create({
      sessionId: `sess_${randomUUID()}`,
      meta: { cwd: workDir, agentPreset: 'standard' },
      agentOptions: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const agent = stdCreated.agent
    disposeStd = stdCreated.dispose

    agent.send(mods.createUserMessage({ content: [{ type: 'text', text: 'USE_LAZY_TOOLS' }], source: { kind: 'user' } }), 'next-turn', true)
    await agent.whenIdle()

    assert.ok(observed.advertisedToolsHistory[0].includes('acme_calc'), 'default third-party tool stays eager')
    assert.ok(observed.advertisedToolsHistory[0].includes('skill'), 'third-party stock-name tool stays eager')
    assert.ok(!observed.advertisedToolsHistory[0].includes('discover_tools'), 'native mode must NOT inject duplicate discover_tools')
    assert.ok(!observed.advertisedToolsHistory[0].includes('web_search'), 'built-in secondary Standard tool stays off eager list')
    assert.ok(!observed.advertisedToolsHistory[0].includes('acme_deferred_lookup'), 'explicit deferLoading third-party tool stays off eager list')

    assert.ok(observed.advertisedLazyToolsHistory[0].includes('web_search'))
    assert.ok(observed.advertisedLazyToolsHistory[0].includes('acme_deferred_lookup'))
    assert.match(observed.systemPrompts[0], /# dsh-deferred/)
    assert.match(observed.systemPrompts[0], /^<identity>\nYou are Antigravity,/)
    assert.equal((observed.systemPrompts[0].match(/<identity>/g) ?? []).length, 1)
    assert.doesNotMatch(observed.systemPrompts[0], /<artifacts>|powered by DeepSeek Harness/)

    const finalText = agent.session.deriveMessages().at(-1).content.map((b) => b.text).join('')
    assert.equal(finalText, 'WEB=search:agy-native;3P=lookup:k1')
    assert.deepEqual(executedTools.map((e) => e.name), ['web_search', 'acme_deferred_lookup'])
    assert.equal(adapter.getSessionHost(agent.id).processStarts, 1, 'native progressive disclosure must cause 0 ACP restarts')
    ctx.provide('agy2dsh', { config: normalizeConfig({ enhancements: { useStockDshMode: false }, acp: { standardAutoDefer: false } }) })
    agent.send(mods.createUserMessage({ content: [{ type: 'text', text: 'DISABLE_DEFAULTS' }], source: { kind: 'user' } }), 'next-turn', true)
    await agent.whenIdle()
    assert.ok(observed.advertisedToolsHistory.at(-1).includes('web_search'), 'the settings opt-out makes stock tools eager')
    assert.ok(observed.advertisedLazyToolsHistory.at(-1).includes('acme_deferred_lookup'), 'opt-out does not override explicit third-party deferral')


    const ptcCreated = await ctx.agents.create({
      sessionId: `sess_ptc_${randomUUID()}`,
      meta: { cwd: workDir, agentPreset: 'ptc' },
      agentOptions: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const ptcAgent = ptcCreated.agent
    disposePtc = ptcCreated.dispose
    ptcAgent.send(mods.createUserMessage({ content: [{ type: 'text', text: 'PTC_PING' }], source: { kind: 'user' } }), 'next-turn', true)
    await ptcAgent.whenIdle()
    assert.ok(observed.advertisedToolsHistory.at(-1).includes('web_search'), 'non-Standard does not apply implicit stock defaults')
    assert.ok(!observed.advertisedToolsHistory.at(-1).includes('acme_deferred_lookup'), 'non-Standard preset still respects explicit third-party deferLoading')
    assert.ok(observed.advertisedLazyToolsHistory.at(-1).includes('acme_deferred_lookup'))
  } finally {
    await disposePtc?.().catch(() => {})
    await disposeStd?.().catch(() => {})
    await adapter.disposeAll().catch(() => {})
    await ctx.fiber.dispose().catch(() => {})
    progressiveToolsPlugin.clearStandardActivatedTools()
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('Explicit fallback progressiveDisclosure mode preserves legacy discover_tools behavior', async (t) => {
  if (!DSH_ROOT) return t.skip('DSH 0.3.0-rc.2 not available')
  const mods = await loadDshModules()

  const { startTransport, observed } = createRealMcpScriptedTransport(
    async ({ sessionId, blocks, mcpClient, emitUpdate }) => {
      const promptText = blocks.map((b) => b.text || '').join('\n')
      if (promptText.includes('DISCOVER_WEB')) {
        emitUpdate({ sessionUpdate: 'tool_call', title: 'mcp_ide-tools_discover_tools' })
        const r = await mcpClient.rpc('tools/call', {
          name: 'discover_tools',
          arguments: { query: 'web' },
          _meta: { 'antigravity.google/conversation_id': sessionId },
        })
        emitUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `FOUND=${r.content[0].text}` },
        })
        return { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 15 } }
      }
      emitUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'DONE' },
      })
      return { stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10 } }
    },
  )

  const { ctx, adapter, workDir } = await bootRealDshContext(mods, {
    startTransport,
    adapterConfig: { enhancements: { useStockDshMode: false }, acp: { progressiveDisclosure: 'fallback' } },
  })
  let disposeAgent
  try {
    progressiveToolsPlugin.clearStandardActivatedTools()
    progressiveToolsPlugin.apply(ctx, { mode: 'fallback' })
    thirdPartyToolsPlugin.apply(ctx)
    ctx.tools.register({
      name: 'web_search',
      description: 'Explicitly deferred web search tool.',
      deferLoading: true,
      parameters: { type: 'object', properties: { q: { type: 'string' } } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      async execute() { return 'ok' },
    })

    const created = await ctx.agents.create({
      sessionId: `sess_${randomUUID()}`,
      meta: { cwd: workDir, agentPreset: 'standard' },
      agentOptions: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const agent = created.agent
    disposeAgent = created.dispose

    agent.send(mods.createUserMessage({ content: [{ type: 'text', text: 'DISCOVER_WEB' }], source: { kind: 'user' } }), 'next-turn', true)
    await agent.whenIdle()

    assert.ok(observed.advertisedToolsHistory[0].includes('acme_calc'))
    assert.ok(observed.advertisedToolsHistory[0].includes('discover_tools'))
    assert.ok(!observed.advertisedToolsHistory[0].includes('web_search'))

    agent.send(mods.createUserMessage({ content: [{ type: 'text', text: 'NEXT_TURN' }], source: { kind: 'user' } }), 'next-turn', true)
    await agent.whenIdle()
    assert.ok(observed.advertisedToolsHistory.at(-1).includes('web_search'), 'fallback discover_tools activates web_search')
  } finally {
    await disposeAgent?.().catch(() => {})
    await adapter.disposeAll().catch(() => {})
    await ctx.fiber.dispose().catch(() => {})
    progressiveToolsPlugin.clearStandardActivatedTools()
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('pinned DSH 0.3.0-rc.2 marks the actual upstream todo registration, not its name', async (t) => {
  if (!DSH_ROOT) return t.skip('DSH 0.3.0-rc.2 not available')
  const mods = await loadDshModules()
  const ctx = new mods.Context()
  const anchor = join(DSH_ROOT, 'lib', 'bin.js')
  const todo = await mods.load('@deepseek-ai/dsh-tool-todo')
  try {
    await ctx.plugin(mods.PersistedSessionDataService)
    await ctx.plugin(mods.SessionProjectionRegistry)
    await ctx.plugin(mods.SystemPrompt, { includeHarnessIdentity: false })
    await ctx.plugin(mods.ToolService)
    await ctx.plugin(mods.NativeToolRegistryPlugin)
    await installStandardToolOrigins(ctx, anchor)
    await ctx.plugin(todo, { allowParallelInProgress: false })
    const original = ctx.tools.get('todo_write')
    assert.ok(original)
    assert.equal(defaultStandardDeferred(original), true)
    assert.equal(defaultStandardDeferred({ ...original }), false)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('rc.2 host, RCM and Remote share new-session presets while the registry still resolves history', async (t) => {
  if (!DSH_ROOT) return t.skip('DSH 0.3.0-rc.2 not available')
  const mods = await loadDshModules()
  const ctx = new mods.Context()
  const { Service } = await mods.load('@deepseek-ai/cordis')
  class SessionController extends Service {
    constructor(scope) { super(scope, 'sessionController') }
    async create(request) { return request }
  }
  const retired = ['agy-optimized-preview', 'agy-optimized-e2']
  const visible = ['standard', 'chat', 'agy-native', 'acme', 'agy-optimized-custom']
  const ids = [...visible, ...retired, 'agy-dsh-standard']
  const originalEntry = process.argv[1]
  try {
    for (const service of [mods.Loader, mods.SessionStore, mods.PersistedSessionDataService,
      mods.SessionProjectionRegistry, mods.AgentRegistry, SessionController]) await ctx.plugin(service)
    await ctx.plugin(mods.AgentPresetRegistry, { default: retired[0] })
    const presets = ctx.get('agentPresets')
    for (const [order, id] of ids.entries()) await presets.register({ id, order, plugins: [] })
    const bundle = await ctx.plugin(await import('../src/index.mjs'), { stateFile: join(tmpdir(), `agy2dsh-${randomUUID()}.json`) })
    assert.deepEqual((await presets.list()).map(row => row.id), visible)
    const roster = (await presets.remoteExportList()).presets
    assert.deepEqual(roster.map(row => row.id), visible)
    assert.deepEqual(roster.filter(row => row.isDefault).map(row => row.id), ['agy-native'])
    assert.equal((await presets.resolve()).id, 'agy-native')
    assert.equal((await ctx.sessionController.create({ agentPreset: 'acme' })).agentPreset, 'acme')

    // Resolve the same typed RemoteError class as the Host CLI. No live
    // connection, storage backend, AGY process or profile is needed here.
    process.argv[1] = join(DSH_ROOT, 'lib', 'bin.js')
    const factory = createRoutingAgentFactory(ctx)
    for (const agentPreset of retired) {
      assert.equal((await presets.resolve(agentPreset)).id, agentPreset)
      assert.equal((await presets.readDocument(agentPreset)).agentPreset, agentPreset)
      const data = await ctx.sessionData.create(randomUUID(), { agentPreset: 'standard' })
      try {
        const session = ctx.sessions.prepare(data, { mode: 'create' })
        await assert.rejects(presets.select({ session }, agentPreset), { code: 'agent-preset/invalid' })
        await assert.rejects(ctx.sessionController.create({ agentPreset, sessionId: session.id }), { code: 'agent-preset/invalid' })
        assert.equal(presets.presetForSession(session), 'standard')
        await assert.rejects(factory.createAgent(ctx, { meta: { agentPreset } }), /existing sessions only/)
        await assert.rejects(presets.select({ id: session.id, session }, 'agy-native'),
          error => error.code === 'agent-preset/locked' &&
            error.details?.reason === 'agent-loop-requires-new-session')
        assert.equal(presets.presetForSession(session), 'standard')
      } finally { await data.close() }
    }
    await bundle.dispose()
    assert.deepEqual((await presets.list()).map(row => row.id), ids)
    assert.equal(presets.defaultId, retired[0])
  } finally {
    process.argv[1] = originalEntry
    await ctx.fiber.dispose()
  }
})

test('agent factory routes resume by recorded preset without claiming a write handle first', async (t) => {
  if (!DSH_ROOT) return t.skip('DSH 0.3.0-rc.2 not available')
  const mods = await loadDshModules()
  const { startTransport } = createRealMcpScriptedTransport(async ({ emitUpdate }) => {
    emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } })
    return { stopReason: 'end_turn' }
  })
  // No `sessionPersistence` backend here: the observed `sessionData` access
  // sequence shows which factory entry handled each resume.
  const { ctx, adapter, workDir, factory } = await bootRealDshContext(mods, { startTransport })
  const proto = Object.getPrototypeOf(ctx.sessionData)
  const realOpen = proto.open
  const modes = []
  proto.open = async function (id, options) {
    modes.push(options.mode)
    throw new Error(`sessionData.open(${options.mode})`)
  }
  try {
    await assert.rejects(ctx.agents.resume({ resumeSessionId: 'sess_native_unstored' }),
      error => /session persistence is not configured/.test(error.message),
      'a native preset must resume through the stock AgentLoop')
    assert.deepEqual(modes, ['read'], 'native resume must not claim the write handle')

    modes.length = 0
    factory.stateStore.set('sess_agy_recorded', { presetId: 'agy-native', cwd: workDir })
    await assert.rejects(ctx.agents.resume({ resumeSessionId: 'sess_agy_recorded' }),
      /sessionData\.open\(write\)/,
      'an AGY preset must restore writable Session data itself')
    assert.deepEqual(modes, ['read', 'write'])
  } finally {
    proto.open = realOpen
    await adapter.disposeAll().catch(() => {})
    await ctx.fiber.dispose().catch(() => {})
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('DSH 0.3.0-rc.2 ReactLoopAgent executes concurrent AGY MCP tools genuinely in parallel and resumes cleanly', async (t) => {
  if (!DSH_ROOT) return t.skip('DSH 0.3.0-rc.2 not available')
  const mods = await loadDshModules()
  let inFlight = 0
  let peakParallel = 0
  const barrier = Promise.withResolvers()

  const { startTransport } = createRealMcpScriptedTransport(
    async ({ sessionId, mcpClient, emitUpdate }) => {
      // Emit two concurrent tool calls in one batch over real TCP McpBridge
      emitUpdate({ sessionUpdate: 'tool_call', title: 'mcp_ide-tools_parallel_probe' })
      emitUpdate({ sessionUpdate: 'tool_call', title: 'mcp_ide-tools_parallel_probe' })
      const [r1, r2] = await Promise.all([
        mcpClient.rpc('tools/call', {
          name: 'parallel_probe',
          arguments: { tag: 'first' },
          _meta: { 'antigravity.google/conversation_id': sessionId },
        }),
        mcpClient.rpc('tools/call', {
          name: 'parallel_probe',
          arguments: { tag: 'second' },
          _meta: { 'antigravity.google/conversation_id': sessionId },
        }),
      ])
      emitUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `PARALLEL=${r1.content[0].text}+${r2.content[0].text}` },
      })
      return { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 20 } }
    },
  )

  const { ctx, adapter, workDir } = await bootRealDshContext(mods, { startTransport })
  let disposeAgent
  try {
    ctx.tools.register({
      name: 'parallel_probe',
      description: 'Barrier-synchronized probe that only completes when two calls execute concurrently.',
      isConcurrencySafe: () => true,
      parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      async execute(args) {
        inFlight++
        peakParallel = Math.max(peakParallel, inFlight)
        try {
          if (inFlight >= 2) barrier.resolve()
          // Under serial execution this barrier would time out; true parallel execution releases immediately.
          await Promise.race([
            barrier.promise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('tools did not run in parallel')), 2000)),
          ])
          return `ok:${args.tag}`
        } finally {
          inFlight--
        }
      },
    })

    const created = await ctx.agents.create({
      sessionId: `sess_par_${randomUUID()}`,
      meta: { cwd: workDir, agentPreset: 'standard' },
      agentOptions: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    disposeAgent = created.dispose
    created.agent.send(
      mods.createUserMessage({ content: [{ type: 'text', text: 'RUN_PARALLEL' }], source: { kind: 'user' } }),
      'next-turn',
      true,
    )
    await created.agent.whenIdle()

    assert.equal(peakParallel, 2, 'DSH ReactLoopAgent must execute both AGY tool calls concurrently')
    const msgs = created.agent.session.deriveMessages()
    const assistantWithCalls = msgs.find((m) => m.role === 'assistant' && m.content.some((b) => b.type === 'tool-call'))
    assert.equal(
      assistantWithCalls.content.filter((b) => b.type === 'tool-call').length,
      2,
      'both concurrent tool calls must appear in a single assistant message',
    )
    assert.equal(msgs.at(-1).content.map((b) => b.text).join(''), 'PARALLEL=ok:first+ok:second')
  } finally {
    await disposeAgent?.().catch(() => {})
    await adapter.disposeAll().catch(() => {})
    await ctx.fiber.dispose().catch(() => {})
    rmSync(workDir, { recursive: true, force: true })
  }
})
