import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { fixture } from './fixtures/sqlite-seed.mjs'
import { AgyBridgeHost, BRIDGE_AGENT_NAME } from '../src/acp/agy-bridge-host.mjs'
import { promptText } from '../src/acp/prompt-projection.mjs'

const primary = Object.freeze({ provider: 'antigravity-acp', model: 'gemini-4-neon' })
const configOptions = [{ id: 'model', type: 'select', currentValue: primary.model, options: [{ value: primary.model, name: 'Gemini' }] }]
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const collect = async (stream) => {
  const out = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

function assistantMessage(chunks, finish) {
  const blocks = chunks.filter((c) => c.type === 'block-end' && c.block).map((c) => c.block)
  return {
    role: 'assistant',
    content: blocks,
    source: { kind: 'model', provider: primary.provider, model: primary.model, replayState: finish.replayState },
  }
}

function makeHost(t, { logs = [], warnings = [], promptImpl, cancelImpl, options = {} } = {}) {
  const f = fixture(t)
  const prompts = []
  const loads = []
  const created = []
  let promptCalls = 0
  const host = new AgyBridgeHost({
    geminiDir: f.cwd,
    readCheckpoint: () => ({ steps: 1, generations: 1, executions: 1 }),
    readBoundary: () => undefined,
    onCacheLog: (entry) => logs.push(entry),
    onWarn: (message) => warnings.push(message),
    ...options,
    startTransport: async ({ onUpdate, onCall }) => {
      const exit = Promise.withResolvers()
      const connection = {
        initialize: async () => ({
          protocolVersion: 1,
          agentInfo: { name: 'Antigravity ACP Server', version: '1.6.0' },
          agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
        }),
        newSession: async ({ cwd }) => {
          const sessionId = f.seed(BRIDGE_AGENT_NAME)
          created.push({ sessionId, cwd })
          return { sessionId, configOptions }
        },
        closeSession: async () => ({}),
        loadSession: async ({ sessionId }) => {
          loads.push(sessionId)
          return { sessionId, configOptions }
        },
        setSessionConfigOption: async () => ({ configOptions }),
        cancel: async (params) => cancelImpl?.(params),
        prompt: async (params) => {
          promptCalls++
          prompts.push({ sessionId: params.sessionId, prompt: params.prompt, text: promptText(params.prompt) })
          if (promptImpl) return promptImpl({ ...params, call: promptCalls }, { onUpdate, onCall, f, created, loads })
          onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply-${promptCalls}` } } })
          return { stopReason: 'end_turn' }
        },
      }
      return {
        exited: exit.promise,
        close: () => exit.resolve(0),
        mcpChannelMode: 'unified',
        connection,
      }
    },
  })
  t.after(() => host.dispose({ deleteOwned: true }))
  return { f, host, prompts, loads, created, logs, warnings }
}

test('a missing final SQLite usage never turns a cumulative tool response into step usage without usage_update', async t => {
  let boundary
  const { host, f } = makeHost(t, {
    options: { readBoundary: () => boundary },
    async promptImpl({ sessionId }, { onUpdate, onCall }) {
      boundary = { generation: 0, usage: { input: 1080, output: 31, cacheRead: 0, total: 1111 } }
      onUpdate({ sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_demo' } })
      await onCall('demo', {}, sessionId)
      boundary = { generation: 1 }
      onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } })
      return { stopReason: 'end_turn', usage: { inputTokens: 2380, outputTokens: 62, totalTokens: 2442 } }
    },
  })
  const tools = [{ name: 'demo', description: 'Demo', parameters: { type: 'object', properties: {} } }]
  const messages = [user('call demo')]
  const run = () => collect(host.stream({ ...primary, messages, tools }, { cwd: f.cwd }))
  const first = await run()
  assert.equal(first.at(-1).reason.kind, 'tool-calls')
  assert.equal(first.find(c => c.type === 'usage').usage.totalTokens, 1111)
  const call = assistantMessage(first, first.at(-1))
  messages.push(call, { role: 'tool', toolCallId: call.content[0].id, toolName: 'demo', content: [{ type: 'text', text: 'ok' }] })
  const last = await run()
  assert.equal(last.at(-1).reason.kind, 'stop')
  assert.equal(last.find(c => c.type === 'usage'), undefined)
})

test('internal AGY generations suppress cumulative fallback only for the affected prompt', async t => {
  let boundary = { generation: null }
  const { host, f, created } = makeHost(t, {
    options: { readBoundary: () => boundary },
    async promptImpl({ sessionId, call }, { onUpdate }) {
      // An internal tool validation error can provoke a second generation before DSH sees a call.
      boundary = call === 3 ? undefined : { generation: call }
      onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } })
      const inputTokens = call === 1 ? 2380 : 1300
      return { stopReason: 'end_turn', usage: { inputTokens, outputTokens: 2, totalTokens: inputTokens + 2 } }
    },
  })
  const messages = []
  for (const expected of [undefined, 1302, 1302, 1302]) {
    messages.push(user('next?'))
    const chunks = await collect(host.stream({ ...primary, messages }, { cwd: f.cwd }))
    assert.equal(chunks.at(-1).reason.kind, 'stop')
    assert.equal(chunks.find(c => c.type === 'usage')?.usage.totalTokens, expected)
    messages.push(assistantMessage(chunks, chunks.at(-1)))
    // A late WAL flush is visible before the next prompt, not a new call in it.
    if (!boundary) boundary = { generation: 3 }
  }
  assert.equal(created.length, 1)
})

test('multiple small input messages on a matching hot session merge into one session/prompt without SQLite rebuild', async (t) => {
  const logs = []
  const warnings = []
  const { host, prompts, loads, created, f } = makeHost(t, { logs, warnings })
  const first = await collect(host.stream({ ...primary, messages: [user('first question')] }, { cwd: f.cwd }))
  assert.equal(first.at(-1).reason.kind, 'stop')
  const reply = assistantMessage(first, first.at(-1))
  const developerContext = { role: 'developer', content: [{ type: 'text', text: 'time-context: 2026-12-18 06:00 UTC' }] }
  const nextUser = user('second question')
  const second = await collect(host.stream({
    ...primary,
    messages: [user('first question'), reply, developerContext, nextUser],
  }, { cwd: f.cwd }))
  assert.equal(second.at(-1).reason.kind, 'stop', JSON.stringify(second.at(-1)))
  assert.equal(prompts.length, 2)
  assert.equal(prompts[1].sessionId, prompts[0].sessionId, 'all small input messages stay on the same hot conversation')
  assert.match(prompts[1].text, /time-context: 2026-12-18/)
  assert.match(prompts[1].text, /second question/)
  assert.equal(loads.length, 0, 'no session/load reload was needed')
  assert.equal(created.length, 1, 'no new SQLite conversation was created')
  assert.equal(logs.some((entry) => entry.event === 'rebuild' && entry.reason === 'input_overflow'), false)
})

test('system prompt change logs structured attribution with first diff offset and cache cliff drop', async (t) => {
  const logs = []
  const warnings = []
  const { host, prompts, f } = makeHost(t, {
    logs, warnings,
    promptImpl: async (params, { onUpdate }) => {
      onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } })
      const cacheReadTokens = params.call === 1 ? 20_000 : 1_000
      return {
        stopReason: 'end_turn',
        usage: { inputTokens: 1_500, outputTokens: 100, cacheReadTokens, totalTokens: 1_600 + cacheReadTokens },
      }
    },
  })
  const u1 = user('first')
  const first = await collect(host.stream({ ...primary, system: 'AAAA-system-prompt', messages: [u1] }, { cwd: f.cwd }))
  assert.equal(first.at(-1).reason.kind, 'stop')
  const reply = assistantMessage(first, first.at(-1))
  const second = await collect(host.stream({
    ...primary,
    system: 'ABAA-system-prompt',
    messages: [u1, reply, user('second')],
  }, { cwd: f.cwd }))
  assert.equal(second.at(-1).reason.kind, 'stop', JSON.stringify(second.at(-1)))
  assert.equal(prompts.length, 2)
  assert.equal(prompts[1].sessionId, prompts[0].sessionId)

  const reopen = logs.find((entry) => entry.event === 'reopen' && entry.reason === 'system_changed')
  assert.ok(reopen, JSON.stringify(logs))
  assert.equal(reopen.firstDiffOffset, 1)
  assert.equal(reopen.agyVersion, '1.6.0')

  const drop = logs.find((entry) => entry.event === 'cache_drop')
  assert.ok(drop, JSON.stringify(logs))
  assert.equal(drop.reason, 'system_changed')
  assert.equal(drop.firstDiffOffset, 1)
  assert.equal(drop.previousCacheReadTokens, 20_000)
  assert.equal(drop.cacheReadTokens, 1_000)
  assert.equal(drop.dropTokens, 19_000)
  assert.equal(drop.agyVersion, '1.6.0')
  assert.ok(warnings.some((message) => message.startsWith('agy2dsh cache: ') && /"reason":"system_changed"/.test(message)))
})

test('detached slow tool result above 10 KiB spills to preview and stays on the hot session without SQLite rebuild', async (t) => {
  const logs = []
  const warnings = []
  const bigOutput = Array.from({ length: 600 }, (_, i) => `BIG_LINE_${i}_${'PAYLOAD_'.repeat(6)}`).join('\n') + '\nTAIL_MARKER_MUST_NOT_INLINE'
  assert.ok(Buffer.byteLength(bigOutput, 'utf8') > 10 * 1024)
  let resolveTurn1
  let slowReply
  const { f, host, prompts, loads, created } = makeHost(t, {
    logs, warnings,
    options: { holdLimitMs: 60, cancelTimeoutMs: 500 },
    cancelImpl: async () => {
      resolveTurn1?.({ stopReason: 'cancelled' })
      resolveTurn1 = null
    },
    promptImpl: async (params, { onUpdate, onCall }) => {
      if (params.call === 1) {
        return new Promise((resolve) => {
          resolveTurn1 = resolve
          queueMicrotask(() => {
            onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', title: 'Run mcp_dsh-tools_bash', rawInput: { command: 'sleep 200' } } })
            slowReply = onCall('bash', { command: 'sleep 200' }, params.sessionId)
          })
        })
      }
      onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DETACHED_SPILL_OK' } } })
      return { stopReason: 'end_turn' }
    },
  })
  const tools = [{ name: 'bash', description: 'Run shell', parameters: { type: 'object', properties: { command: { type: 'string' } } } }]
  const u1 = user('run slow command')
  const first = await collect(host.stream({ ...primary, messages: [u1], tools }, { cwd: f.cwd }))
  assert.equal(first.at(-1).reason.kind, 'tool-calls')
  const callBlock = first.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')?.block
  assert.ok(callBlock)
  await delay(140)
  assert.equal(typeof slowReply?.then, 'function')
  const slowDetachedError = await slowReply
  assert.equal(slowDetachedError.isError, true, 'slow tool transport must be detached at the hold limit')

  const reply = assistantMessage(first, first.at(-1))
  const trSlow = { role: 'tool', toolCallId: callBlock.id, toolName: 'bash', content: [{ type: 'text', text: bigOutput }], isError: false }
  const second = await collect(host.stream({ ...primary, messages: [u1, reply, trSlow], tools }, { cwd: f.cwd }))
  assert.equal(second.at(-1).reason.kind, 'stop', JSON.stringify(second.at(-1)))
  assert.equal(second.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'DETACHED_SPILL_OK')
  assert.equal(prompts.length, 2)
  assert.equal(prompts[1].sessionId, prompts[0].sessionId, 'detached large tool result must stay on the hot conversation')
  assert.equal(loads.length, 0, 'detached spill must not trigger session/load SQLite rebuild')
  assert.equal(created.length, 1)
  assert.match(prompts[1].text, /Full output saved to: /)
  assert.match(prompts[1].text, /BIG_LINE_0_/)
  assert.doesNotMatch(prompts[1].text, /TAIL_MARKER_MUST_NOT_INLINE/)
  assert.ok(Buffer.byteLength(prompts[1].text, 'utf8') < 200_000)
  const spillPath = prompts[1].text.match(/Full output saved to: (\S+?)\.(?:\s|$)/)?.[1]
  assert.ok(spillPath, prompts[1].text)
  assert.equal(readFileSync(spillPath, 'utf8'), bigOutput)
  assert.ok(host.spillDir && existsSync(host.spillDir))
  assert.equal(logs.some((entry) => entry.event === 'rebuild' && entry.reason === 'detached_overflow'), false)
})

test('resume rebuilt due local budget records a structured input_overflow reason', async (t) => {
  const logs = []
  let boundary = { classification: 'full', maxContextTokens: 20_000, usage: { input: 1_000, output: 100, cacheRead: 0, total: 1_100 } }
  const warnings = []
  const { f, host, prompts, loads } = makeHost(t, {
    logs, warnings,
    options: {
      resolveLocalMaxContextTokens: () => 20_000,
      readBoundary: () => boundary,
      startTransport: undefined,
    },
    promptImpl: async (params, { onUpdate }) => {
      onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } })
      return { stopReason: 'end_turn' }
    },
  })
  const u1 = user('first')
  const first = await collect(host.stream({ ...primary, messages: [u1] }, { cwd: f.cwd }))
  assert.equal(first.at(-1).reason.kind, 'stop')
  const reply = assistantMessage(first, first.at(-1))
  boundary = { classification: 'unexpected', maxContextTokens: 20_000, usage: { input: 1_000, output: 100, cacheRead: 0, total: 1_100 }, generation: 1 }
  const second = await collect(host.stream({ ...primary, messages: [u1, reply, user('second')] }, { cwd: f.cwd }))
  assert.equal(second.at(-1).reason.kind, 'stop', JSON.stringify(second.at(-1)))
  assert.ok(prompts.length >= 2)
  assert.ok(logs.some((entry) => entry.event === 'rebuild' && entry.reason === 'input_overflow'), JSON.stringify(logs))
  assert.equal(loads.length, 1, 'input overflow must rebuild through a freshly imported SQLite conversation')
})
