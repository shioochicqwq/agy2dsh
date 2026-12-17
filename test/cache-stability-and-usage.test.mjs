import test from 'node:test'
import assert from 'node:assert/strict'
import * as net from 'node:net'
import { AgyBridgeHost, partitionMcpTools } from '../src/acp/agy-bridge-host.mjs'
import { McpBridge } from '../src/acp/mcp-bridge.mjs'
import { stableStringify } from '../src/acp/reconcile.mjs'

async function collect(stream) {
  const out = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

test('partitionMcpTools deterministically sorts tools by name and canonicalizes schema keys for prompt cache stability', () => {
  const toolsA = [
    {
      name: 'write_file',
      description: 'Write a file',
      parameters: {
        required: ['path', 'content'],
        properties: {
          content: { description: 'Body', type: 'string' },
          path: { type: 'string', description: 'Path' },
        },
        type: 'object',
      },
    },
    {
      name: 'bash',
      description: 'Run shell',
      parameters: { type: 'object', properties: { cmd: { type: 'string' } } },
    },
    {
      name: 'web_search',
      description: 'Search web',
      deferLoading: true,
      parameters: { properties: { q: { type: 'string' } }, type: 'object' },
    },
    {
      name: 'browser_open',
      description: 'Open URL',
      deferLoading: true,
      parameters: { type: 'object', properties: { url: { type: 'string' } } },
    },
  ]

  const toolsB = [
    toolsA[1],
    {
      name: 'write_file',
      description: 'Write a file',
      parameters: {
        type: 'object',
        properties: {
          path: { description: 'Path', type: 'string' },
          content: { type: 'string', description: 'Body' },
        },
        required: ['path', 'content'],
      },
    },
    toolsA[3],
    toolsA[2],
  ]

  const partA = partitionMcpTools(toolsA, { progressiveDisclosure: 'native' })
  const partB = partitionMcpTools(toolsB, { progressiveDisclosure: 'native' })

  assert.deepEqual(partA.eagerTools.map((t) => t.name), ['bash', 'write_file'])
  assert.deepEqual(partA.lazyTools.map((t) => t.name), ['browser_open', 'web_search'])
  assert.equal(JSON.stringify(partA), JSON.stringify(partB))
  assert.equal(stableStringify(partA), stableStringify(partB))
})

test('partitionMcpTools preserves a property literally named __proto__ when canonicalizing schemas', () => {
  const schema = JSON.parse('{"properties":{"__proto__":{"type":"string"},"z":{"type":"number"}},"type":"object"}')
  const part = partitionMcpTools([
    { name: 'proto_tool', description: 'Proto', parameters: schema },
  ], { progressiveDisclosure: 'native' })
  const properties = part.eagerTools[0].inputSchema.properties
  assert.ok(Object.hasOwn(properties, '__proto__'))
  assert.deepEqual(Object.getOwnPropertyDescriptor(properties, '__proto__').value, { type: 'string' })
  assert.match(JSON.stringify(part.eagerTools[0].inputSchema), /"__proto__"/)
})

test('McpBridge.updateTools skips notifications/tools/list_changed when canonical catalog is unchanged', async () => {
  const initialTools = [
    { name: 'bash', description: 'Run shell', inputSchema: { properties: {}, type: 'object' } },
  ]
  const bridge = new McpBridge(initialTools, async () => ({ content: [{ type: 'text', text: 'ok' }] }), undefined, {
    exposeResources: false,
  })
  const port = await bridge.listen()

  const frames = []
  const socket = net.createConnection({ host: '127.0.0.1', port })
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  let buf = ''
  socket.setEncoding('utf8')
  socket.on('data', (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      frames.push(msg)
      if (msg.method === 'notifications/tools/list_changed') {
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} })}\n`)
      }
    }
  })

  try {
    // Unchanged update must be a no-op and emit zero list_changed frames.
    const noOp = await bridge.updateTools([
      { inputSchema: { type: 'object', properties: {} }, description: 'Run shell', name: 'bash' },
    ], { waitForRefreshMs: 500 })
    assert.equal(noOp.refreshed, true)
    assert.equal(noOp.unchanged, true)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(frames.filter((f) => f.method === 'notifications/tools/list_changed').length, 0)

    // Real catalog change must still emit notifications/tools/list_changed and wait for refresh.
    const changed = await bridge.updateTools([
      { name: 'bash', description: 'Run shell', inputSchema: { properties: {}, type: 'object' } },
      { name: 'read', description: 'Read file', inputSchema: { properties: {}, type: 'object' } },
    ], { waitForRefreshMs: 1000 })
    assert.equal(changed.refreshed, true)
    assert.equal(changed.unchanged, undefined)
    assert.equal(frames.filter((f) => f.method === 'notifications/tools/list_changed').length, 1)
  } finally {
    socket.destroy()
    bridge.close()
  }
})

test('AgyBridgeHost skips spurious list_changed on reordered tools and avoids double-billing same SQLite generation on split batches', async () => {
  let updateCalls = 0
  let onCallRef
  let onUpdateRef
  let currentBoundary = {
    generation: null,
    maxContextTokens: 262_144,
  }

  const host = new AgyBridgeHost({
    toolBatchWindowMs: 5,
    toolBatchMaxWaitMs: 10,
    readBoundary: () => currentBoundary,
    readCheckpoint: () => ({ steps: 1, generations: 1, executions: 1, digest: 'd', fingerprint: 'v2:abc' }),
    startTransport: async ({ onCall, onUpdate }) => {
      onCallRef = onCall
      onUpdateRef = onUpdate
      let turnNo = 0
      let resolveExit
      const exited = new Promise((r) => { resolveExit = r })
      const configOptions = [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }]
      return {
        pid: 4242,
        exited,
        mcpChannelMode: 'unified',
        hasEagerBridge: true,
        hasLazyBridge: true,
        lazyServerName: 'dsh-tools',
        updateTools: async () => {
          updateCalls += 1
          return { refreshed: true }
        },
        close: async () => { resolveExit?.({ code: 0, signal: null }) },
        connection: {
          initialize: async () => ({ agentCapabilities: { loadSession: true } }),
          newSession: async () => ({
            sessionId: '11111111-1111-4111-8111-111111111111',
            configOptions,
          }),
          closeSession: async () => ({}),
          loadSession: async ({ sessionId }) => ({ sessionId, configOptions }),
          setSessionConfigOption: async () => ({ configOptions }),
          cancel: async () => ({}),
          prompt: ({ sessionId }) => new Promise((resolve) => {
            queueMicrotask(async () => {
              turnNo += 1
              if (turnNo === 1) {
                currentBoundary = {
                  generation: 0,
                  maxContextTokens: 262_144,
                  usage: { input: 1200, output: 150, cacheRead: 20_000, total: 21_350 },
                }
                onUpdateRef({
                  sessionId,
                  update: { sessionUpdate: 'usage_update', used: 21_350, size: 262_144 },
                })
                onUpdateRef({
                  sessionId,
                  update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_alpha' },
                })
                const p1 = onCallRef('alpha', { x: 1 }, sessionId)
                await new Promise((r) => setTimeout(r, 30))
                onUpdateRef({
                  sessionId,
                  update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_beta' },
                })
                const p2 = onCallRef('beta', { y: 2 }, sessionId)
                await Promise.all([p1, p2])
                currentBoundary = {
                  generation: 1,
                  maxContextTokens: 262_144,
                  usage: { input: 500, output: 80, cacheRead: 21_500, cacheWrite: 10, reasoning: 30, total: 22_090 },
                }
                onUpdateRef({
                  sessionId,
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done-1' } },
                })
                resolve({ stopReason: 'end_turn' })
                return
              }
              currentBoundary = {
                generation: 2,
                maxContextTokens: 262_144,
                usage: { input: 300, output: 60, cacheRead: 22_200, total: 22_560 },
              }
              onUpdateRef({
                sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done-2' } },
              })
              resolve({ stopReason: 'end_turn' })
            })
          }),
        },
      }
    },
  })

  try {
    const toolsOrder1 = [
      { name: 'beta', description: 'Beta', parameters: { properties: { y: { type: 'number' } }, type: 'object' } },
      { name: 'alpha', description: 'Alpha', parameters: { type: 'object', properties: { x: { type: 'number' } } } },
    ]
    const toolsOrder2 = [
      { name: 'alpha', description: 'Alpha', parameters: { properties: { x: { type: 'number' } }, type: 'object' } },
      { name: 'beta', description: 'Beta', parameters: { type: 'object', properties: { y: { type: 'number' } } } },
    ]

    const u1 = { role: 'user', content: [{ type: 'text', text: 'hi' }] }
    const s1 = await collect(host.stream({ provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1], tools: toolsOrder1 }))
    const call1 = s1.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')?.block
    assert.equal(call1.name, 'alpha')
    const uChunk1 = s1.find((c) => c.type === 'usage')?.usage
    assert.deepEqual(uChunk1, { inputTokens: 1200, outputTokens: 150, cacheReadTokens: 20_000, totalTokens: 21_350 })

    // Deliver alpha result; #lateBatch beta arrives on the SAME SQLite generation (0) — must NOT double-bill fallbackContextTokens!
    const a1 = { role: 'assistant', content: [call1], source: { kind: 'model', provider: 'antigravity-acp', model: 'gemini-4-neon', replayState: s1.at(-1).replayState } }
    const tr1 = { role: 'tool', toolCallId: call1.id, content: [{ type: 'text', text: 'r1' }] }
    const s2 = await collect(host.stream({ provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1, a1, tr1], tools: toolsOrder2 }))
    const call2 = s2.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')?.block
    assert.equal(call2.name, 'beta')
    assert.equal(s2.find((c) => c.type === 'usage'), undefined, 'same-generation #lateBatch must not re-bill fallbackContextTokens with 0 cacheRead')
    assert.equal(updateCalls, 0, 'reordered identical tools must not trigger updateTools / list_changed')
    assert.equal(host.listChangedRefreshes, 0)

    // Deliver beta result -> final generation 1 usage is emitted once cleanly
    const a2 = { role: 'assistant', content: [call2], source: { kind: 'model', provider: 'antigravity-acp', model: 'gemini-4-neon', replayState: s2.at(-1).replayState } }
    const tr2 = { role: 'tool', toolCallId: call2.id, content: [{ type: 'text', text: 'r2' }] }
    const s3 = await collect(host.stream({ provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1, a1, tr1, a2, tr2], tools: toolsOrder1 }))
    assert.deepEqual(s3.find((c) => c.type === 'usage')?.usage, {
      inputTokens: 500,
      outputTokens: 80,
      cacheReadTokens: 21_500,
      cacheWriteTokens: 10,
      reasoningTokens: 30,
      totalTokens: 22_090,
    })
    assert.equal(host.processStarts, 1)
    assert.equal(updateCalls, 0)
  } finally {
    await host.dispose({ deleteOwned: true })
  }
})

test('AgyBridgeHost maps canonical DSH TokenUsage field names on single-step final responses', async () => {
  const host = new AgyBridgeHost({
    readBoundary: () => ({ generation: null, maxContextTokens: 262_144 }),
    readCheckpoint: () => ({ steps: 1, generations: 1, executions: 1, digest: 'd', fingerprint: 'v2:abc' }),
    startTransport: async ({ onUpdate }) => {
      let resolveExit
      const exited = new Promise((r) => { resolveExit = r })
      const configOptions = [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }]
      return {
        pid: 4243,
        exited,
        mcpChannelMode: 'unified',
        hasEagerBridge: false,
        hasLazyBridge: false,
        close: async () => { resolveExit?.({ code: 0, signal: null }) },
        connection: {
          initialize: async () => ({ agentCapabilities: { loadSession: true } }),
          newSession: async () => ({
            sessionId: '22222222-2222-4222-8222-222222222222',
            configOptions,
          }),
          closeSession: async () => ({}),
          loadSession: async ({ sessionId }) => ({ sessionId, configOptions }),
          setSessionConfigOption: async () => ({ configOptions }),
          cancel: async () => ({}),
          prompt: ({ sessionId }) => new Promise((resolve) => {
            queueMicrotask(() => {
              onUpdate({
                sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
              })
              resolve({
                stopReason: 'end_turn',
                usage: {
                  inputTokens: 100,
                  outputTokens: 40,
                  cacheReadTokens: 60,
                  cacheWriteTokens: 5,
                  reasoningTokens: 15,
                  totalTokens: 205,
                },
              })
            })
          }),
        },
      }
    },
  })

  try {
    const chunks = await collect(host.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    assert.deepEqual(chunks.find((c) => c.type === 'usage')?.usage, {
      inputTokens: 100,
      outputTokens: 40,
      totalTokens: 205,
      cacheReadTokens: 60,
      cacheWriteTokens: 5,
      reasoningTokens: 15,
    })
  } finally {
    await host.dispose({ deleteOwned: true })
  }
})
