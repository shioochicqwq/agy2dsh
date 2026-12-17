import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isScopedFixtureOperation } from './fixtures/standard-fixture-approvals.mjs'
import { createStandardFixture, makeStandardProductOverlay, requestedStandardProductProbe, runStandardProductProbe, recordStandardReceipt, retryFacts } from './fixtures/standard-product-probe.mjs'

test('Standard probe config reuses the pinned roster and stock compactor', () => {
  const installed = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.doesNotMatch(installed, /preset-standard|agy2dsh\/profile-fs|agy2dsh\/compact-command/,
    'pure Provider cordis.patch.yml must not override stock DSH presets or tools')
  const dump = [
    '- id: agy2dsh',
    '  name: agy2dsh',
    '  config:',
    '    remote:',
    '      dshGoCompat: true',
    '- id: preset-standard',
    '  name: "@deepseek-ai/dsh-agent-preset"',
    '  config:',
    '    id: standard',
    '    plugins:',
    '      - id: tool-fs',
    "        name: '@deepseek-ai/dsh-tool-fs'",
    '      - id: compaction-basic',
    "        name: '@deepseek-ai/dsh-compaction-basic'",
    '      - id: command-compact',
    "        name: '@deepseek-ai/dsh-command-compact'",
  ].join('\n')
  const overlay = makeStandardProductOverlay(dump, {
    stage: 'full', geminiDir: '/operator/agy-root', credentials: '/operator/native-vault',
  })
  assert.match(overlay, /geminiDir: "\/operator\/agy-root"/)
  assert.match(overlay, /harness-dev-context\n  disabled: true/)
  assert.match(overlay, /summarizationProvider: deepseek-official\n +summarizationModel: deepseek-flash/)
  assert.match(overlay, /name: '@deepseek-ai\/dsh-command-compact'/)
  assert.match(overlay, /name: '@deepseek-ai\/dsh-tool-fs'/)
  assert.doesNotMatch(overlay, /id: preset-ptc/)
  assert.match(overlay, /path: "\/operator\/native-vault"\n    watch: false/)
  assert.throws(() => requestedStandardProductProbe({ AGY2DSH_STANDARD_PRODUCT_PROBE: 'full' }, {
    kind: 'sonnet', modes: ['agy-native'],
  }), /only Sonnet \/ Standard/)
})

test('retry receipt reads 0.3.0-rc.2 durable failure metadata without emitting raw messages', () => {
  const privateValue = 'private-test-message'
  const retry = { type: 'llm/retry', data: { retry: 1, retryId: privateValue,
    failure: { code: 'RATE_LIMIT', status: 429, message: 'Antigravity CLI rate limited: ' + privateValue } } }
  const started = { type: 'llm/retry-started', data: { retry: 1, retryId: privateValue } }
  assert.deepEqual(retryFacts([retry, started]), { index: 1, failure: 'RATE_LIMIT', http: 429, scope: 'acp-rate-limit' })
  assert.deepEqual(retryFacts([started]), { index: 0, failure: 'none', http: 'none', scope: 'none' })
  const unknown = { type: 'llm/retry', data: { retry: 2,
    failure: { code: privateValue, status: 999, message: privateValue } } }
  assert.deepEqual(retryFacts([retry, started, unknown]), { index: 2, failure: 'other', http: 'none', scope: 'undisclosed' })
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
      case 'session/wait': return ok({ reason: 'idle', output: { truncated: true,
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

test('operator wrapper uses a fresh direct pnpm shim and stops if the agents bind is absent', {
  skip: process.platform !== 'linux',
}, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-standard-runner-unit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  const runtime = join(root, 'fake-runtime')
  const loginHome = join(root, 'fake-account')
  const dshCli = join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'lib')
  for (const directory of [bin, dshCli, join(loginHome, '.gemini', 'antigravity-cli'), join(loginHome, '.gemini', 'config', 'agents')]) {
    mkdirSync(directory, { recursive: true })
  }
  const script = (name, source) => {
    const path = join(bin, name)
    writeFileSync(path, '#!/bin/sh\n' + source + '\n')
    chmodSync(path, 0o700)
    return path
  }
  symlinkSync(process.execPath, join(bin, 'node'))
  script('npm', 'exit 51')
  // Do not mount anything in this unit test. The real guard must reject this.
  script('bwrap', '[ "$#" -gt 0 ] || exit 53; while [ "$1" != -- ]; do shift; done; shift; exec "$@"')
  const agy = script('agy', 'exit 52')
  const pnpm = join(root, 'pinned pnpm.mjs')
  writeFileSync(pnpm, "if (process.argv[2] !== '--version') process.exit(54); console.log('12.26.0')\n")
  writeFileSync(join(dshCli, 'bin.js'), 'process.exit(55)\n')
  const vault = join(root, 'fake-vault')
  writeFileSync(vault, '', { mode: 0o600 })
  const route = join(root, 'synthetic-profile')
  writeFileSync(route, '', { mode: 0o600 })
  const invocation = spawnSync('bash', [
    'test/fixtures/run-standard-existing-login-host.sh', runtime, agy, loginHome, vault,
  ], {
    env: { ...process.env, PATH: bin + ':/usr/bin:/bin', TMPDIR: join(root, 'stale-absent'),
      AGY2DSH_OPERATOR_APPROVED_EXISTING_LOGIN: '1', AGY2DSH_STANDARD_PRODUCT_PROBE: 'preflight',
      AGY2DSH_STANDARD_PNPM_ENTRY: pnpm, AGY2DSH_STANDARD_ACTIVE_WEB_PATCH: route,
    },
    encoding: 'utf8', timeout: 15_000,
  })
  const output = invocation.stdout + invocation.stderr
  assert.equal(invocation.status, 1, output)
  assert.match(output, /STD_EARLY=pnpm-shim-ready/)
  assert.match(output, /STD_SETUP_FAIL stage=generated-agents-bind .*setup-mount-guard/)
  assert.doesNotMatch(output, /STD_EARLY=agy-wrapper-version-verified|STD_EARLY=npm-pack-verified/)
})

test('only an exact expected fixture operation is eligible for a one-shot approval', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-standard-approval-policy-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const target = createStandardFixture(cwd)
  const scope = { target, phase: 'first' }
  const match = (name, args, extra = {}) => isScopedFixtureOperation(
    { name, callId: 'test-one', arguments: JSON.stringify(args) },
    { toolName: name, callId: 'test-one', ...extra }, scope)
  assert.ok(match('read', { path: 'fixture.json' }))
  assert.ok(match('edit', { path: target, edits: [{ oldText: 'initial', newText: 'stage-one' }] }))
  assert.ok(match('bash', { command: 'node check.mjs first', workdir: cwd }))
  assert.ok(!match('bash', { command: 'node check.mjs first', mode: 'danger-full-access' }))
  assert.ok(!match('bash', { command: 'node check.mjs first; unwanted' }))
  assert.ok(!match('bash', { command: 'node check.mjs first' }, { reason: 'run outside the sandbox' }))
  assert.ok(!match('read', { path: '../fixture.json' }))
  assert.ok(!match('read', { path: target }, { callId: 'a-different-tool-call' }))
  assert.ok(!match('edit', { path: target, edits: [{ oldText: 'initial', newText: 'unapproved' }] }))
  assert.ok(!match('apply_patch', { patch: 'fixture.json' }))
})

test('pending approval uses the existing admitted turn; unknown pending input never admits another prompt', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-standard-pending-unit-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const target = createStandardFixture(cwd)
  for (const pendingKind of ['approval', 'question', 'timeout', 'running']) {
    const methods = []
    let answers = 0
    writeFileSync(target, '{"phase":"initial"}')
    const rpc = async (endpoint) => {
      methods.push(endpoint)
      const ok = value => ({ status: 200, result: { ok: true, value } })
      if (endpoint === 'session/selectModel') return ok({ selected:{ provider:'antigravity-acp', model:'claude-sonnet-5-5' } })
      if (endpoint === 'session/state') return ok({ cursor:0 })
      if (endpoint === 'session/prompt' || endpoint === 'session/cancel') return ok({ accepted:true })
      if (endpoint === 'session/wait') return ok(answers || ['timeout', 'running'].includes(pendingKind) ?
        { reason:'timeout', state:{ pendingInput:[], running:pendingKind === 'running' &&
          methods.filter(method => method === 'session/wait').length === 1 }, output:{ truncated:true, records:[] } } :
        { reason:'input-required', state:{ pendingInput:[pendingKind] }, output:{ truncated:false, records:[] } })
      if (endpoint === 'session/events') return ok({ records:[
        { type:'event', event:{ seq:1, type:'turn/end', data:{ reason:{ kind:'error', error:{ code:'TRANSPORT' } } } } },
      ] })
      throw new Error('unexpected endpoint')
    }
    const approvals = {
      async readPending() { return [{}] },
      async allowOnce() { answers++ },
    }
    await assert.rejects(runStandardProductProbe(rpc, { config:{ stage:'full' }, target, sessionId:'one-session', approvals }),
      /failed to reach bounded idle/)
    assert.equal(answers, pendingKind === 'approval' ? 1 : 0)
    assert.equal(methods.filter(method => method === 'session/prompt').length, 1)
    if (pendingKind === 'running') assert.equal(methods.filter(method => method === 'session/wait').length, 2)
    assert.equal(methods.at(-1), 'session/cancel')
    assert.ok(!methods.includes('commands/execute'))
  }
})

test('Standard receipt persists typed results independently of test stdout', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-standard-receipt-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'typed-receipt.ndjson')
  const key = 'AGY2DSH_STANDARD_PRIVATE_RECEIPT'
  const saved = process.env[key]
  process.env[key] = path
  try {
    recordStandardReceipt('wait', { phase: 'first', reason: 'timeout', running: true })
    recordStandardReceipt('result', { phase: 'first', calls: 1, check: false })
  } finally {
    if (saved === undefined) delete process.env[key]
    else process.env[key] = saved
  }
  assert.deepEqual(readFileSync(path, 'utf8').trimEnd().split('\n').map(JSON.parse), [
    { event:'wait', phase:'first', reason:'timeout', running:true },
    { event:'result', phase:'first', calls:1, check:false },
  ])
})
