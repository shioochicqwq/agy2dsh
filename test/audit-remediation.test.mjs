import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture, hello } from './fixtures/sqlite-seed.mjs'
import { AgyBridgeHost, BRIDGE_AGENT_NAME } from '../src/acp/agy-bridge-host.mjs'
import { AGY_PROVIDER_ID, DSH_PINNED_VERSION, normalizeConfig } from '../src/config.mjs'
import { AgyStateStore } from '../src/acp/state-store.mjs'
import { sweepOwnedOrphanConversations } from '../src/acp/conversation-lifetime.mjs'
import { importConversation } from '../src/acp/conversation-store.mjs'
import { DSH_APP_DATA } from '../src/acp/dsh-generation.mjs'
import { prepareHistory } from '../src/acp/native-history.mjs'
import { fields, one } from '../src/acp/protobuf.mjs'
import { MCP_INLINE_TEXT_BYTES, transcriptDigest } from '../src/acp/reconcile.mjs'
import { agyPlatformKey } from '../src/acp/agy-binary.mjs'
import { BUILDS, prepareRuntime } from '../src/acp/compatible-runtime.mjs'
import {
  stripHarnessDevContext,
  stripHarnessDevContextFromBlocks,
  stripHarnessDevContextFromText,
} from '../src/dsh-native/prompt-compat.mjs'
import { createAgyLlmAdapter, shrinkCompactionToolOutputs } from '../src/dsh-plugin/llm-provider.mjs'
import { buildEditToolDefinition } from '../src/dsh-native/pi-edit-tool.mjs'
import { AgyAcpAgent } from '../src/dsh-plugin/acp-agent.mjs'
import * as bundleEntry from '../src/index.mjs'

const primary = Object.freeze({ provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' })
const configOptions = [{ id: 'model', currentValue: primary.model, options: [{ value: primary.model }] }]
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })

// ── Item 6: AgyBridgeHost single-step usage & no cumulative double-counting ──

test('AgyBridgeHost reports per-generation single-step SQLite usage and never reports cumulative response.usage on multi-step tool turns', async (t) => {
  const f = fixture(t)
  const boundaries = [
    { generation: 0, maxContextTokens: 262_144, usage: { input: 1200, output: 150, cacheRead: 8000, total: 9350 } },
    { generation: 1, maxContextTokens: 262_144, usage: { input: 400, output: 200, cacheRead: 9500, total: 10100 } },
  ]
  let currentBoundaryIndex = -1
  let currentSid

  const host = new AgyBridgeHost({
    geminiDir: f.cwd,
    readBoundary: () => (currentBoundaryIndex >= 0 ? boundaries[currentBoundaryIndex] : { generation: null, maxContextTokens: 262_144 }),
    startTransport: async ({ onCall, onUpdate }) => {
      const exit = Promise.withResolvers()
      return {
        exited: exit.promise,
        close: () => exit.resolve(0),
        mcpChannelMode: 'unified',
        connection: {
          initialize: async () => hello,
          newSession: async () => ({ sessionId: (currentSid = f.seed(BRIDGE_AGENT_NAME)), configOptions }),
          closeSession: async () => ({}),
          loadSession: async ({ sessionId }) => ({ sessionId, configOptions }),
          setSessionConfigOption: async () => ({ configOptions }),
          cancel: async () => {},
          prompt: ({ sessionId }) => new Promise((resolve) => {
            queueMicrotask(async () => {
              currentBoundaryIndex = 0
              onUpdate({ sessionId, update: { sessionUpdate: 'usage_update', used: 9350, size: 1_048_576 } })
              onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_read', rawInput: { path: 'a.txt' } } })
              await onCall('read', { path: 'a.txt' }, sessionId)
              currentBoundaryIndex = 1
              onUpdate({ sessionId, update: { sessionUpdate: 'usage_update', used: 10100, size: 1_048_576 } })
              onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } })
              // AGY reports cumulative usage across both steps (19450 total) on session/prompt end_turn
              resolve({ stopReason: 'end_turn', usage: { inputTokens: 1600, outputTokens: 350, cachedReadTokens: 17500, totalTokens: 19450 } })
            })
          }),
        },
      }
    },
  })
  t.after(() => host.dispose({ deleteOwned: true }))

  const tools = [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }]
  const u1 = user('read a.txt')
  const step1 = await Array.fromAsync(host.stream({ ...primary, messages: [u1], tools }, { cwd: f.cwd }))
  assert.equal(step1.at(-1).reason.kind, 'tool-calls')
  const usage1 = step1.find(c => c.type === 'usage')?.usage
  assert.deepEqual(usage1, { inputTokens: 1200, outputTokens: 150, cacheReadTokens: 8000, totalTokens: 9350 })
  assert.equal(host.localMaxContextTokens, 262_144)

  const tc = step1.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block
  const a1 = { role: 'assistant', content: [tc], source: { kind: 'model', ...primary, replayState: step1.at(-1).replayState } }
  const tr1 = { role: 'tool', toolCallId: tc.id, toolName: 'read', content: [{ type: 'text', text: 'hello' }] }
  const step2 = await Array.fromAsync(host.stream({ ...primary, messages: [u1, a1, tr1], tools }, { cwd: f.cwd }))
  assert.equal(step2.at(-1).reason.kind, 'stop')
  const usage2 = step2.find(c => c.type === 'usage')?.usage
  // Single-step generation 1 usage (10100), NOT cumulative 19450!
  assert.deepEqual(usage2, { inputTokens: 400, outputTokens: 200, cacheReadTokens: 9500, totalTokens: 10100 })
})

test('AgyBridgeHost falls back to usage_update.used (not cumulative response.usage) on multi-step tool turn when SQLite boundary is unreadable', async (t) => {
  const f = fixture(t)
  const host = new AgyBridgeHost({
    geminiDir: f.cwd,
    readBoundary: () => undefined,
    startTransport: async ({ onCall, onUpdate }) => {
      const exit = Promise.withResolvers()
      return {
        exited: exit.promise,
        close: () => exit.resolve(0),
        mcpChannelMode: 'unified',
        connection: {
          initialize: async () => hello,
          newSession: async () => ({ sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions }),
          closeSession: async () => ({}),
          loadSession: async ({ sessionId }) => ({ sessionId, configOptions }),
          setSessionConfigOption: async () => ({ configOptions }),
          cancel: async () => {},
          prompt: ({ sessionId }) => new Promise((resolve) => {
            queueMicrotask(async () => {
              onUpdate({ sessionId, update: { sessionUpdate: 'usage_update', used: 12_000, size: 1_048_576 } })
              onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_read' } })
              await onCall('read', { path: 'x' }, sessionId)
              onUpdate({ sessionId, update: { sessionUpdate: 'usage_update', used: 15_000, size: 1_048_576 } })
              onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } })
              // Cumulative inflated usage (500K) must NOT be reported as final step usage
              resolve({ stopReason: 'end_turn', usage: { inputTokens: 490_000, outputTokens: 10_000, totalTokens: 500_000 } })
            })
          }),
        },
      }
    },
  })
  t.after(() => host.dispose({ deleteOwned: true }))

  const tools = [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }]
  const u1 = user('read x')
  const s1 = await Array.fromAsync(host.stream({ ...primary, messages: [u1], tools }, { cwd: f.cwd }))
  const tc = s1.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block
  const a1 = { role: 'assistant', content: [tc], source: { kind: 'model', ...primary, replayState: s1.at(-1).replayState } }
  const tr1 = { role: 'tool', toolCallId: tc.id, toolName: 'read', content: [{ type: 'text', text: 'ok' }] }
  const s2 = await Array.fromAsync(host.stream({ ...primary, messages: [u1, a1, tr1], tools }, { cwd: f.cwd }))
  const usage2 = s2.find(c => c.type === 'usage')?.usage
  assert.deepEqual(usage2, { inputTokens: 15_000, outputTokens: 0, totalTokens: 15_000 })
})

// ── Item 1: Dynamic SQLite maxContextTokens + CONTEXT_WINDOW_EXCEEDED + Pure AGY-only chunked /compact ──

test('AgyBridgeHost enforces dynamically observed SQLite maxContextTokens and LlmAdapter maps primary AGY_PREFIX_TRIM to CONTEXT_WINDOW_EXCEEDED', async (t) => {
  const f = fixture(t)
  let boundary = { generation: 0, maxContextTokens: 500, overheadTokens: 100, usage: { input: 200, output: 50, cacheRead: 0, total: 250 } }
  const adapter = createAgyLlmAdapter({}, {
    enableLiveProbe: false,
    hostOptions: {
      geminiDir: f.cwd,
      readBoundary: () => boundary,
      startTransport: async ({ onUpdate }) => {
        const exit = Promise.withResolvers()
        return {
          exited: exit.promise,
          close: () => exit.resolve(0),
          mcpChannelMode: 'unified',
          connection: {
            initialize: async () => hello,
            newSession: async () => ({ sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions }),
            closeSession: async () => ({}),
            loadSession: async ({ sessionId }) => ({ sessionId, configOptions }),
            setSessionConfigOption: async () => ({ configOptions }),
            cancel: async () => {},
            prompt: async ({ sessionId }) => {
              onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } })
              return { stopReason: 'end_turn' }
            },
          },
        }
      },
    },
  })
  t.after(() => adapter.disposeAll())

  // First turn succeeds and observes local maxContextTokens = 500 from SQLite
  const r1 = await Array.fromAsync(adapter.stream({ ...primary, sessionId: 's1', messages: [user('hi')] }))
  assert.equal(r1.at(-1).reason.kind, 'stop')
  assert.equal(adapter.getSessionHost('s1').localMaxContextTokens, 500)

  // Next turn exceeds the observed 500-token local budget (~2000 tokens fresh)
  const huge = user('x'.repeat(8000))
  const r2 = await Array.fromAsync(adapter.stream({ ...primary, sessionId: 's1', messages: [user('hi'), { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, huge] }))
  const end = r2.at(-1).reason
  assert.equal(end.kind, 'error')
  assert.equal(end.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(end.failure.details?.agyCode, 'AGY_PREFIX_TRIM')
})

test('pure AGY-only compaction shrinks largest tool outputs into ONE retry while preserving legal tool pairs and fails explicitly without K+1 chunking', async (t) => {
  const seenRequests = []
  const config = normalizeConfig({ compactor: { fallbackEnabled: true } })
  const session = { id: 'agy-only', seq: 1, header: { agentPreset: 'standard' }, deriveMessages: () => [] }
  const ctx = {
    get: (k) => k === 'agy2dsh' ? { config } : k === 'sessions' ? { get: () => session } : undefined,
  }
  const adapter = createAgyLlmAdapter({}, {
    ctx,
    enableLiveProbe: false,
    createHost: () => ({
      async *stream(options) {
        seenRequests.push(options.messages)
        // Reject any request whose total text exceeds 1800 chars (cold start without localMax)
        const totalChars = options.messages.reduce((n, m) => n + JSON.stringify(m.content).length, 0)
        if (totalChars > 1800) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AGY_PREFIX_TRIM', message: 'prefix rejected' } } }
          return
        }
        // Assert shrunk request keeps every tool-call / tool-result pair intact
        const open = new Set()
        for (const msg of options.messages) {
          if (msg.role === 'assistant' && Array.isArray(msg.content)) {
            for (const b of msg.content) if (b.type === 'tool-call') open.add(b.id)
          } else if (msg.role === 'tool') {
            assert.ok(open.delete(msg.toolCallId), `unpaired tool result ${msg.toolCallId}`)
          }
        }
        assert.equal(open.size, 0, 'unclosed tool calls inside shrunk compaction request')
        const summaryText = 'SINGLE_SHRUNK_SUMMARY'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: summaryText }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: summaryText } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      async dispose() {},
    }),
  })
  t.after(() => adapter.disposeAll())

  const messages = [
    user('Please investigate the build failure.'),
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"p":"1"}' }] },
    { role: 'tool', toolCallId: 'c1', toolName: 'read', isError: true, content: [{ type: 'text', text: 'ERR_LOG_HEAD ' + 'B'.repeat(2500) }] },
    user('Now check second file.'),
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'read', arguments: '{"p":"2"}' }] },
    { role: 'tool', toolCallId: 'c2', toolName: 'read', content: [{ type: 'text', text: 'small-ok-result' }] },
    user('Summarize everything.'),
  ]
  const chunks = await Array.fromAsync(adapter.stream({ ...primary, sessionId: 'agy-only', purpose: 'compaction', messages }))
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  const finalText = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.equal(finalText, 'SINGLE_SHRUNK_SUMMARY')
  assert.equal(seenRequests.length, 2, 'cold-start overflow should make only ONE shrunk retry (no K+1 chunking)')
  const shrunkTool1 = seenRequests[1].find(m => m.role === 'tool' && m.toolCallId === 'c1')
  const shrunkTool2 = seenRequests[1].find(m => m.role === 'tool' && m.toolCallId === 'c2')
  assert.match(shrunkTool1.content[0].text, /tool=read, status=error, original=\d+ bytes/)
  assert.match(shrunkTool1.content[0].text, /ERR_LOG_HEAD/)
  assert.equal(shrunkTool2.content[0].text, 'small-ok-result', 'small tool output must remain untouched')

  // Pure user prose exceeding window (no shrinkable tool outputs) fails explicitly without K+1 chunking
  seenRequests.length = 0
  const hugeProse = [user('Z'.repeat(1200)), { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, user('W'.repeat(1200)), user('Summarize.')]
  const failed = await Array.fromAsync(adapter.stream({ ...primary, sessionId: 'agy-only', purpose: 'compaction', messages: hugeProse }))
  assert.equal(failed.at(-1).reason.kind, 'error')
  assert.equal(failed.at(-1).reason.failure.code, 'AGY_PREFIX_TRIM')
  assert.equal(seenRequests.length, 1, 'must fail directly without falling back to K+1 chunked summarization')
})

// ── Item 3 / Follow-up #1: >10 KiB text spills hot (0 rebuild); multimodal image rebuilds via SQLite ──

test('AgyBridgeHost spills >10 KiB text-only tool results to private tmpdir and hot-reuses live ACP turn (0 rebuild)', async (t) => {
  const f = fixture(t)
  const importedConversationIds = []
  let cancelCount = 0
  const mcpReplies = []

  const host = new AgyBridgeHost({
    geminiDir: f.cwd,
    startTransport: async ({ onCall, onUpdate }) => {
      const exit = Promise.withResolvers()
      return {
        exited: exit.promise,
        close: () => exit.resolve(0),
        mcpChannelMode: 'unified',
        connection: {
          initialize: async () => hello,
          newSession: async () => ({ sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions }),
          closeSession: async () => ({}),
          loadSession: async ({ sessionId }) => {
            importedConversationIds.push(sessionId)
            return { sessionId, configOptions }
          },
          setSessionConfigOption: async () => ({ configOptions }),
          cancel: async () => { cancelCount++ },
          prompt: ({ sessionId }) => new Promise((resolve) => {
            queueMicrotask(async () => {
              onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_read', rawInput: { path: 'big.txt' } } })
              onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_glob', rawInput: { pattern: '*.js' } } })
              onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_read', rawInput: { path: 'small.txt' } } })
              const [r1, r2, r3] = await Promise.all([
                onCall('read', { path: 'big.txt' }, sessionId),
                onCall('glob', { pattern: '*.js' }, sessionId),
                onCall('read', { path: 'small.txt' }, sessionId),
              ])
              mcpReplies.push(r1, r2, r3)
              onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'HOT_SPILLED_OK' } } })
              resolve({ stopReason: 'end_turn' })
            })
          }),
        },
      }
    },
  })

  const tools = [
    { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'glob', description: 'Glob files', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } },
  ]
  const u1 = user('read big.txt, glob, and read small.txt in parallel')
  const s1 = await Array.fromAsync(host.stream({ ...primary, messages: [u1], tools }, { cwd: f.cwd }))
  assert.equal(s1.at(-1).reason.kind, 'tool-calls')
  const callBlocks = s1.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)
  assert.equal(callBlocks.length, 3)
  const [tc1, tc2, tc3] = callBlocks
  const a1 = { role: 'assistant', content: callBlocks, source: { kind: 'model', ...primary, replayState: s1.at(-1).replayState } }

  const bigOutput = Array.from({ length: 400 }, (_, i) => `LINE_${i}: ${'BIG_DATA_'.repeat(4)}`).join('\n')
  assert.ok(Buffer.byteLength(bigOutput, 'utf8') > MCP_INLINE_TEXT_BYTES)
  const tr1 = { role: 'tool', toolCallId: tc1.id, toolName: 'read', content: [{ type: 'text', text: bigOutput }] }
  const tr2 = { role: 'tool', toolCallId: tc2.id, toolName: 'glob', content: [{ type: 'text', text: 'index.js' }] }
  const tr3 = { role: 'tool', toolCallId: tc3.id, toolName: 'read', content: [{ type: 'text', text: 'small-content' }] }

  const s2 = await Array.fromAsync(host.stream({ ...primary, messages: [u1, a1, tr2, tr1, tr3], tools }, { cwd: f.cwd }))
  assert.equal(s2.at(-1).reason.kind, 'stop')
  assert.equal(s2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'HOT_SPILLED_OK')
  assert.equal(importedConversationIds.length, 0, 'text-only >10 KiB must NOT trigger SQLite rebuild')
  assert.equal(cancelCount, 0, 'hot reuse must NOT cancel the live turn')
  assert.equal(mcpReplies.length, 3)

  const r1Text = mcpReplies[0].content[0].text
  assert.ok(Buffer.byteLength(r1Text, 'utf8') <= MCP_INLINE_TEXT_BYTES, 'spilled preview must stay <= 10240 UTF-8 bytes')
  assert.match(r1Text, /Full output saved to: (\S+?)\.(?:\s|$)/)
  const spillPath = r1Text.match(/Full output saved to: (\S+?)\.(?:\s|$)/)[1].trim()
  assert.ok(!spillPath.startsWith(f.cwd), 'spill file must live in private tmpdir, never polluting workspace cwd')
  assert.equal(readFileSync(spillPath, 'utf8'), bigOutput)
  assert.equal(mcpReplies[1].content[0].text, 'index.js')
  assert.equal(mcpReplies[2].content[0].text, 'small-content')

  const spillDir = host.spillDir
  assert.ok(spillDir && existsSync(spillDir))
  await host.dispose({ deleteOwned: true })
  assert.equal(existsSync(spillDir), false, 'dispose() must clean up private spill directory')
})

test('AgyBridgeHost delivers parallel tool calls in one batch and routes multimodal image results via unified SQLite rebuild with mcp_dsh-tools_ prefix', async (t) => {
  const f = fixture(t)
  const promptsSent = []
  const importedConversationIds = []
  let cancelCount = 0

  const host = new AgyBridgeHost({
    geminiDir: f.cwd,
    startTransport: async ({ onCall, onUpdate }) => {
      const exit = Promise.withResolvers()
      let activeTurnResolve = null
      return {
        exited: exit.promise,
        close: () => exit.resolve(0),
        mcpChannelMode: 'unified',
        connection: {
          initialize: async () => hello,
          newSession: async () => ({ sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions }),
          closeSession: async () => ({}),
          loadSession: async ({ sessionId }) => {
            importedConversationIds.push(sessionId)
            return { sessionId, configOptions }
          },
          setSessionConfigOption: async () => ({ configOptions }),
          cancel: async () => {
            cancelCount++
            activeTurnResolve?.({ stopReason: 'cancelled' })
            activeTurnResolve = null
          },
          prompt: ({ sessionId, prompt }) => new Promise((resolve) => {
            const text = prompt.map(b => b.text || '').join('\n')
            promptsSent.push({ sessionId, text })
            activeTurnResolve = resolve
            queueMicrotask(async () => {
              if (promptsSent.length === 1) {
                // Emit THREE parallel tool calls in one batch (multimodal >10 KiB + small + small)
                onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_read', rawInput: { path: 'big.txt' } } })
                onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_glob', rawInput: { pattern: '*.js' } } })
                onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_read', rawInput: { path: 'small.txt' } } })
                const p1 = onCall('read', { path: 'big.txt' }, sessionId)
                const p2 = onCall('glob', { pattern: '*.js' }, sessionId)
                const p3 = onCall('read', { path: 'small.txt' }, sessionId)
                await Promise.all([p1, p2, p3])
                if (activeTurnResolve === resolve) {
                  activeTurnResolve = null
                  resolve({ stopReason: 'end_turn' })
                }
              } else {
                onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ALL_THREE_RECEIVED' } } })
                activeTurnResolve = null
                resolve({ stopReason: 'end_turn' })
              }
            })
          }),
        },
      }
    },
  })
  t.after(() => host.dispose({ deleteOwned: true }))

  const tools = [
    { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'glob', description: 'Glob files', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } },
  ]
  const u1 = user('read big.txt, glob, and read small.txt in parallel')
  const s1 = await Array.fromAsync(host.stream({ ...primary, messages: [u1], tools }, { cwd: f.cwd }))
  assert.equal(s1.at(-1).reason.kind, 'tool-calls')
  const callBlocks = s1.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)
  assert.equal(callBlocks.length, 3, 'all 3 concurrent tool calls must be delivered in one single step')
  assert.deepEqual(callBlocks.map(b => b.name), ['read', 'glob', 'read'])
  const [tc1, tc2, tc3] = callBlocks
  const a1 = { role: 'assistant', content: callBlocks, source: { kind: 'model', ...primary, replayState: s1.at(-1).replayState } }

  // Multimodal image result in parallel batch -> unified SQLite rebuild preserving all 3 pairs!
  const bigOutput = 'BIG_IMAGE_CAPTION_'.repeat(600)
  const tr1 = {
    role: 'tool',
    toolCallId: tc1.id,
    toolName: 'read',
    content: [
      { type: 'text', text: bigOutput },
      { type: 'image', data: 'iVBORw0KGgo=', mediaType: 'image/png' },
    ],
  }
  const tr2 = { role: 'tool', toolCallId: tc2.id, toolName: 'glob', content: [{ type: 'text', text: 'index.js' }] }
  const tr3 = { role: 'tool', toolCallId: tc3.id, toolName: 'read', content: [{ type: 'text', text: 'small-content' }] }

  const s2 = await Array.fromAsync(host.stream({ ...primary, messages: [u1, a1, tr2, tr1, tr3], tools }, { cwd: f.cwd }))
  assert.equal(s2.at(-1).reason.kind, 'stop')
  assert.equal(s2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'ALL_THREE_RECEIVED')
  assert.equal(importedConversationIds.length, 1, 'should rebuild via SQLite import')
  assert.equal(cancelCount, 1, 'cancels old parked turn once for unified rebuild')
  assert.ok(!promptsSent.some(p => p.text.includes('<tool_result')), 'must NEVER inject multimodal tool result into <USER_REQUEST>')

  const importedId = importedConversationIds[0]
  const rows = f.withDb(importedId, db => db.prepare('SELECT idx, step_type, metadata, step_payload FROM steps ORDER BY idx').all())
  const assistantSteps = rows.filter(r => r.step_type === 15)
  assert.equal(assistantSteps.length, 1, 'parallel batch imports as one single type-15 assistant step')
  const toolCalls = fields(one(assistantSteps[0].step_payload, 20))
    .filter(field => field.number === 7)
    .map(field => one(field.value, 2).toString())
  const toolResults = rows.filter(r => r.step_type === 132).map(r => ({
    name: one(one(r.metadata, 4), 2).toString(),
    text: one(one(one(r.step_payload, 140), 2), 1).toString(),
  }))
  assert.deepEqual(toolCalls, ['mcp_dsh-tools_read', 'mcp_dsh-tools_glob', 'mcp_dsh-tools_read'])
  assert.deepEqual(toolResults, [
    { name: 'mcp_dsh-tools_glob', text: 'index.js' },
    { name: 'mcp_dsh-tools_read', text: bigOutput },
    { name: 'mcp_dsh-tools_read', text: 'small-content' },
  ])
})

test('AgyBridgeHost hot-reuses live ACP turn for parallel <=10 KiB tool results (even out-of-order) with accurate single-step usage', async (t) => {
  const f = fixture(t)
  const boundaries = [
    { generation: 0, maxContextTokens: 262_144, usage: { input: 1000, output: 120, cacheRead: 4000, total: 5120 } },
    { generation: 1, maxContextTokens: 262_144, usage: { input: 600, output: 180, cacheRead: 5200, total: 5980 } },
  ]
  let boundaryIdx = -1
  let promptCount = 0
  let loadCount = 0
  let cancelCount = 0
  const settledReplies = {}

  const host = new AgyBridgeHost({
    geminiDir: f.cwd,
    readBoundary: () => (boundaryIdx >= 0 ? boundaries[boundaryIdx] : { generation: null, maxContextTokens: 262_144 }),
    startTransport: async ({ onCall, onUpdate }) => {
      const exit = Promise.withResolvers()
      return {
        exited: exit.promise,
        close: () => exit.resolve(0),
        mcpChannelMode: 'unified',
        connection: {
          initialize: async () => hello,
          newSession: async () => ({ sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions }),
          closeSession: async () => ({}),
          loadSession: async ({ sessionId }) => { loadCount++; return { sessionId, configOptions } },
          setSessionConfigOption: async () => ({ configOptions }),
          cancel: async () => { cancelCount++ },
          prompt: ({ sessionId }) => new Promise((resolve) => {
            promptCount++
            queueMicrotask(async () => {
              boundaryIdx = 0
              onUpdate({ sessionId, update: { sessionUpdate: 'usage_update', used: 5120, size: 1_048_576 } })
              onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_read', rawInput: { path: 'a.txt' } } })
              onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_read', rawInput: { path: 'b.txt' } } })
              onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_glob', rawInput: { pattern: '*.md' } } })
              // Simulate slight arrival jitter (3ms) between concurrent MCP calls
              const p1 = onCall('read', { path: 'a.txt' }, sessionId)
              await delay(3)
              const p2 = onCall('read', { path: 'b.txt' }, sessionId)
              await delay(3)
              const p3 = onCall('glob', { pattern: '*.md' }, sessionId)
              const [r1, r2, r3] = await Promise.all([p1, p2, p3])
              settledReplies.a = r1.content[0].text
              settledReplies.b = r2.content[0].text
              settledReplies.g = r3.content[0].text
              boundaryIdx = 1
              onUpdate({ sessionId, update: { sessionUpdate: 'usage_update', used: 5980, size: 1_048_576 } })
              onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${settledReplies.a}|${settledReplies.b}|${settledReplies.g}` } } })
              resolve({ stopReason: 'end_turn', usage: { inputTokens: 9999, outputTokens: 999, totalTokens: 10998 } })
            })
          }),
        },
      }
    },
  })
  t.after(() => host.dispose({ deleteOwned: true }))

  const tools = [
    { name: 'read', description: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'glob', description: 'Glob', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } },
  ]
  const u1 = user('inspect three files')
  const s1 = await Array.fromAsync(host.stream({ ...primary, messages: [u1], tools }, { cwd: f.cwd }))
  assert.equal(s1.at(-1).reason.kind, 'tool-calls')
  const calls = s1.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)
  assert.equal(calls.length, 3)
  const uStep1 = s1.filter(c => c.type === 'usage')
  assert.equal(uStep1.length, 1, 'single usage emission for the whole parallel batch')
  assert.deepEqual(uStep1[0].usage, { inputTokens: 1000, outputTokens: 120, cacheReadTokens: 4000, totalTokens: 5120 })

  const a1 = { role: 'assistant', content: calls, source: { kind: 'model', ...primary, replayState: s1.at(-1).replayState } }
  // Return results out-of-order (c3, c1, c2) to prove ID-based parallel settlement
  const tr3 = { role: 'tool', toolCallId: calls[2].id, toolName: 'glob', content: [{ type: 'text', text: 'README.md' }] }
  const tr1 = { role: 'tool', toolCallId: calls[0].id, toolName: 'read', content: [{ type: 'text', text: 'A_BODY' }] }
  const tr2 = { role: 'tool', toolCallId: calls[1].id, toolName: 'read', content: [{ type: 'text', text: 'B_BODY' }] }

  const s2 = await Array.fromAsync(host.stream({ ...primary, messages: [u1, a1, tr3, tr1, tr2], tools }, { cwd: f.cwd }))
  assert.equal(s2.at(-1).reason.kind, 'stop')
  assert.equal(s2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'A_BODY|B_BODY|README.md')
  assert.deepEqual(settledReplies, { a: 'A_BODY', b: 'B_BODY', g: 'README.md' })
  assert.equal(promptCount, 1, 'hot-reuse must stay on the same single ACP prompt turn')
  assert.equal(loadCount, 0, 'hot-reuse must not trigger SQLite rebuild')
  assert.equal(cancelCount, 0, 'hot-reuse must not cancel the ACP turn')
  assert.deepEqual(s2.find(c => c.type === 'usage')?.usage, { inputTokens: 600, outputTokens: 180, cacheReadTokens: 5200, totalTokens: 5980 })
})

test('AgyBridgeHost parallel batch handles abort during collection and shared holdLimitMs detach without cascading queued timeout', async (t) => {
  const f = fixture(t)
  const timers = []
  const fakeSchedule = (ms, cb) => {
    const entry = { ms, cb, cancelled: false }
    timers.push(entry)
    return { cancel() { entry.cancelled = true } }
  }
  let activeResolve = null
  let cancelCount = 0
  const mcpReplies = []
  const promptHistory = []

  const host = new AgyBridgeHost({
    geminiDir: f.cwd,
    holdLimitMs: 120_000,
    toolBatchWindowMs: 25,
    schedule: fakeSchedule,
    startTransport: async ({ onCall, onUpdate }) => {
      const exit = Promise.withResolvers()
      return {
        exited: exit.promise,
        close: () => exit.resolve(0),
        mcpChannelMode: 'unified',
        connection: {
          initialize: async () => hello,
          newSession: async () => ({ sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions }),
          closeSession: async () => ({}),
          loadSession: async ({ sessionId }) => ({ sessionId, configOptions }),
          setSessionConfigOption: async () => ({ configOptions }),
          cancel: async () => {
            cancelCount++
            const res = activeResolve
            activeResolve = null
            res?.({ stopReason: 'cancelled' })
          },
          prompt: ({ sessionId, prompt }) => new Promise((resolve) => {
            const text = prompt.map(b => b.text || '').join('\n')
            promptHistory.push(text)
            activeResolve = resolve
            queueMicrotask(async () => {
              if (text.includes('DETACH_PARALLEL')) {
                onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_read', rawInput: { path: '1' } } })
                onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_read', rawInput: { path: '2' } } })
                const [r1, r2] = await Promise.all([
                  onCall('read', { path: '1' }, sessionId),
                  onCall('read', { path: '2' }, sessionId),
                ])
                mcpReplies.push(r1, r2)
              } else if (text.includes('ABORT_COLLECT')) {
                onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_read', rawInput: { path: 'abort' } } })
                const r = await onCall('read', { path: 'abort' }, sessionId)
                mcpReplies.push(r)
              } else {
                onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DETACHED_RESUMED_OK' } } })
                activeResolve = null
                resolve({ stopReason: 'end_turn' })
              }
            })
          }),
        },
      }
    },
  })
  t.after(() => host.dispose({ deleteOwned: true }))

  const tools = [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }]

  // Part A: Parked parallel batch uses ONE shared holdLimitMs timer -> firing it detaches BOTH calls cleanly
  const u1 = user('DETACH_PARALLEL')
  const s1 = await Array.fromAsync(host.stream({ ...primary, messages: [u1], tools }, { cwd: f.cwd }))
  const calls = s1.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)
  assert.equal(calls.length, 2)
  const holdTimers = timers.filter(tm => tm.ms === 120_000 && !tm.cancelled)
  assert.equal(holdTimers.length, 1, 'parallel batch must use exactly one shared holdLimitMs timer')

  // Fire shared holdLimitMs timer while DSH is still executing both tools
  holdTimers[0].cb()
  await delay(10)
  assert.equal(cancelCount, 1)
  assert.equal(mcpReplies.length, 2, 'both parked MCP calls settle with detach notice')
  assert.ok(mcpReplies.every(r => r.isError && r.content[0].text.includes('Tool transport cancelled')))

  // Resume with both completed results -> both delivered in lateToolResultPrompt on the same conversation!
  const a1 = { role: 'assistant', content: calls, source: { kind: 'model', ...primary, replayState: s1.at(-1).replayState } }
  const tr1 = { role: 'tool', toolCallId: calls[0].id, toolName: 'read', content: [{ type: 'text', text: 'LATE_ONE' }] }
  const tr2 = { role: 'tool', toolCallId: calls[1].id, toolName: 'read', content: [{ type: 'text', text: 'LATE_TWO' }] }
  const s2 = await Array.fromAsync(host.stream({ ...primary, messages: [u1, a1, tr1, tr2], tools }, { cwd: f.cwd }))
  assert.equal(s2.at(-1).reason.kind, 'stop')
  assert.equal(s2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'DETACHED_RESUMED_OK')
  assert.match(promptHistory.at(-1), /LATE_ONE/)
  assert.match(promptHistory.at(-1), /LATE_TWO/)

  // Part B: Aborting during batch collection window cleans up #collecting fail-closed
  const abort = new AbortController()
  const prevReplies = mcpReplies.length
  const abortPromise = Array.fromAsync(host.stream({ ...primary, messages: [user('ABORT_COLLECT')], tools, signal: abort.signal }, { cwd: f.cwd }))
  await delay(5) // inside 25ms collection window
  abort.abort()
  const abortedChunks = await abortPromise
  assert.equal(abortedChunks.at(-1).reason.kind, 'aborted')
  await delay(5)
  assert.equal(mcpReplies.length, prevReplies + 1, 'collected MCP call must be settled on abort')
  assert.equal(mcpReplies.at(-1).isError, true)
  assert.equal(host.hasPendingTurn, false)
})

test('prepareHistory toolNamePrefix prefixes bridge tool names without double-prefixing or changing transcriptDigest', async () => {
  const messages = [
    user('run'),
    { role: 'assistant', content: [{ type: 'tool-call', id: 't1', name: 'bash', arguments: '{"command":"ls"}' }] },
    { role: 'tool', toolCallId: 't1', toolName: 'bash', content: [{ type: 'text', text: 'ok' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 't2', name: 'mcp_dsh-tools_read', arguments: '{"path":"a"}' }] },
    { role: 'tool', toolCallId: 't2', toolName: 'mcp_dsh-tools_read', content: [{ type: 'text', text: 'ok2' }] },
  ]
  const bridged = await prepareHistory(messages, undefined, { toolNamePrefix: 'mcp_dsh-tools_' })
  const native = await prepareHistory(messages)
  assert.equal(bridged.digest, transcriptDigest(messages))
  assert.equal(bridged.digest, native.digest)
  assert.equal(bridged.steps[1].calls[0].name, 'mcp_dsh-tools_bash')
  assert.equal(bridged.steps[2].call.name, 'mcp_dsh-tools_bash')
  assert.equal(bridged.steps[3].calls[0].name, 'mcp_dsh-tools_read')
  assert.equal(native.steps[1].calls[0].name, 'bash')
})

// ── Item 2: Orphan .db safe sweep, AgyAcpAgent idleStopMs, auxiliary concurrency cap ──

test('sweepOwnedOrphanConversations reclaims only provably owned unreferenced agy2dsh stores and protects native/referenced/busy stores', async (t) => {
  const f = fixture(t)
  const store = new AgyStateStore(join(f.cwd, 'state.json'))
  t.after(() => store.close())

  const age = (file) => {
    const old = new Date(Date.now() - 30 * 60_000)
    utimesSync(file, old, old)
  }

  // 1. Owned bridge orphan (older than graceMs) -> MUST be collected
  const bridgeOrphan = f.seed(BRIDGE_AGENT_NAME)
  age(f.file(bridgeOrphan))

  // 2. Owned bridge DB still referenced by stateStore -> MUST be preserved
  const bridgeReferenced = f.seed(BRIDGE_AGENT_NAME)
  age(f.file(bridgeReferenced))
  store.set('sess-1', { nativeId: bridgeReferenced }, { resources: [{ nativeId: bridgeReferenced, geminiDir: f.cwd, owned: true }] })

  // 3. Owned bridge DB within grace period -> MUST be preserved
  const bridgeFresh = f.seed(BRIDGE_AGENT_NAME)

  // 4. Owned bridge DB with running background task -> MUST be preserved
  const bridgeBusy = f.seed(BRIDGE_AGENT_NAME)
  age(f.file(bridgeBusy))
  const taskDir = join(f.cwd, 'antigravity-cli', 'brain', bridgeBusy, '.system_generated', 'tasks')
  mkdirSync(taskDir, { recursive: true })
  writeFileSync(join(taskDir, 'job.json'), JSON.stringify({ status: 'running' }))

  // 5. Imported-receipt orphan (empty agent, but .checkpoints has agy-1.5.28/steps-2) -> MUST be collected
  const seedForImport = f.seed()
  const history = await prepareHistory([user('hello')])
  const imported = importConversation({ geminiDir: f.cwd, cwd: f.cwd, binding: { provider: AGY_PROVIDER_ID } }, history, seedForImport)
  age(f.file(imported.conversationId))
  // Keep seedForImport untouched as an untracked native "" DB (also aged)
  age(f.file(seedForImport))

  // 6. Native user DB (empty agent "") -> MUST NEVER be deleted!
  const nativeUserDb = f.seed('')
  age(f.file(nativeUserDb))

  // 7. Non-agy2dsh custom agent DB ("e2") -> MUST NEVER be deleted!
  const otherAgentDb = f.seed('e2')
  age(f.file(otherAgentDb))

  // 8. DSH_APP_DATA orphan -> MUST be collected
  const dshId = randomUUID()
  const dshDir = join(f.cwd, DSH_APP_DATA, 'conversations')
  mkdirSync(dshDir, { recursive: true })
  const dshFile = join(dshDir, `${dshId}.db`)
  copyFileSync(f.file(nativeUserDb), dshFile)
  age(dshFile)

  const result = await sweepOwnedOrphanConversations(store, { geminiDir: f.cwd, graceMs: 10 * 60_000 })
  assert.equal(result.collected, 3)
  assert.equal(existsSync(f.file(bridgeOrphan)), false)
  assert.equal(existsSync(f.file(imported.conversationId)), false)
  assert.equal(existsSync(dshFile), false)

  assert.equal(existsSync(f.file(bridgeReferenced)), true)
  assert.equal(existsSync(f.file(bridgeFresh)), true)
  assert.equal(existsSync(f.file(bridgeBusy)), true)
  assert.equal(existsSync(f.file(nativeUserDb)), true)
  assert.equal(existsSync(f.file(seedForImport)), true)
  assert.equal(existsSync(f.file(otherAgentDb)), true)
})

test('AgyAcpAgent stops idle ACP worker after idleStopMs and reconnects on next send', async (t) => {
  const f = fixture(t)
  const store = new AgyStateStore(join(f.cwd, 'state.json'))
  const events = []
  const session = {
    id: 'idle-test',
    header: { cwd: f.cwd },
    snapshotEvents: () => events,
    append: (type, data) => events.push({ type, data }),
    deriveMessages: () => events.flatMap(({ type, data }) => type === 'user/message' ? [data] : type === 'assistant/message' ? [data.message] : []),
  }
  let connects = 0
  let closes = 0
  const agent = new AgyAcpAgent({
    ctx: { get: (k) => k === 'sessions' ? { flush: async () => {} } : undefined },
    session,
    stateStore: store,
    presetId: 'agy-native',
    options: primary,
    config: normalizeConfig({ acp: { executable: '/unused', geminiDir: f.cwd, idleStopMs: 1_000 } }),
    connect: (opts) => {
      connects++
      return {
        close() { closes++ },
        async shutdown() { closes++ },
        notify() {},
        async request(method, params) {
          if (method === 'initialize') return hello
          if (method === 'session/new') return { sessionId: f.seed(), configOptions }
          if (method === 'session/load') return { sessionId: params.sessionId, configOptions }
          if (method === 'session/prompt') {
            opts.onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } })
            return { stopReason: 'end_turn' }
          }
          return {}
        },
      }
    },
  })
  // Override timer duration to 60ms for fast deterministic test
  agent.config.acp.idleStopMs = 60
  t.after(async () => { await agent.dispose(); store.close() })

  agent.send('first')
  await agent.whenIdle()
  assert.equal(connects, 1)
  assert.ok(agent.conn, 'worker should be connected right after turn')

  await delay(140)
  assert.equal(agent.conn, null, 'idle worker should be closed after idleStopMs')
  assert.ok(closes >= 1)

  agent.send('second')
  await agent.whenIdle()
  assert.equal(connects, 2, 'next send should reconnect cleanly')
})

test('LlmAdapter caps concurrent auxiliary ACP processes via acp.maxConcurrentAuxiliary', async (t) => {
  let active = 0
  let peak = 0
  let started = 0
  const gates = []
  const adapter = createAgyLlmAdapter({ acp: { maxConcurrentAuxiliary: 2 } }, {
    enableLiveProbe: false,
    createHost: () => ({
      async *stream() {
        active++
        started++
        peak = Math.max(peak, active)
        const gate = Promise.withResolvers()
        gates.push(gate)
        try {
          await gate.promise
          yield { type: 'text-delta', text: 'ok' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        } finally {
          active--
        }
      },
      async dispose() {},
    }),
  })
  t.after(() => adapter.disposeAll())

  const runs = [0, 1, 2, 3].map((i) => Array.fromAsync(adapter.stream({ ...primary, purpose: 'title', messages: [user(`t${i}`)] })))
  await delay(20)
  assert.equal(started, 2)
  assert.equal(peak, 2)

  // Release first two, then next two
  gates.shift().resolve()
  gates.shift().resolve()
  await delay(20)
  assert.equal(started, 4)
  assert.equal(peak, 2)
  gates.shift().resolve()
  gates.shift().resolve()
  const results = await Promise.all(runs)
  assert.equal(results.length, 4)
})

// ── Item 4: harness-dev-context boundary stripping + provider-isolated Custom Mode overlay ──

test('harness-dev-context is stripped unconditionally at the AGY boundary while preserving user prose', async (t) => {
  const sysWithDevContext = [
    'You are a coding agent.',
    'The runtime context names the DeepSeek Harness implementation checkout. The checkout location and current working directory are separate values and may differ; never infer the working directory from the checkout path. Use pwd to determine the current working directory. Use this checkout only to inspect or extend DSH itself.',
    'You are interacting with the user through the DeepSeek Harness Web GUI whose URL the runtime context names. When the user refers to "this page", "this GUI", or "this app" without naming another target, they mean this GUI. The browser provides no implicit DOM, route, or screenshot context. The client-plugin HMR receiver is active, but client-plugin changes reload without a refresh only while `pnpm run dev:web` is also running from this same checkout to rebuild their bundles; verify that watcher before promising automatic updates. Every other change — the apps/web shell and plain packages — requires rebuilding the affected Web artifacts and verifying this existing URL after a page refresh. Starting another server does not update this GUI. The apps/web Vite entry builds the shell but is not a standalone application because only dsh web injects window.__DSH_BOOT__. Do not start a replacement server unless the user asks; if one is needed, use a managed background job and verify its exact URL.',
    'Keep this instruction.',
  ].join('\n\n')
  assert.equal(stripHarnessDevContext(sysWithDevContext), 'You are a coding agent.\n\nKeep this instruction.')

  const reminderWithDevLines = [
    '<system-reminder>',
    'Current working directory: "/repo".',
    'Current DeepSeek Harness implementation checkout: "/opt/dsh".',
    'Current DeepSeek Harness Web GUI URL: "http://127.0.0.1:3080".',
    '</system-reminder>',
    'User prose mentioning Current DeepSeek Harness Web GUI URL: "http://example.com". stays verbatim.',
  ].join('\n')
  const cleaned = stripHarnessDevContextFromText(reminderWithDevLines)
  assert.match(cleaned, /Current working directory: "\/repo"\./)
  assert.doesNotMatch(cleaned, /implementation checkout: "\/opt\/dsh"/)
  assert.match(cleaned, /User prose mentioning Current DeepSeek Harness Web GUI URL: "http:\/\/example\.com"\. stays verbatim\./)

  const onlyDevReminder = [{ type: 'text', text: '<system-reminder>\nCurrent DeepSeek Harness Web GUI URL: "http://127.0.0.1:3080".\n</system-reminder>' }, { type: 'text', text: 'hello' }]
  assert.deepEqual(stripHarnessDevContextFromBlocks(onlyDevReminder), [{ type: 'text', text: 'hello' }])

  // Verify AgyBridgeHost strips both system prompt & outbound user reminder blocks before ACP
  const f = fixture(t)
  let sentSystem = ''
  let sentPrompt = ''
  const host = new AgyBridgeHost({
    geminiDir: f.cwd,
    startTransport: async ({ onUpdate }) => {
      const exit = Promise.withResolvers()
      return {
        exited: exit.promise,
        close: () => exit.resolve(0),
        mcpChannelMode: 'unified',
        connection: {
          initialize: async () => hello,
          newSession: async (params) => {
            sentSystem = params._meta?.antigravity?.systemPrompt?.append ?? ''
            return { sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions }
          },
          closeSession: async () => ({}),
          setSessionConfigOption: async () => ({ configOptions }),
          prompt: async ({ sessionId, prompt }) => {
            sentPrompt = prompt.map(b => b.text || '').join('\n')
            onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } })
            return { stopReason: 'end_turn' }
          },
        },
      }
    },
  })
  t.after(() => host.dispose({ deleteOwned: true }))
  const res = await Array.fromAsync(host.stream({ ...primary, system: sysWithDevContext, messages: [user(reminderWithDevLines)] }, { cwd: f.cwd }))
  assert.equal(res.at(-1).reason.kind, 'stop')
  assert.doesNotMatch(sentSystem, /DeepSeek Harness Web GUI/)
  assert.match(sentSystem, /Keep this instruction\./)
  assert.doesNotMatch(sentPrompt, /implementation checkout: "\/opt\/dsh"/)
  assert.match(sentPrompt, /Current working directory: "\/repo"\./)
})

test('Custom Mode overlays Pi edit strictly on AGY standard/ptc/cordis agents and leaves Stock DSH Mode and non-AGY providers untouched', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy2dsh-overlay-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let useStockDshMode = true
  const rawConfig = {
    stateFile: join(dir, 'state.json'),
    enhancements: {
      useStockDshMode: { get: () => useStockDshMode },
      fileEditBackend: 'pi',
    },
  }
  const listeners = new Map()
  const agents = new Map()
  const effects = []
  const ctx = {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(fn)
      return () => listeners.get(event)?.delete(fn)
    },
    get: (k) => k === 'agents' ? agents : undefined,
    effect: (fn) => { effects.push(fn()) },
  }
  const emit = (event, ...args) => { for (const fn of listeners.get(event) ?? []) fn(...args) }

  bundleEntry.apply(ctx, rawConfig)
  t.after(async () => { for (const stop of effects) await stop?.() })

  function makeAgent(id, preset, provider) {
    let currentProvider = provider
    const registered = []
    const agent = {
      id,
      session: { id, header: { agentPreset: preset } },
      model: { current: () => ({ provider: currentProvider, model: 'm' }) },
      ctx: {
        get: (k) => k === 'tools' ? {
          register(def) {
            registered.push(def.name)
            return () => { const i = registered.indexOf(def.name); if (i >= 0) registered.splice(i, 1) }
          },
        } : undefined,
      },
      registered,
      setProvider(next) { currentProvider = next; emit('session/event', agent.session, { type: 'model/selection' }) },
    }
    agents.set(id, agent)
    emit('agent/created', { agent })
    return agent
  }

  const agyStd = makeAgent('a1', 'standard', AGY_PROVIDER_ID)
  const nonAgyStd = makeAgent('a2', 'standard', 'deepseek-official')
  const agyMinimal = makeAgent('a3', 'minimal', AGY_PROVIDER_ID)

  // Default Stock DSH Mode: ZERO Pi edit overlays anywhere
  assert.deepEqual(agyStd.registered, [])
  assert.deepEqual(nonAgyStd.registered, [])
  assert.deepEqual(agyMinimal.registered, [])

  // Turn off Stock DSH Mode -> ONLY AGY Standard gets Pi edit overlay; non-AGY & Minimal stay untouched
  useStockDshMode = false
  emit('loader/volatile-update')
  assert.deepEqual(agyStd.registered, ['edit'])
  assert.deepEqual(nonAgyStd.registered, [])
  assert.deepEqual(agyMinimal.registered, [])

  // Switching AGY Standard session to non-AGY provider detaches Pi edit immediately
  agyStd.setProvider('magpie')
  assert.deepEqual(agyStd.registered, [])
  // Switching back to AGY re-attaches Pi edit
  agyStd.setProvider(AGY_PROVIDER_ID)
  assert.deepEqual(agyStd.registered, ['edit'])
})

// ── Item 5: Summary model scope + bare-machine auto-download of AGY 1.5.28 ──

test('compactor.summarizationScope routes only AGY Standard compaction when set to all, strips reasoningEffort cross-provider, and never hijacks non-AGY providers', async (t) => {
  const config = normalizeConfig({
    compactor: {
      summarizationProvider: 'deepseek-official',
      summarizationModel: 'deepseek-flash',
      summarizationScope: 'agy-native',
    },
  })
  const sessions = new Map([['std-1', { id: 'std-1', header: { agentPreset: 'standard' } }]])
  let hook
  const ctx = {
    get: (k) => k === 'agy2dsh' ? { config } : k === 'sessions' ? sessions : undefined,
    on: (ev, fn) => { if (ev === 'llm/stream') hook = fn; return () => {} },
  }
  const adapter = createAgyLlmAdapter({}, { ctx, enableLiveProbe: false })
  t.after(() => adapter.disposeAll())

  const seen = []
  const run = async (req) => {
    await Array.fromAsync(hook(req, async function* () {
      seen.push({ provider: req.provider, model: req.model, reasoningEffort: req.reasoningEffort })
      yield { type: 'finish', reason: { kind: 'stop' } }
    }))
  }

  // Scope 'agy-native' (default): Standard compaction on AGY keeps its original provider/model
  await run({ provider: AGY_PROVIDER_ID, model: 'gemini-4-neon', reasoningEffort: 'xhigh', sessionId: 'std-1', purpose: 'compaction', messages: [user('hi')] })
  assert.deepEqual(seen.at(-1), { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon', reasoningEffort: 'xhigh' })

  // Scope 'all': AGY Standard compaction redirects to configured summary model and strips provider-specific reasoningEffort
  config.compactor.summarizationScope = 'all'
  await run({ provider: AGY_PROVIDER_ID, model: 'gemini-4-neon', reasoningEffort: 'xhigh', sessionId: 'std-1', purpose: 'compaction', messages: [user('hi')] })
  assert.deepEqual(seen.at(-1), { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: undefined })

  // Scope 'all': Non-AGY providers (magpie / deepseek / openai) are NEVER hijacked
  await run({ provider: 'magpie', model: 'gpt-x', reasoningEffort: 'medium', sessionId: 'std-1', purpose: 'compaction', messages: [user('hi')] })
  assert.deepEqual(seen.at(-1), { provider: 'magpie', model: 'gpt-x', reasoningEffort: 'medium' })
})

test('prepareRuntime downloads AGY 1.5.28 on a bare machine with no pre-installed agy, while failing closed on an explicit missing executable', async (t) => {
  const platform = await agyPlatformKey()
  if (!BUILDS[platform]) return t.skip('requires a supported platform')
  const dshHome = await mkdtemp(join(tmpdir(), 'agy-bare-'))
  t.after(() => rmSync(dshHome, { recursive: true, force: true }))

  // 1. Explicit nonexistent executable fails closed with AGY_MISSING without calling fetch
  let fetched = 0
  await assert.rejects(
    prepareRuntime({ dshHome, executable: '/nonexistent-explicit-agy', fetchImpl: async () => { fetched++; return new Response('x') } }),
    { code: 'AGY_MISSING' },
  )
  assert.equal(fetched, 0)

  // 2. Unset executable on bare machine (no PATH / no HOME agy) proceeds to download from Google
  const origPath = process.env.PATH
  const origAgyBin = process.env.AGY_BIN
  const origHome = process.env.HOME
  process.env.PATH = ''
  delete process.env.AGY_BIN
  process.env.HOME = dshHome
  try {
    let downloadUrl = null
    await assert.rejects(
      prepareRuntime({
        dshHome,
        intercept: false,
        fetchImpl: async (url) => { downloadUrl = url; return new Response('corrupt-body') },
      }),
      { code: 'AGY_ARCHIVE_MISMATCH' },
    )
    assert.equal(downloadUrl, BUILDS[platform].url)
  } finally {
    process.env.PATH = origPath
    if (origAgyBin !== undefined) process.env.AGY_BIN = origAgyBin
    if (origHome !== undefined) process.env.HOME = origHome
  }
})

// ── Follow-up #2: #lateBatch concurrent sibling never silently dropped on rebuild ──

test('AgyBridgeHost preserves #lateBatch sibling tool calls when first batch triggers SQLite rebuild', async (t) => {
  const f = fixture(t)
  const importedConversationIds = []
  let lateCallPromise
  let resolveTurn1

  const host = new AgyBridgeHost({
    geminiDir: f.cwd,
    startTransport: async ({ onCall, onUpdate }) => {
      const exit = Promise.withResolvers()
      let promptCount = 0
      return {
        exited: exit.promise,
        close: () => exit.resolve(0),
        mcpChannelMode: 'unified',
        connection: {
          initialize: async () => hello,
          newSession: async () => ({ sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions }),
          closeSession: async () => ({}),
          loadSession: async ({ sessionId }) => {
            importedConversationIds.push(sessionId)
            return { sessionId, configOptions }
          },
          setSessionConfigOption: async () => ({ configOptions }),
          cancel: async () => {
            resolveTurn1?.({ stopReason: 'cancelled' })
            resolveTurn1 = null
          },
          prompt: ({ sessionId }) => new Promise((resolve) => {
            promptCount++
            if (promptCount === 1) {
              resolveTurn1 = resolve
              queueMicrotask(async () => {
                onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_read', rawInput: { path: 'img.png' } } })
                const p1 = onCall('read', { path: 'img.png' }, sessionId)
                // Delay a late sibling tool call so it arrives AFTER the first batch is already parked!
                setTimeout(() => {
                  onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_glob', rawInput: { pattern: '*.md' } } })
                  lateCallPromise = onCall('glob', { pattern: '*.md' }, sessionId)
                }, 25)
                await p1
              })
            } else {
              queueMicrotask(() => {
                onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LATE_SIBLING_REBUILT_OK' } } })
                resolve({ stopReason: 'end_turn' })
              })
            }
          }),
        },
      }
    },
  })
  t.after(() => host.dispose({ deleteOwned: true }))

  const tools = [
    { name: 'read', description: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'glob', description: 'Glob', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } },
  ]
  const u1 = user('inspect image and glob markdown files')
  const s1 = await Array.fromAsync(host.stream({ ...primary, messages: [u1], tools }, { cwd: f.cwd }))
  assert.equal(s1.at(-1).reason.kind, 'tool-calls')
  const tc1 = s1.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block
  assert.equal(tc1.name, 'read')
  const a1 = { role: 'assistant', content: [tc1], source: { kind: 'model', ...primary, replayState: s1.at(-1).replayState } }

  // Wait for the late sibling to arrive while DSH is executing tc1
  await delay(50)
  assert.ok(lateCallPromise, 'late sibling call should be buffered in #lateBatch')

  // Returning a multimodal image result normally wants SQLite rebuild —
  // because #lateBatch is non-empty, host must deliver tc2 to DSH first!
  const tr1 = {
    role: 'tool',
    toolCallId: tc1.id,
    toolName: 'read',
    content: [{ type: 'image', data: 'iVBORw0KGgo=', mediaType: 'image/png' }],
  }
  const s2 = await Array.fromAsync(host.stream({ ...primary, messages: [u1, a1, tr1], tools }, { cwd: f.cwd }))
  assert.equal(s2.at(-1).reason.kind, 'tool-calls', 'late sibling must be delivered to DSH instead of dropped')
  const tc2 = s2.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block
  assert.equal(tc2.name, 'glob')
  assert.equal(importedConversationIds.length, 0, 'SQLite rebuild must be deferred until late sibling settles')

  const a2 = { role: 'assistant', content: [tc2], source: { kind: 'model', ...primary, replayState: s2.at(-1).replayState } }
  const tr2 = { role: 'tool', toolCallId: tc2.id, toolName: 'glob', content: [{ type: 'text', text: 'README.md' }] }
  const s3 = await Array.fromAsync(host.stream({ ...primary, messages: [u1, a1, tr1, a2, tr2], tools }, { cwd: f.cwd }))
  assert.equal(s3.at(-1).reason.kind, 'stop')
  assert.equal(s3.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'LATE_SIBLING_REBUILT_OK')
  assert.equal(importedConversationIds.length, 1, 'deferred SQLite rebuild executes once late sibling settles')
})

// ── Follow-up #4 / #1 / #3 / #9: model-scoped localMaxContextTokens, >108KB single-call SQLite compaction, Codex-style tool shrink, and fallbackEnabled=false recovery ──

test('dynamic SQLite localMaxContextTokens stays model-scoped, >108KB compaction uses 1 call within localMax, and over-budget compaction shrinks largest tool outputs into 1 call even with fallbackEnabled=false', async (t) => {
  const f = fixture(t)
  const updatedEvents = []
  const delegatedCalls = []
  const config = normalizeConfig({
    compactor: {
      fallbackEnabled: false,
      fallbackProvider: 'magpie',
      fallbackModel: 'gpt-fallback',
    },
  })
  const ctx = {
    get: (k) => k === 'agy2dsh'
      ? { config }
      : k === 'agentDefaultModel'
        ? { currentSelection: () => ({ provider: 'magpie', model: 'gpt-default' }) }
        : k === 'llm'
          ? { stream: (opts) => { delegatedCalls.push(opts); throw new Error('must never call disabled fallback') } }
          : undefined,
    emit: (ev, arg) => { if (ev === 'llm/models-updated') updatedEvents.push(arg) },
  }

  const adapter = createAgyLlmAdapter({}, {
    ctx,
    enableLiveProbe: false,
    hostOptions: {
      geminiDir: f.cwd,
      readBoundary: () => ({ generation: 0, maxContextTokens: 16_000, usage: { input: 500, output: 50, cacheRead: 0, total: 550 } }),
      startTransport: async ({ onUpdate }) => {
        const exit = Promise.withResolvers()
        return {
          exited: exit.promise,
          close: () => exit.resolve(0),
          mcpChannelMode: 'unified',
          connection: {
            initialize: async () => hello,
            newSession: async () => ({ sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions }),
            closeSession: async () => ({}),
            loadSession: async ({ sessionId }) => ({ sessionId, configOptions }),
            setSessionConfigOption: async () => ({ configOptions }),
            prompt: async ({ sessionId }) => {
              onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } })
              return { stopReason: 'end_turn' }
            },
          },
        }
      },
    },
  })
  t.after(() => adapter.disposeAll())

  // 1. Dynamic localMaxContextTokens tightens ONLY the observed model (never leaks cross-model)
  // Default original mode applies 90% headroom over prior (512k -> 460.8k) and observed (16k -> 14.4k).
  const before = await adapter.resolveModel(AGY_PROVIDER_ID, 'gemini-4-neon')
  assert.equal(before.context.contextWindow, 460_800)
  await Array.fromAsync(adapter.stream({ ...primary, sessionId: 'sess-local-max', messages: [user('hello')] }))
  const after = await adapter.resolveModel(AGY_PROVIDER_ID, 'gemini-4-neon')
  assert.equal(after.context.contextWindow, 14_400, 'resolveModel must clamp to observed AGY local maxContextTokens with original-mode headroom')
  const otherModel = await adapter.resolveModel(AGY_PROVIDER_ID, 'gemini-4-hydrogen')
  assert.equal(otherModel.context.contextWindow, 460_800, 'localMaxContextTokens from gemini-4-neon must NEVER leak to another model')
  assert.ok(updatedEvents.includes(AGY_PROVIDER_ID), 'observing tighter localMaxContextTokens must emit llm/models-updated')

  // 2. Ordinary >108 KB (180 KB) history that fits within localMaxContextTokens (128_000) sends ONE single unmodified request
  const normalCalls = []
  const normalAdapter = createAgyLlmAdapter({}, {
    ctx,
    enableLiveProbe: false,
    createHost: () => ({
      localMaxContextTokens: 128_000,
      async *stream(opts) {
        if (opts.purpose === 'compaction') normalCalls.push(opts.messages)
        yield { type: 'text-delta', index: 0, text: 'ONE_CALL_180KB_OK' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      async dispose() {},
    }),
  })
  t.after(() => normalAdapter.disposeAll())
  await Array.fromAsync(normalAdapter.stream({ ...primary, sessionId: 'sess-180kb', messages: [user('seed')] }))
  const bigWithinBudget = 'DATA_CHUNK_'.repeat(16_500) // ~181 KB (>108 KB old pre-split threshold, ~45k tokens < 128k * 0.85)
  const normalRes = await Array.fromAsync(normalAdapter.stream({
    ...primary,
    sessionId: 'sess-180kb',
    purpose: 'compaction',
    messages: [
      user('read large file'),
      { role: 'assistant', content: [{ type: 'tool-call', id: 't-180k', name: 'read', arguments: '{}' }] },
      { role: 'tool', toolCallId: 't-180k', toolName: 'read', content: [{ type: 'text', text: bigWithinBudget }] },
      user('Summarize'),
    ],
  }))
  assert.equal(normalRes.at(-1).reason.kind, 'stop')
  assert.equal(normalCalls.length, 1, '>108KB history within localMaxContextTokens must make exactly ONE compaction call')
  assert.equal(normalCalls[0].find(m => m.role === 'tool').content[0].text, bigWithinBudget, 'tool output within localMax must not be unnecessarily shrunk')

  // 3. History exceeding localMaxContextTokens (16_000) with fallbackEnabled=false + configured external fallback:
  // shrinks largest tool outputs first (preserving smaller ones & legal pairs) and sends ONE single AGY call
  const shrunkPlan = shrinkCompactionToolOutputs({
    ...primary,
    purpose: 'compaction',
    messages: [
      user('run checks'),
      { role: 'assistant', content: [{ type: 'tool-call', id: 'big-1', name: 'bash', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'big-1', toolName: 'bash', content: [{ type: 'text', text: 'BIG_1_HEAD ' + 'X'.repeat(50_000) }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'med-2', name: 'read', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'med-2', toolName: 'read', content: [{ type: 'text', text: 'MED_2_BODY ' + 'Y'.repeat(8_000) }] },
      user('Summarize'),
    ],
  }, { targetTokens: 13_600 })
  assert.equal(shrunkPlan.shrunkCount, 1, 'should shrink only the largest tool output needed to fit within targetTokens')
  assert.match(shrunkPlan.messages.find(m => m.toolCallId === 'big-1').content[0].text, /tool=bash, status=ok/)
  assert.match(shrunkPlan.messages.find(m => m.toolCallId === 'med-2').content[0].text, /^MED_2_BODY /, 'smaller tool output stays intact once budget fits')

  const shrinkCalls = []
  const shrinkAdapter = createAgyLlmAdapter({}, {
    ctx,
    enableLiveProbe: false,
    createHost: () => ({
      localMaxContextTokens: 16_000,
      async *stream(opts) {
        if (opts.purpose === 'compaction') {
          shrinkCalls.push(opts.messages)
          const totalBytes = Buffer.byteLength(JSON.stringify(opts.messages), 'utf8')
          if (totalBytes > 55_000) {
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AGY_PREFIX_TRIM', message: 'exceeded 16k window' } } }
            return
          }
        }
        yield { type: 'text-delta', index: 0, text: 'ONE_CALL_SHRUNK_OK' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      async dispose() {},
    }),
  })
  t.after(() => shrinkAdapter.disposeAll())

  shrinkAdapter.observeLocalMax(primary.model, 16_000)
  await Array.fromAsync(shrinkAdapter.stream({ ...primary, sessionId: 'pure-agy-shrink', messages: [user('seed')] }))
  const chunks = await Array.fromAsync(shrinkAdapter.stream({
    ...primary,
    sessionId: 'pure-agy-shrink',
    purpose: 'compaction',
    messages: [
      user('inspect repo'),
      { role: 'assistant', content: [{ type: 'tool-call', id: 'tc-huge', name: 'bash', arguments: '{"cmd":"cat log"}' }] },
      { role: 'tool', toolCallId: 'tc-huge', toolName: 'bash', content: [{ type: 'text', text: 'HUGE_START ' + 'A'.repeat(70_000) }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'tc-small', name: 'read', arguments: '{"p":"a.js"}' }] },
      { role: 'tool', toolCallId: 'tc-small', toolName: 'read', content: [{ type: 'text', text: 'small-file-contents' }] },
      user('Summarize all'),
    ],
  }))
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(shrinkCalls.length, 1, 'pre-shrunk over-budget compaction must succeed in ONE single AGY call')
  assert.equal(delegatedCalls.length, 0, 'fallbackEnabled=false must never forward history to external fallback route')
  const sentMsgs = shrinkCalls[0]
  assert.equal(sentMsgs.filter(m => m.role === 'tool').length, 2, 'must preserve both tool-call / tool-result pairs')
  assert.match(sentMsgs.find(m => m.toolCallId === 'tc-huge').content[0].text, /tool=bash, status=ok, original=\d+ bytes/)
  assert.equal(sentMsgs.find(m => m.toolCallId === 'tc-small').content[0].text, 'small-file-contents')

  // 4. Even after shrinking all tool outputs, if remaining history still exceeds window, fail explicitly (no K+1 fallback)
  shrinkCalls.length = 0
  const stillTooBig = await Array.fromAsync(shrinkAdapter.stream({
    ...primary,
    sessionId: 'pure-agy-shrink',
    purpose: 'compaction',
    messages: [
      user('P'.repeat(65_000)),
      { role: 'assistant', content: [{ type: 'tool-call', id: 'tc-big2', name: 'read', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'tc-big2', toolName: 'read', content: [{ type: 'text', text: 'T'.repeat(20_000) }] },
      user('Summarize all'),
    ],
  }))
  assert.equal(stillTooBig.at(-1).reason.kind, 'error')
  assert.equal(stillTooBig.at(-1).reason.failure.code, 'AGY_PREFIX_TRIM')
  assert.equal(shrinkCalls.length, 1, 'must fail explicitly after ONE attempt when all tool outputs were shrunk and window still overflows')
})

// ── Follow-up #5: post-rebuild usage non-zero flicker guard & real DSH pi-edit scope execution ──

test('AgyBridgeHost preserves non-zero estimated inputTokens immediately after SQLite rebuild when boundary usage is not yet readable', async (t) => {
  const f = fixture(t)
  let promptCount = 0
  const host = new AgyBridgeHost({
    geminiDir: f.cwd,
    readBoundary: () => ({ generation: null, maxContextTokens: 128_000 }),
    startTransport: async ({ onCall, onUpdate }) => {
      const exit = Promise.withResolvers()
      let resolveT1
      return {
        exited: exit.promise,
        close: () => exit.resolve(0),
        mcpChannelMode: 'unified',
        connection: {
          initialize: async () => hello,
          newSession: async () => ({ sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions }),
          closeSession: async () => ({}),
          loadSession: async ({ sessionId }) => ({ sessionId, configOptions }),
          setSessionConfigOption: async () => ({ configOptions }),
          cancel: async () => { resolveT1?.({ stopReason: 'cancelled' }); resolveT1 = null },
          prompt: ({ sessionId }) => new Promise((resolve) => {
            promptCount++
            if (promptCount === 1) {
              resolveT1 = resolve
              queueMicrotask(() => {
                onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_read', rawInput: {} } })
                void onCall('read', {}, sessionId)
              })
            } else {
              queueMicrotask(() => {
                onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REBUILT' } } })
                resolve({ stopReason: 'end_turn' })
              })
            }
          }),
        },
      }
    },
  })
  t.after(() => host.dispose({ deleteOwned: true }))

  const tools = [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }]
  const u1 = user('read image ' + 'context '.repeat(400))
  const s1 = await Array.fromAsync(host.stream({ ...primary, messages: [u1], tools }, { cwd: f.cwd }))
  const tc1 = s1.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block
  const a1 = { role: 'assistant', content: [tc1], source: { kind: 'model', ...primary, replayState: s1.at(-1).replayState } }
  const tr1 = { role: 'tool', toolCallId: tc1.id, toolName: 'read', content: [{ type: 'image', data: 'iVBORw0KGgo=', mediaType: 'image/png' }] }

  const s2 = await Array.fromAsync(host.stream({ ...primary, messages: [u1, a1, tr1], tools }, { cwd: f.cwd }))
  assert.equal(s2.at(-1).reason.kind, 'stop')
  const usageChunks = s2.filter(c => c.type === 'usage')
  assert.ok(usageChunks.length >= 1, 'should emit usage after rebuild')
  assert.ok(usageChunks.at(-1).usage.inputTokens > 0, 'post-rebuild inputTokens must not flicker to 0')
})

test('pi-edit tool executes cleanly on real DSH 0.3.0-rc.2 agent scope and bundle logs warning on overlay failure', async (t) => {
  const cli = process.env.AGY2DSH_DSH_DIR
    ? resolve(process.env.AGY2DSH_DSH_DIR, 'node_modules/@deepseek-ai/dsh')
    : [join(homedir(), `.local/lib/dsh-runtimes/${DSH_PINNED_VERSION}/app`), join(homedir(), `.cache/agy2dsh-dsh-${DSH_PINNED_VERSION}`)]
        .map(dir => join(dir, 'node_modules/@deepseek-ai/dsh')).find(dir => existsSync(join(dir, 'package.json')))
  if (!cli) return t.skip('Pinned DSH runtime unavailable')

  const workdir = await mkdtemp(join(tmpdir(), 'agy-pi-edit-'))
  t.after(() => rmSync(workdir, { recursive: true, force: true }))
  const targetFile = join(workdir, 'hello.txt')
  writeFileSync(targetFile, 'alpha\nbeta\ngamma\n', 'utf8')

  const hostReq = createRequire(join(cli, 'package.json'))
  const load = (name) => import(pathToFileURL(hostReq.resolve(`@deepseek-ai/${name}`)).href)
  const { Context } = await load('cordis')
  const { createScope } = await load('dsh-scope')
  const { SessionStore } = await load('dsh-session-store')
  const { PersistedSessionDataService } = await load('dsh-session-data-persisted')
  const { ToolsService } = await load('dsh-tools')
  const { SystemPrompt } = await load('dsh-system-prompt')
  const { SessionProjectionRegistry } = await load('dsh-session-projection')
  const { WorkingDirectoryService } = await load('dsh-working-directory')
  const { LocalFileSystem } = await load('dsh-fs-local')
  const nativeRegistry = await load('dsh-tool-registry-native')
  const toolFs = await load('dsh-tool-fs')

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(LocalFileSystem)
  await ctx.plugin(WorkingDirectoryService, { initial: workdir })
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false })
  await ctx.plugin(ToolsService)
  await ctx.plugin(nativeRegistry)
  await ctx.plugin(toolFs)

  const agentKeyA = {}
  const agentKeyB = {}
  const scopeA = createScope(ctx, agentKeyA)
  const scopeB = createScope(ctx, agentKeyB)
  t.after(() => { scopeA.dispose(); scopeB.dispose() })

  const stockEditBefore = scopeA.ctx.get('tools').getAll(agentKeyA).find(tool => tool.name === 'edit')
  assert.ok(stockEditBefore?.parameters?.properties?.file_path, 'stock edit tool should exist before overlay')

  const disposeOverlay = scopeA.ctx.get('tools').register(buildEditToolDefinition(scopeA.ctx))
  const piEdit = scopeA.ctx.get('tools').getAll(agentKeyA).find(tool => tool.name === 'edit')
  assert.ok(piEdit?.parameters?.properties?.edits, 'pi-edit overlay must shadow stock edit on private scope')
  assert.ok(scopeB.ctx.get('tools').getAll(agentKeyB).find(tool => tool.name === 'edit')?.parameters?.properties?.file_path, 'sibling scope stock edit remains untouched')

  const res = await piEdit.execute(
    { path: 'hello.txt', edits: [{ oldText: 'beta', newText: 'BETA_EDITED' }] },
    { agent: { session: { header: { cwd: workdir } } } },
  )
  assert.notEqual(res.isError, true)
  assert.equal(readFileSync(targetFile, 'utf8'), 'alpha\nBETA_EDITED\ngamma\n')

  disposeOverlay()
  assert.ok(scopeA.ctx.get('tools').getAll(agentKeyA).find(tool => tool.name === 'edit')?.parameters?.properties?.file_path, 'disposing overlay restores stock edit')

  // Also verify DSH stock `read` tool can read a private tmpdir spill file
  const spillDir = await mkdtemp(join(tmpdir(), 'dsh-spill-agy2dsh-'))
  t.after(() => rmSync(spillDir, { recursive: true, force: true }))
  const spillFile = join(spillDir, 'sample-bash.txt')
  writeFileSync(spillFile, 'line-1\nline-2\nline-3\n', 'utf8')
  const readTool = scopeA.ctx.get('tools').getAll(agentKeyA).find(tool => tool.name === 'read')
  const readRes = await readTool.execute(
    { file_path: spillFile, offset: 2, limit: 1 },
    {},
  )
  assert.notEqual(readRes?.isError, true)
  assert.ok(Array.isArray(readRes?.lines) && readRes.lines.some((l) => l.number === 2 && l.text === 'line-2'))

  // Verify bundleEntry logs warning instead of swallowing when overlay registration fails
  const overlayWarnings = []
  const listeners = new Map()
  const effects = []
  const mockCtx = {
    logger: { warn: (msg) => overlayWarnings.push(String(msg)) },
    get: () => undefined,
    provide: () => {},
    effect: (fn) => { effects.push(fn()) },
    plugin: () => {},
    on: (ev, fn) => { listeners.set(ev, fn); return () => {} },
  }
  bundleEntry.apply(mockCtx, {
    stateFile: join(workdir, 'warn-state.json'),
    enhancements: { useStockDshMode: false, fileEditBackend: 'pi' },
  })
  t.after(async () => { for (const stop of effects) await stop?.() })
  const onCreated = listeners.get('agent/created')
  assert.equal(typeof onCreated, 'function')
  onCreated({
    agent: {
      id: 'warn-agent',
      session: { id: 'warn-sess', header: { agentPreset: 'standard' } },
      model: { current: () => ({ provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' }) },
      ctx: {
        get: (k) => k === 'tools' ? { register: () => { throw new Error('boom-register') } } : undefined,
      },
    },
  })
  assert.ok(overlayWarnings.some((m) => m.includes('boom-register')), 'overlay failure must emit warn log')
})

// ── Follow-up #6: stripHarnessDevContext residual warning + 165s partial delivery + slow-only detach ──

test('stripHarnessDevContext warns when residual harness-dev-context markers survive stripping', () => {
  const warnings = []
  const onWarn = (msg) => warnings.push(msg)
  // Variant runtime context line inside <system-reminder> that does not match the exact known format
  const variantReminder = '<system-reminder>\nCurrent DeepSeek Harness Web Dashboard: "http://127.0.0.1:3080".\n</system-reminder>'
  stripHarnessDevContextFromText(variantReminder, { role: 'user', onWarn })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /harness-dev-context runtime line remained/)

  warnings.length = 0
  stripHarnessDevContext('Updated wording mentioning DeepSeek Harness Web GUI and window.__DSH_BOOT__.', { onWarn })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /harness-dev-context fingerprint remained/)
})

test('AgyBridgeHost delivers already-finished fast tools (including >10 KiB spill) at holdLimitMs and detaches only slow siblings', async (t) => {
  const f = fixture(t)
  const fastReplies = []
  const slowReplies = []
  const resumePrompts = []
  let resolveTurn1

  const host = new AgyBridgeHost({
    geminiDir: f.cwd,
    holdLimitMs: 80,
    startTransport: async ({ onCall, onUpdate }) => {
      const exit = Promise.withResolvers()
      let promptCount = 0
      return {
        exited: exit.promise,
        close: () => exit.resolve(0),
        mcpChannelMode: 'unified',
        connection: {
          initialize: async () => hello,
          newSession: async () => ({ sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions }),
          closeSession: async () => ({}),
          loadSession: async ({ sessionId }) => ({ sessionId, configOptions }),
          setSessionConfigOption: async () => ({ configOptions }),
          cancel: async () => {
            resolveTurn1?.({ stopReason: 'cancelled' })
            resolveTurn1 = null
          },
          prompt: ({ sessionId, prompt }) => new Promise((resolve) => {
            promptCount++
            if (promptCount === 1) {
              resolveTurn1 = resolve
              queueMicrotask(() => {
                onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_read', rawInput: { path: 'fast.log' } } })
                onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_bash', rawInput: { command: 'sleep 200' } } })
                onCall('read', { path: 'fast.log' }, sessionId).then((res) => fastReplies.push(res))
                onCall('bash', { command: 'sleep 200' }, sessionId).then((res) => slowReplies.push(res))
              })
            } else {
              resumePrompts.push(prompt.map(b => b.text || '').join('\n'))
              queueMicrotask(() => {
                onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PARTIAL_DETACH_OK' } } })
                resolve({ stopReason: 'end_turn' })
              })
            }
          }),
        },
      }
    },
  })
  t.after(() => host.dispose({ deleteOwned: true }))

  const tools = [
    { name: 'read', description: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'bash', description: 'Bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
  ]
  const u1 = user('run fast read and slow bash in parallel')
  const s1 = await Array.fromAsync(host.stream({ ...primary, messages: [u1], tools }, { cwd: f.cwd }))
  assert.equal(s1.at(-1).reason.kind, 'tool-calls')
  const [tcFast, tcSlow] = s1.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)
  const a1 = { role: 'assistant', content: [tcFast, tcSlow], source: { kind: 'model', ...primary, replayState: s1.at(-1).replayState } }

  // Fast tool finishes with >10 KiB output BEFORE holdLimitMs (80ms) fires
  const bigFastOutput = 'FAST_BIG_LINE\n'.repeat(900)
  assert.ok(Buffer.byteLength(bigFastOutput, 'utf8') > MCP_INLINE_TEXT_BYTES)
  const trFast = { role: 'tool', source: { kind: 'tool', callId: tcFast.id }, content: [{ type: 'text', text: bigFastOutput }], isError: false }
  assert.equal(host.observeToolResult(trFast), true)

  // Wait past holdLimitMs so fast tool is delivered early (spilled) and slow tool detaches
  await delay(140)
  assert.equal(fastReplies.length, 1, 'finished fast tool must be delivered to AGY at holdLimitMs')
  assert.ok(Buffer.byteLength(fastReplies[0].content[0].text, 'utf8') <= MCP_INLINE_TEXT_BYTES)
  assert.match(fastReplies[0].content[0].text, /Full output saved to:/)
  assert.equal(slowReplies.length, 1, 'unfinished slow tool receives detached cancellation error on old MCP transport')
  assert.equal(slowReplies[0].isError, true)

  // Slow tool finally finishes; DSH resumes with BOTH tool results in messages
  const trSlow = { role: 'tool', source: { kind: 'tool', callId: tcSlow.id }, content: [{ type: 'text', text: 'SLOW_BASH_DONE' }], isError: false }
  const s2 = await Array.fromAsync(host.stream({ ...primary, messages: [u1, a1, trFast, trSlow], tools }, { cwd: f.cwd }))
  assert.equal(s2.at(-1).reason.kind, 'stop')
  assert.equal(s2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'PARTIAL_DETACH_OK')
  assert.equal(resumePrompts.length, 1)
  assert.match(resumePrompts[0], /SLOW_BASH_DONE/, 'detached slow tool result must be delivered on resume')
  assert.doesNotMatch(resumePrompts[0], /FAST_BIG_LINE/, 'already-delivered fast tool must NOT be duplicated in lateToolResultPrompt')
})
