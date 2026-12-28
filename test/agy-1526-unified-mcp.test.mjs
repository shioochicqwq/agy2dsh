/**
 * AGY 1.5.26+ unified single-server per-tool MCP progressive disclosure &
 * AGY < 1.5.26 dual-channel fallback regression tests.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  isVersionAtLeast,
  parseSemver,
  readBinaryVersion,
  supportsNativePerToolMcpEagerness,
} from '../src/acp/agy-binary.mjs'
import {
  ALWAYS_LOAD_META_KEY,
  AgyBridgeHost,
  LAZY_MCP_SERVER_NAME,
  UNIFIED_MCP_SERVER_NAME,
  startDefaultBridgeTransport,
  toUnifiedMcpTools,
} from '../src/acp/agy-bridge-host.mjs'
import { createAgyLlmAdapter } from '../src/dsh-plugin/llm-provider.mjs'
import { McpBridge, mcpSchemaResourceUri } from '../src/acp/mcp-bridge.mjs'
import { normalizeConfig } from '../src/config.mjs'

async function collect(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function sendNdjson(socket, obj) {
  socket.write(`${JSON.stringify(obj)}\n`)
}

function createLineReader(socket) {
  let buf = ''
  const lines = []
  const waiters = []
  socket.setEncoding('utf8')
  socket.on('data', (chunk) => {
    buf += chunk
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      const parsed = JSON.parse(line)
      const w = waiters.shift()
      if (w) w(parsed)
      else lines.push(parsed)
    }
  })
  return () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((r) => waiters.push(r)))
}

test('semver detection accurately gates AGY 1.5.26+ native per-tool MCP eagerness', () => {
  assert.deepEqual(parseSemver('1.5.26'), [1, 5, 26])
  assert.deepEqual(parseSemver('agy 1.5.26-rc.1\n'), [1, 5, 26])
  assert.equal(parseSemver('unknown'), null)

  assert.equal(isVersionAtLeast('1.5.25', [1, 5, 26]), false)
  assert.equal(isVersionAtLeast('1.5.26', [1, 5, 26]), true)
  assert.equal(isVersionAtLeast('1.6.0', [1, 5, 26]), true)
  assert.equal(isVersionAtLeast('2.0.0', [1, 5, 26]), true)

  assert.equal(supportsNativePerToolMcpEagerness('1.5.25'), false)
  assert.equal(supportsNativePerToolMcpEagerness('1.5.26'), true)
  assert.equal(supportsNativePerToolMcpEagerness(null), false)

  assert.equal(normalizeConfig().acp.mcpChannelMode, 'auto')
  assert.equal(normalizeConfig({ acp: { mcpChannelMode: 'unified' } }).acp.mcpChannelMode, 'unified')
  assert.equal(normalizeConfig({ acp: { mcpChannelMode: 'dual' } }).acp.mcpChannelMode, 'dual')
  assert.equal(normalizeConfig({ acp: { mcpChannelMode: 'bogus' } }).acp.mcpChannelMode, 'auto')
})

test('toUnifiedMcpTools tags eager tools with antigravity/alwaysLoad and McpBridge scopes resources/list to lazy tools', async () => {
  const eager = [
    { name: 'read', description: 'Read file', inputSchema: { type: 'object', properties: {} } },
    { name: 'edit', description: 'Edit file', inputSchema: { type: 'object', properties: {} } },
  ]
  const lazy = [
    { name: 'web_search', description: 'Search web', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
  ]
  const unified = toUnifiedMcpTools(eager, lazy)
  assert.equal(unified.length, 3)
  assert.equal(unified[0]._meta?.[ALWAYS_LOAD_META_KEY], true)
  assert.equal(unified[1]._meta?.[ALWAYS_LOAD_META_KEY], true)
  assert.equal(unified[2]._meta?.[ALWAYS_LOAD_META_KEY], undefined)

  const bridge = new McpBridge(unified, async () => ({ content: [{ type: 'text', text: 'ok' }] }), undefined, {
    serverName: UNIFIED_MCP_SERVER_NAME,
    exposeResources: true,
    allowMultipleConnections: true,
  })
  await bridge.listen()
  const socket = net.createConnection({ host: '127.0.0.1', port: bridge.port })
  const nextLine = createLineReader(socket)
  try {
    await new Promise((r) => socket.once('connect', r))
    sendNdjson(socket, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const toolsRes = await nextLine()
    assert.equal(toolsRes.result.tools.length, 3)
    assert.equal(toolsRes.result.tools.find((t) => t.name === 'read')._meta?.[ALWAYS_LOAD_META_KEY], true)
    assert.equal(toolsRes.result.tools.find((t) => t.name === 'web_search')._meta?.[ALWAYS_LOAD_META_KEY], undefined)

    sendNdjson(socket, { jsonrpc: '2.0', id: 2, method: 'resources/list' })
    const resList = await nextLine()
    assert.deepEqual(
      resList.result.resources.map((r) => r.uri),
      [mcpSchemaResourceUri(UNIFIED_MCP_SERVER_NAME, 'web_search')],
    )

    sendNdjson(socket, {
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/read',
      params: { uri: mcpSchemaResourceUri(UNIFIED_MCP_SERVER_NAME, 'web_search') },
    })
    const resRead = await nextLine()
    const schema = JSON.parse(resRead.result.contents[0].text)
    assert.equal(schema.name, 'web_search')
    assert.equal(schema.parameters.properties.q.type, 'string')
  } finally {
    socket.destroy()
    bridge.close()
  }
})

test('AgyBridgeHost unified 1.5.26+ mode formats dsh-tools prompt, parks mcp_dsh-tools_* and call_mcp_tool, and refreshes on same PID', async () => {
  const createdSessions = []
  const updateCalls = []
  let activeOnCall
  let activeOnUpdate
  let activeTurn = 0

  const startTransport = async ({ eagerTools, lazyTools, onCall, onUpdate }) => {
    activeOnCall = onCall
    activeOnUpdate = onUpdate
    let tools = toUnifiedMcpTools(eagerTools, lazyTools)
    return {
      pid: 91526,
      mcpChannelMode: 'unified',
      lazyServerName: UNIFIED_MCP_SERVER_NAME,
      sessionMcpServers: [{ name: UNIFIED_MCP_SERVER_NAME, command: 'node', args: ['relay', '1'], env: [] }],
      hasUnifiedBridge: true,
      hasEagerBridge: true,
      hasLazyBridge: true,
      exited: new Promise(() => {}),
      close: () => {},
      updateTools: async ({ eagerTools: nextEager, lazyTools: nextLazy }) => {
        tools = toUnifiedMcpTools(nextEager, nextLazy)
        updateCalls.push(tools.map((t) => ({ name: t.name, alwaysLoad: t._meta?.[ALWAYS_LOAD_META_KEY] === true })))
        return { refreshed: true }
      },
      connection: {
        initialize: async () => ({ protocolVersion: 1, agentInfo: { version: '1.5.26' } }),
        newSession: async (params) => {
          createdSessions.push(params)
          return {
            sessionId: 'conv-unified-1526',
            configOptions: [
              { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
            ],
          }
        },
        loadSession: async (params) => {
          createdSessions.push({ loaded: true, ...params })
          return {
            configOptions: [
              { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
            ],
          }
        },
        closeSession: async () => ({}),
        setSessionConfigOption: async () => ({}),
        cancel: async () => {},
        prompt: async ({ sessionId }) => {
          activeTurn += 1
          if (activeTurn === 1) {
            // Announce eager tool via 1.5.26 unified `mcp_dsh-tools_<name>` title
            activeOnUpdate({
              sessionId,
              update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_read', rawInput: { path: 'a.txt' } },
            })
            await activeOnCall('read', { path: 'a.txt' }, sessionId)
            // Next announce lazy tool via `call_mcp_tool` on `ServerName: "dsh-tools"`
            activeOnUpdate({
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                title: 'MCP Tool web_search',
                rawInput: { ServerName: UNIFIED_MCP_SERVER_NAME, ToolName: 'web_search', Arguments: { q: 'acp' } },
              },
            })
            await activeOnCall('web_search', { q: 'acp' }, sessionId)
            activeOnUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'unified-ok' } } })
            return { stopReason: 'end_turn' }
          }
          // Turn 2 after live list_changed: renamed server fallback (`mcp_client_dsh-tools_hot_plugin`)
          activeOnUpdate({
            sessionId,
            update: { sessionUpdate: 'tool_call', title: 'Run mcp_client_dsh-tools_hot_plugin', rawInput: {} },
          })
          await activeOnCall('hot_plugin', {}, sessionId)
          activeOnUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hot-ok' } } })
          return { stopReason: 'end_turn' }
        },
      },
    }
  }

  const host = new AgyBridgeHost({ startTransport, mcpChannelMode: 'unified' })
  const baseTools = [
    { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
    { name: 'web_search', description: 'Search web', deferLoading: true, parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } },
  ]

  // Step 1 -> parks eager `read`
  const s1 = await collect(
    host.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'Base prompt' }] },
        { role: 'user', content: [{ type: 'text', text: 'Run read then web_search' }] },
      ],
      tools: baseTools,
    }),
  )
  assert.equal(host.mcpChannelMode, 'unified')
  assert.equal(host.processStarts, 1)
  const sysAppend = createdSessions[0]?._meta?.antigravity?.systemPrompt?.append ?? ''
  assert.match(sysAppend, new RegExp(`ServerName: "${UNIFIED_MCP_SERVER_NAME}"`))
  assert.match(sysAppend, new RegExp(`mcp-schema://${UNIFIED_MCP_SERVER_NAME}/`))
  assert.ok(!sysAppend.includes(LAZY_MCP_SERVER_NAME))

  const tc1 = s1.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')?.block
  assert.equal(tc1?.name, 'read')

  // Step 2 -> deliver `read` result, parks lazy `web_search`
  const msgs2 = [
    { role: 'system', content: [{ type: 'text', text: 'Base prompt' }] },
    { role: 'user', content: [{ type: 'text', text: 'Run read then web_search' }] },
    { role: 'assistant', content: [tc1] },
    { role: 'tool', toolCallId: tc1.id, content: [{ type: 'text', text: 'file-contents' }] },
  ]
  const s2 = await collect(
    host.stream({ provider: 'antigravity-acp', model: 'gemini-4-neon', messages: msgs2, tools: baseTools }),
  )
  const tc2 = s2.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')?.block
  assert.equal(tc2?.name, 'web_search')

  // Step 3 -> deliver `web_search` result -> completes turn 1
  const msgs3 = [
    ...msgs2,
    { role: 'assistant', content: [tc2] },
    { role: 'tool', toolCallId: tc2.id, content: [{ type: 'text', text: 'search-hits' }] },
  ]
  const s3 = await collect(
    host.stream({ provider: 'antigravity-acp', model: 'gemini-4-neon', messages: msgs3, tools: baseTools }),
  )
  assert.equal(s3.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'unified-ok')

  // Step 4 -> hot-add a new eager plugin tool -> refreshes in place on SAME PID (zero restarts!)
  const expandedTools = [
    ...baseTools,
    { name: 'hot_plugin', description: 'Hot plugin', parameters: { type: 'object', properties: {} } },
  ]
  const msgs4 = [
    ...msgs3,
    { role: 'assistant', content: [{ type: 'text', text: 'unified-ok' }] },
    { role: 'user', content: [{ type: 'text', text: 'Call hot_plugin' }] },
  ]
  const s4 = await collect(
    host.stream({ provider: 'antigravity-acp', model: 'gemini-4-neon', messages: msgs4, tools: expandedTools }),
  )
  assert.equal(host.processStarts, 1, 'unified list_changed must stay on the same PID')
  assert.equal(host.listChangedRefreshes, 1)
  assert.equal(updateCalls.length, 1)
  assert.ok(updateCalls[0].some((t) => t.name === 'hot_plugin' && t.alwaysLoad === true))
  assert.ok(updateCalls[0].some((t) => t.name === 'web_search' && t.alwaysLoad === false))
  const tc3 = s4.find((c) => c.type === 'block-end' && c.block?.type === 'tool-call')?.block
  assert.equal(tc3?.name, 'hot_plugin')

  host.close()
})

test('real stdio bridge cancels unsolicited ACP permission instead of leaving prompt blocked', {
  timeout: 5_000, skip: process.platform === 'win32',
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-acp-permission-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const child = join(dir, 'acp.mjs')
  const executable = join(dir, 'agy')
  const quote = value => "'" + value.replace(/'/g, "'\\''") + "'"
  writeFileSync(executable, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(child) + '\n', { mode: 0o700 })
  writeFileSync(child, `
import assert from 'node:assert/strict'
import readline from 'node:readline'
const io = readline.createInterface({ input: process.stdin })
const send = data => console.log(JSON.stringify({ jsonrpc: '2.0', ...data }))
let prompt
for await (const line of io) {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1 } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'fixture-session' } })
  } else if (msg.method === 'session/prompt') {
    prompt = msg.id
    send({ id: 'fixture-permission', method: 'session/request_permission', params: {
      sessionId: 'fixture-session', options: [{ optionId: 'native-allow', kind: 'allow_once' }],
    } })
    send({ id: 'fixture-fs', method: 'fs/read_text_file', params: { path: '/not-touched' } })
  } else if (msg.id === 'fixture-permission') {
    assert.deepEqual(msg.result, { outcome: { outcome: 'cancelled' } })
  } else if (msg.id === 'fixture-fs') {
    assert.equal(msg.error?.code, -32601)
    send({ id: prompt, result: { stopReason: 'end_turn' } })
  } else {
    assert.fail('unexpected ACP frame')
  }
}
`)
  const transport = await startDefaultBridgeTransport({
    executable, geminiDir: join(dir, 'gemini'), cwd: dir, mcpChannelMode: 'unified', turnTimeoutMs: 1_000,
    onCall: async () => assert.fail('native ACP permission must never run any DSH tool'),
    onUpdate: () => {},
  })
  try {
    await transport.connection.initialize({ protocolVersion: 1 })
    const { sessionId } = await transport.connection.newSession({ cwd: dir, mcpServers: [] })
    assert.deepEqual(await transport.connection.prompt({ sessionId, prompt: [{ type: 'text', text: 'fixture' }] }),
      { stopReason: 'end_turn' })
  } finally {
    transport.close()
    await transport.exited
  }
})

test('real local AGY 1.5.26+ startDefaultBridgeTransport uses unified dsh-tools channel (zero nc / --ide-mcp-port) and live list_changed', { timeout: 60_000 }, async (t) => {
  const agyBin = process.env.AGY_BIN || 'agy'
  if (!existsSync(agyBin)) {
    t.skip('Local agy binary not present')
    return
  }
  const version = readBinaryVersion(agyBin)
  if (!supportsNativePerToolMcpEagerness(version)) {
    t.skip(`Installed agy version (${version}) is < 1.5.26`)
    return
  }

  const workDir = mkdtempSync(join(tmpdir(), 'agy2dsh-1526-unified-'))
  let transport
  try {
    const eagerTools = [
      { name: 'dsh_u_eager', description: 'Eager check', inputSchema: { type: 'object', properties: {} } },
    ]
    const lazyTools = [
      { name: 'dsh_u_lazy', description: 'Lazy check', inputSchema: { type: 'object', properties: {} } },
    ]
    transport = await startDefaultBridgeTransport({
      executable: agyBin,
      cwd: workDir,
      eagerTools,
      lazyTools,
      progressiveDisclosure: 'native',
      mcpChannelMode: 'auto',
      onCall: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      onUpdate: () => {},
    })
    assert.equal(transport.mcpChannelMode, 'unified')
    assert.equal(transport.lazyServerName, UNIFIED_MCP_SERVER_NAME)
    assert.equal(transport.hasUnifiedBridge, true)
    assert.equal(transport.sessionMcpServers.length, 1)
    assert.equal(transport.sessionMcpServers[0].name, UNIFIED_MCP_SERVER_NAME)

    const init = await transport.connection.initialize({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'agy2dsh-test', version: '0.2.0' },
    })
    assert.equal(init.agentCapabilities?.mcpCapabilities?.http, true)

    const created = await transport.connection.newSession({
      cwd: workDir,
      mcpServers: transport.sessionMcpServers,
    })
    assert.ok(created?.sessionId)

    const refreshed = await transport.updateTools({
      eagerTools: [
        ...eagerTools,
        { name: 'dsh_u_hot', description: 'Hot added', inputSchema: { type: 'object', properties: {} } },
      ],
      lazyTools,
      eagerChanged: true,
      lazyChanged: false,
    })
    assert.equal(refreshed.refreshed, true)
    await transport.connection.closeSession({ sessionId: created.sessionId })
  } finally {
    transport?.close()
    // Windows keeps the worker's current directory locked until process exit.
    await transport?.exited
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('createAgyLlmAdapter reads optional Cordis services via ctx.get() without throwing on uninjected properties', async () => {
  const services = {
    sessions: {
      get: (id) => (id === 's1' ? { header: { cwd: '/tmp/strict-ctx', agentPreset: 'agy-dsh-standard' } } : undefined),
    },
    agents: {
      get: (id) => (id === 's1' ? { scope: { key: 'scope-s1' } } : undefined),
    },
    tools: {
      getAll: () => [
        { name: 'read', deferLoading: false },
        { name: 'plugin_deferred', deferLoading: true },
      ],
    },
    agentPresets: {
      presetForSession: () => 'agy-dsh-standard',
    },
    workingDirectory: {
      defaultDirectory: '/tmp/fallback',
      get: session => session.header.cwd + '/moved',
    },
  }
  const strictCordisCtx = new Proxy({ get: (k) => services[k] }, {
    get(target, prop, receiver) {
      if (prop in target || typeof prop === 'symbol') return Reflect.get(target, prop, receiver)
      throw new Error(`cannot get property ${JSON.stringify(prop)} without inject`)
    },
  })

  let capturedOptions = null
  const adapter = createAgyLlmAdapter({}, {
    ctx: strictCordisCtx,
    enableLiveProbe: false,
    createHost: () => ({
      async *stream(options, { cwd }) {
        assert.equal(cwd, '/tmp/strict-ctx/moved')
        capturedOptions = options
        yield { type: 'text-delta', text: 'strict-ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      close() {},
    }),
  })

  const chunks = []
  for await (const chunk of adapter.stream({
    sessionId: 's1',
    provider: 'antigravity-acp',
    model: 'gemini-4-carbon',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    tools: [
      { name: 'read', description: 'Read' },
      { name: 'web_search', description: 'Search' },
      { name: 'plugin_deferred', description: 'Plugin deferred' },
    ],
  })) {
    chunks.push(chunk)
  }

  assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'strict-ok')
  const byName = new Map((capturedOptions?.tools ?? []).map((t) => [t.name, t]))
  assert.equal(byName.get('read')?.deferLoading, undefined)
  assert.equal(byName.get('web_search')?.deferLoading, undefined, 'tool name alone does not identify the registering plugin')
  assert.equal(byName.get('plugin_deferred')?.deferLoading, true, 'Registry deferLoading rehydrated via ctx.get("tools")')
  adapter.close?.()
})
