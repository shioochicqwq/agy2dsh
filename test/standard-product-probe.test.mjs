import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStandardFixture, makeStandardProductOverlay, requestedStandardProductProbe, runStandardProductProbe } from './fixtures/standard-product-probe.mjs'

test('Standard probe config reuses the pinned roster and stock compactor', () => {
  const installed = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const dump = '- id: agy2dsh\n  name: agy2dsh\n  config:\n    defaultPreset: agy-native\n' +
    installed.split('# BEGIN GENERATED NATIVE PRESETS')[1]
  const overlay = makeStandardProductOverlay(dump, {
    stage: 'full', geminiDir: '/operator/agy-root', credentials: '/operator/native-vault',
  })
  assert.match(overlay, /geminiDir: "\/operator\/agy-root"/)
  assert.match(overlay, /harness-dev-context\n  disabled: true/)
  assert.match(overlay, /summarizationProvider: deepseek-official\n +summarizationModel: deepseek-flash/)
  assert.match(overlay, /name: '@deepseek-ai\/dsh-command-compact'/)
  assert.match(overlay, /name: 'agy2dsh\/profile-fs'/)
  assert.doesNotMatch(overlay, /id: preset-ptc/)
  assert.match(overlay, /path: "\/operator\/native-vault"\n    watch: false/)
  assert.throws(() => requestedStandardProductProbe({ AGY2DSH_STANDARD_PRODUCT_PROBE: 'full' }, {
    kind: 'sonnet', modes: ['agy-native'],
  }), /only Sonnet \/ Standard/)
})

test('Standard fixture accepts only completed tools, a durable DeepSeek checkpoint, and same-session continuation', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-standard-workflow-unit-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const target = createStandardFixture(cwd)
  const calls = []
  const records = []
  const event = (type, data) => ({ type: 'event', event: { seq: records.length + 1, type, data } })
  const append = (type, data) => { records.push(event(type,data)); return records.at(-1) }
  const rpc = async (endpoint, args) => {
    calls.push(endpoint)
    if (args.request?.sessionId) assert.equal(args.request.sessionId, 'one-session')
    const ok = value => ({ status: 200, result: { ok: true, value } })
    switch (endpoint) {
      case 'session/selectModel': return ok({ selected: { provider: 'antigravity-acp', model: 'claude-sonnet-5-5' } })
      case 'session/state': return ok({ cursor: records.length })
      case 'session/prompt': {
        const first = calls.filter(op => op === endpoint).length === 1
        const phase = first ? 'first' : 'second'
        const steps = first ? ['read', 'edit', 'bash'] : ['edit', 'bash']
        for (const name of steps) {
          const callId = name + phase
          append('tool/call', { name, callId, arguments: name === 'bash' ? 'node check.mjs ' + phase : 'fixture.json' })
          append('tool/result', { message: { toolCallId: callId, isError: false, content: [{ type: 'text', text: 'FIXTURE_CHECK_OK' }] } })
        }
        writeFileSync(target, JSON.stringify({ phase: first ? 'stage-one' : 'delta-cove-317' }))
        append('assistant/message', { message: { source: { provider: 'antigravity-acp', model: 'claude-sonnet-5-5' },
          content: [{ type: 'text', text: first ? 'STANDARD_FIRST_OK' : 'STANDARD_CONTINUED_OK' }] } })
        return ok({ accepted: true })
      }
      case 'session/wait': return ok({ reason: 'idle', output: { truncated: false,
        records: records.filter(row => row.event.seq > args.request.afterSeq && row.event.type === 'assistant/message').reverse() } })
      case 'session/events': return ok({ records: [...records] })
      case 'commands/execute': {
        assert.deepEqual(args, { agentId:'one-session', line:'/compact', submittedAttachments:[] })
        const summary = append('compaction/summary', { sourceCommandId: 'cmd', compactionId: 'c',
          provider: 'deepseek-official', model: 'deepseek-flash', shadowedSeqs: [1] })
        append('compaction/end', { compactionId: 'c' })
        return ok({ commandId: 'cmd', result: { kind: 'success', sourceEventSeq: summary.event.seq } })
      }
      default: assert.fail('unexpected RPC')
    }
  }
  await runStandardProductProbe(rpc, { config: { stage:'full' }, target, sessionId:'one-session' })
  assert.deepEqual(calls.filter(c => c === 'session/prompt' || c === 'commands/execute'),
    ['session/prompt', 'commands/execute', 'session/prompt'])
})
