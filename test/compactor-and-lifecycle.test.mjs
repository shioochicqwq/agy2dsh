import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgyStateStore } from '../src/acp/state-store.mjs'
import { AgyAcpAgent } from '../src/dsh-plugin/acp-agent.mjs'
import { normalizeConfig } from '../src/config.mjs'

const summary = { role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'checkpoint' },
  content: [{ type: 'text', text: 'DSH summary' }] }
const retained = { role: 'assistant', content: [{ type: 'text', text: 'Retained tail' }] }

for (const outcome of ['commit', 'save-failed', 'unsupported']) {
  test(`DSH pressure delegation and native checkpoint rebind: ${outcome}`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-compact-'))
    const store = new AgyStateStore(join(dir, 'state'))
    const save = store.save.bind(store)
    store.save = () => {
      if (outcome === 'save-failed' && store.get('dsh')?.nativeId === 'candidate') throw new Error('disk failure')
      return save()
    }
    const events = []
    let messages = []
    const session = {
      id: 'dsh', header: { cwd: dir },
      append(type, data) {
        if (type === 'user/message') messages.push(data)
        const event = { seq: events.length + 1, type, data }
        events.push(event)
        return event
      },
      snapshotEvents: () => events,
      deriveMessages: () => messages,
      requestHeader: () => events.findLast((e) => e.type === 'request/header')?.data.header,
    }
    const requests = []
    let creates = 0
    let engineCalls = 0
    const engine = {
      async compactIfNeeded(agent, trigger, signal) {
        assert.equal(agent.session, session)
        assert.equal(trigger, 'pressure')
        assert.equal(signal.aborted, false)
        assert.ok(['step/end', 'turn/start'].includes(events.at(-1).type))
        assert.equal(session.requestHeader().config.model, 'gemini-4-neon')
        if (engineCalls++ === 0) {
          messages = [summary, retained]
          session.append('compaction/end', { compactionId: 'checkpoint' })
        }
      },
    }
    const agent = new AgyAcpAgent({
      ctx: { get: (key) => key === 'compaction' ? engine : undefined },
      session, stateStore: store, presetId: 'agy-native',
      config: normalizeConfig({ acp: { executable: '/nonexistent' } }),
      connect: () => ({
        async request(method, params) {
          requests.push({ method, params })
          if (method === 'initialize') return {
            protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.26' },
            agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: outcome !== 'unsupported' } } } },
          }
          if (method === 'session/new') return {
            sessionId: creates++ === 0 ? 'original' : 'candidate',
            configOptions: [{ type: 'select', category: 'model', id: 'model', currentValue: 'gemini-4-carbon',
              options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }] }],
          }
          return method === 'session/prompt' ? { stopReason: 'end_turn' } : {}
        },
        async shutdown() {},
        notify() {},
      }),
    })
    t.after(async () => {
      await agent.dispose()
      rmSync(dir, { force: true, recursive: true })
    })
    agent.send('First')
    await agent.whenIdle()
    assert.equal(agent.nativeId, 'original')
    agent.send('Actual next request')
    await agent.whenIdle()

    assert.equal(engineCalls, outcome === 'unsupported' ? 0 : outcome === 'save-failed' ? 1 : 3)
    const starts = requests.filter(({ method }) => method === 'session/new')
    const prompts = requests.filter(({ method }) => method === 'session/prompt')
    const closes = requests.filter(({ method }) => method === 'session/close').map(({ params }) => params.sessionId)
    assert.equal(prompts.length, outcome === 'save-failed' ? 1 : 2, 'never send to stale history')
    if (outcome !== 'save-failed') assert.equal(prompts[1].params.prompt[0].text, 'Actual next request')
    else {
      const reason = events.findLast(e => e.type === 'turn/end').data.reason
      assert.equal(reason.kind, 'error')
      assert.match(reason.error.message, /Please retry/)
    }
    const expected = outcome === 'commit' ? 'candidate' : 'original'
    assert.equal(store.get(session.id).nativeId, expected)
    if (outcome !== 'save-failed') assert.equal(prompts[1].params.sessionId, expected)
    assert.equal(agent.generation, outcome === 'commit' ? 2 : 1)
    assert.deepEqual(closes, outcome === 'unsupported' ? [] : [outcome === 'commit' ? 'original' : 'candidate'])
    if (outcome === 'unsupported') assert.equal(starts.length, 1)
    else {
      const injected = starts[1].params._meta.antigravity.systemPrompt.append
      assert.match(injected, /DSH summary/)
      assert.match(injected, /Retained tail/)
      assert.doesNotMatch(injected, /Actual next request/)
      assert.ok(requests.some(({ method, params }) => method === 'session/set_config_option' &&
        params.sessionId === 'candidate' && params.value === 'gemini-4-neon'))
    }
  })
}

test('full ACP tool text and arguments enter the mirror without UI clipping', async () => {
  const { createToolTracker } = await import('../src/acp/agy-protocol-adapter.mjs')
  const tracker = createToolTracker()
  const content = 'a'.repeat(20000) + 'END'
  const { emitCall } = tracker.accept({ toolCallId: 'long', name: 'write_file', status: 'in_progress', rawInput: { path: 'a.txt', content } })
  assert.equal(JSON.parse(emitCall.arguments).content, content)
  const { emitResult } = tracker.accept({ toolCallId: 'long', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: content } }] })
  assert.equal(emitResult.text, content)
})

test('manual compact error displays the actual provider status and summary model', async () => {
  const { executeCompact } = await import('../src/dsh-plugin/compact-command.mjs')
  for (const status of [402, 429]) {
    const error = new Error('summary failed', { cause: Object.assign(new Error('provider failure'), {
      failure: { message: 'provider failure', code: status === 402 ? 'QUOTA' : 'RATE_LIMIT', status }
    }) })
    const agent = { session: { requestHeader: () => ({ config: { provider: 'antigravity-acp', model: 'claude-sonnet-5-5' } }) } }
    const result = await executeCompact({ compaction: { config: { summarizationProvider: 'cpa', summarizationModel: 'gpt-6.2-sol' }, compactNow: async () => { throw error } } }, { rawInput: '', signal: new AbortController().signal, agent })
    assert.equal(result.kind, 'error')
    assert.match(result.text, new RegExp('HTTP ' + status))
    assert.match(result.text, /provider failure/)
    assert.match(result.text, /Please retry.*cpa\/gpt-6\.2-sol$/)
  }
})
