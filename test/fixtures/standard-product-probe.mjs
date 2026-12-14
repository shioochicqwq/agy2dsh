import assert from 'node:assert/strict'
import { appendFileSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'

const PRIMARY = 'claude-sonnet-5-5'
const SUMMARIZER = 'deepseek-official'
const SUMMARY = 'deepseek-flash'

// Only test-code literals and bounded metadata reach this sink. Persist before
// console.log so TAP buffering cannot hide the observation that caused failure.
export function recordStandardReceipt(event, facts, message) {
  const destination = process.env.AGY2DSH_STANDARD_PRIVATE_RECEIPT
  if (destination) appendFileSync(destination, JSON.stringify({ event, ...facts }) + '\n', { mode: 0o600 })
  if (message) console.log(message)
}

export function standardWorkflow(name) {
  recordStandardReceipt('workflow', { name }, `STD_WORKFLOW=${name}`)
}

function decodedPath(path) {
  return path.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(Number.parseInt(code, 8)))
}

function mounts() {
  return readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n').map(line => {
    const fields = line.split(' ')
    return { target: decodedPath(fields[4]), readOnly: fields[5].split(',').includes('ro') }
  })
}

function existingPath(value, kind) {
  if (typeof value !== 'string' || !isAbsolute(value)) throw new Error('Standard probe requires explicit absolute paths')
  try { return realpathSync(value) } catch { throw new Error(`missing ${kind} for Standard probe`) }
}

export function requestedStandardProductProbe(env, modelProbe) {
  const stage = env.AGY2DSH_STANDARD_PRODUCT_PROBE
  if (!stage) return null
  if (!['preflight', 'tools', 'full'].includes(stage) || modelProbe?.kind !== 'sonnet' ||
      modelProbe.existingLoginNativeOnly || modelProbe.modes.length !== 1 || modelProbe.modes[0] !== 'standard') {
    throw new Error('Standard product probe must select only Sonnet / Standard; stage is preflight, tools or full')
  }
  const geminiDir = existingPath(env.AGY2DSH_STANDARD_AGY_ROOT, 'AGY state root')
  const mountSource = existingPath(env.AGY2DSH_STANDARD_AGENTS_MOUNT, 'empty agent mount source')
  const path = join(geminiDir, 'config', 'agents')
  const table = mounts()
  const actual = statSync(path)
  const expected = statSync(mountSource)
  if (!actual.isDirectory() || realpathSync(path) !== path || mountSource === path ||
      !table.some(row => row.target === path && !row.readOnly) ||
      actual.dev !== expected.dev || actual.ino !== expected.ino ||
      mountSource.startsWith(geminiDir + '/')) {
    throw new Error('refusing to write an AGY bridge definition without a verified writable scratch agents bind')
  }
  const nativeCredentials = env.AGY2DSH_STANDARD_DSH_CREDENTIALS
  let credentials, activeWebPatch
  if (stage !== 'tools' && nativeCredentials) {
    credentials = existingPath(nativeCredentials, 'native DSH credential source')
    // Require the operator to make the actual source path read-only in this namespace.
    // The test does not open it; only DSH's native credential plugin resolves its entry.
    const readOnly = path => table.filter(row => path === row.target ||
      path.startsWith(row.target === '/' ? '/' : row.target + '/'))
      .sort((a, b) => b.target.length - a.target.length)[0]?.readOnly
    if (!readOnly(credentials) || !readOnly(dirname(credentials)) || !statSync(credentials).isFile()) {
      throw new Error('native DSH credential source and its parent must be read-only')
    }
    if (env.AGY2DSH_STANDARD_NATIVE_VAULT_HANDOFF === '1') {
      activeWebPatch = existingPath(env.AGY2DSH_STANDARD_ACTIVE_WEB_PATCH, 'active Web profile patch')
      if (!readOnly(activeWebPatch) || !readOnly(dirname(activeWebPatch)) || !statSync(activeWebPatch).isFile()) {
        throw new Error('active Web profile patch and its parent must be read-only')
      }
    }
  }
  if (stage !== 'tools' && !credentials && !env.DEEPSEEK_API_KEY) {
    throw new Error('full Standard probe requires the authorized existing DeepSeek credential path or environment')
  }
  const credentialsInMemory = Boolean(credentials) && env.AGY2DSH_STANDARD_NATIVE_VAULT_HANDOFF === '1'
  const routeMode = env.AGY2DSH_STANDARD_EXISTING_DEEPSEEK_ROUTE_MODE ?? 'loopback'
  if (!['loopback', 'official-default'].includes(routeMode)) throw new Error('STD_GATE=deepseek-route-mode-invalid')
  if (credentialsInMemory && stage === 'full' && routeMode === 'official-default' &&
      env.AGY2DSH_STANDARD_OFFICIAL_DEFAULT_ENV_VERIFIED !== '1') {
    throw new Error('STD_GATE=deepseek-official-default-env-unverified')
  }
  if (stage === 'full' && credentialsInMemory && env.AGY2DSH_STANDARD_EXISTING_DEEPSEEK_ROUTE_CONFIRMED !== '1') {
    throw new Error('STD_GATE=deepseek-existing-route-unverified')
  }
  return { stage, geminiDir, credentials, credentialsInMemory, activeWebPatch, routeMode }
}

export function makeStandardProductOverlay(dump, config) {
  const root = /^- id: agy2dsh\n[\s\S]+?(?=^- id: \S+|$(?![\s\S]))/m.exec(dump)?.[0]
  if (!root || !/^  config:\s*$/m.test(root) || /^    acp:/m.test(root)) {
    throw new Error('unexpected agy2dsh root entry in pinned test config')
  }
  let overlay = root.trimEnd().replace(/^  config:\s*$/m, `  config:\n    acp:\n      geminiDir: ${JSON.stringify(config.geminiDir)}`)
  overlay += '\n- id: harness-dev-context\n  disabled: true\n'
  if (config.stage === 'tools') {
    // No native vault or watcher is needed for the independent Sonnet tool smoke.
    return overlay + '- id: credentials\n  config:\n    watch: false\n'
  }
  const standard = /^- id: preset-standard\n[\s\S]+?(?=^- id: \S+|$(?![\s\S]))/m.exec(dump)?.[0]
  if (!standard) throw new Error('missing pinned Standard entry')
  // Read the mounted Standard row from the actual host; add only the route
  // to its scoped stock BasicCompactionEngine, leaving the tool roster intact.
  const row = /( +)- id: compaction-basic\n\1  name: ['"]?@deepseek-ai\/dsh-compaction-basic['"]?[ \t]*(?=\n\1- id: command-compact\n)/g
  const matches = [...standard.matchAll(row)]
  if (matches.length !== 1) throw new Error('unexpected pinned Standard compactor entry')
  const replacement = standard.replace(row, (all, indent) =>
    `${all}\n${indent}  config:\n${indent}    summarizationProvider: ${SUMMARIZER}\n${indent}    summarizationModel: ${SUMMARY}`)
  overlay += replacement.trimEnd() + '\n'
  if (config.credentialsInMemory) {
    // Keep the real credentials plugin on its disposable empty default file.
    // It resolves the parent environment snapshot through the native API path.
    overlay += '- id: credentials\n  config:\n    watch: false\n'
    overlay += '- id: llm-deepseek\n  config:\n    baseURL: !!js process.env.AGY2DSH_STANDARD_PRIVATE_ROUTE_KEY\n    apiKeyEnv: DEEPSEEK_API_KEY\n'
  } else if (config.credentials) {
    overlay += `- id: credentials\n  config:\n    path: ${JSON.stringify(config.credentials)}\n    watch: false\n`
  }
  return overlay
}

function rpcCaller(rpc) {
  return async (endpoint, args, deadline) => {
    const response = await rpc(endpoint, args, deadline)
    if (response.status !== 200 || response.result?.ok !== true) {
      const code = response.result?.error?.code
      const tag = typeof code === 'string' && /^[a-z/-]{1,64}$/.test(code) ? code : 'unknown'
      throw new Error(`Standard probe RPC ${endpoint}: HTTP ${response.status} (${tag})`)
    }
    return response.result.value
  }
}

export function createStandardFixture(cwd) {
  const target = join(cwd, 'fixture.json')
  writeFileSync(target, '{"phase":"initial"}\n')
  writeFileSync(join(cwd, 'check.mjs'), `
import { readFileSync } from 'node:fs'
if (Object.hasOwn(process.env, 'DEEPSEEK_API_KEY') ||
    Object.hasOwn(process.env, 'AGY2DSH_STANDARD_PRIVATE_NATIVE_VAULT') ||
    Object.hasOwn(process.env, 'AGY2DSH_STANDARD_PRIVATE_ACTIVE_WEB_PATCH') ||
    Object.hasOwn(process.env, 'AGY2DSH_STANDARD_PRIVATE_ROUTE_MODE') ||
    Object.hasOwn(process.env, 'AGY2DSH_STANDARD_PRIVATE_ROUTE_KEY') ||
    Object.hasOwn(process.env, 'AGY2DSH_STANDARD_PRIVATE_NATIVE_VALIDATE_ONLY')) process.exit(3)
const expected = { first: 'stage-one', second: 'delta-cove-317' }[process.argv[2]]
const fixture = JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8'))
if (!expected || fixture.phase !== expected) process.exit(1)
console.log('FIXTURE_CHECK_OK')
`.trimStart())
  return target
}

function records(value) {
  return value?.records?.filter(row => row?.type === 'event').map(row => row.event) ?? []
}

function hasCompletedTool(events, names, required) {
  return events.some(e => e.type === 'tool/call' && names.includes(e.data?.name) &&
    typeof e.data.arguments === 'string' && e.data.arguments.includes(required) &&
    events.some(result => result.type === 'tool/result' && result.data?.message?.toolCallId === e.data.callId &&
      result.data.message.isError !== true &&
      (!names.includes('bash') || result.data.message.content?.some(block => block.type === 'text' && block.text.includes('FIXTURE_CHECK_OK')))))
}

function boundedFailure(error) {
  const known = [
    'AUTH', 'TRANSPORT', 'RATE_LIMIT', 'TIMEOUT', 'ABORTED', 'CANCELLED', 'BAD_REQUEST', 'INVALID_REQUEST',
    'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'SERVICE_UNAVAILABLE', 'CONTEXT_OVERFLOW', 'INTERNAL',
    'NOT_FOUND', 'QUOTA', 'EMPTY_RESPONSE', 'SERVER', 'INVALID_TOOL_ARGUMENTS', 'MODEL_UNSUPPORTED',
    'CONTEXT_WINDOW_EXCEEDED', 'MALFORMED_RESPONSE', 'STREAM_CLOSED', 'UNKNOWN',
  ]
  const failure = known.includes(error?.code) ? error.code : (error ? 'other' : 'none')
  const status = error?.status ?? error?.statusCode
  return { failure, http: Number.isInteger(status) && status >= 100 && status <= 599 ? status : 'none' }
}

function terminalFacts(journal) {
  const reason = journal.findLast(e => e.type === 'turn/end')?.data?.reason
  const kind = typeof reason === 'string' ? reason : reason?.kind
  const terminal = ['completed','stop','error','cancelled','aborted','interrupted','max-tokens','forked'].includes(kind) ?
    kind : (kind ? 'other' : 'none')
  return { terminal, ...boundedFailure(reason?.error ?? reason?.failure) }
}

export function retryFacts(journal) {
  // 0.3.0-rc.2 keeps the actual failure on llm/retry; llm/retry-started contains
  // only retry ID, attempt number and turn/step. Never copy any message/ID out.
  const last = journal.findLast(e => e.type === 'llm/retry')?.data
  const message = last?.failure?.message
  let scope = last ? 'undisclosed' : 'none'
  if (typeof message === 'string') {
    if (message === 'Antigravity CLI setup timed out') scope = 'bridge-setup-timeout'
    else if (message === 'agy-acp-timeout') scope = 'acp-timeout'
    else if (message === 'agy-acp-invalid-params') scope = 'acp-invalid-params'
    else if (message === 'agy-acp-method-unavailable') scope = 'acp-method-unavailable'
    else if (message === 'agy-acp-request-failed') scope = 'acp-request-failed'
    else if (message === 'agy-quota-or-rate-limit' || message.startsWith('Antigravity CLI rate limited: ')) scope = 'acp-rate-limit'
    else if (message === 'agy-auth-required') scope = 'acp-auth-required'
    else if (message === 'Antigravity CLI ended the request without a usable response') scope = 'acp-empty-response'
    else if (message === 'Antigravity ACP did not advertise the selected model' ||
      message === 'Antigravity ACP reported a different active model') scope = 'acp-model-selection'
    else if (message === 'agy-disconnected' || /^Antigravity CLI exited with code [0-9]+$/.test(message)) scope = 'acp-exit'
    else if (message === 'Antigravity CLI bridge is already running a request for this session') scope = 'bridge-overlapping-step'
  }
  return { ...boundedFailure(last?.failure), scope,
    index: Number.isSafeInteger(last?.retry) && last.retry > 0 ? last.retry : 0 }
}

export async function runStandardProductProbe(rpc, { config, target, sessionId, approvals }) {
  const call = rpcCaller(rpc)
  const request = args => ({ request: { sessionId, ...args } })
  const readEvents = async afterSeq => {
    const events = new Map()
    let beforeSeq
    for (let page = 0; page < 6; page++) {
      const output = await call('session/events', { request: {
        address: { kind: 'session', sessionId }, maxMessages: 40,
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
      } })
      const batch = records(output).filter(e => Number.isSafeInteger(e?.seq))
      for (const e of batch) if (e.seq > afterSeq) events.set(e.seq, e)
      if (!output.hasMore || batch.some(e => e.seq <= afterSeq)) break
      const next = Math.min(...batch.map(e => e.seq))
      if (!Number.isFinite(next) || (beforeSeq !== undefined && next >= beforeSeq)) break
      beforeSeq = next
    }
    return [...events.values()].sort((a, b) => a.seq - b.seq)
  }
  const turn = async (text, expect, phase, requireRead) => {
    const { cursor } = await call('session/state', request({}))
    let admittedApprovalCount = 0
    try {
      standardWorkflow(`${phase}-prompt-submitting`)
      const admitted = await call('session/prompt', request({
        requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text }],
      }))
      assert.ok(admitted.accepted, `${phase}: prompt was not accepted`)
      standardWorkflow(`${phase}-prompt-accepted`)
      const promptStarted = Date.now()
      const deadline = promptStarted + 195_000
      let reason
      let waitCount = 0
      for (;;) {
        const remaining = deadline - Date.now()
        assert.ok(remaining > 0, `${phase}: bounded deadline expired`)
        const slice = Math.min(remaining, 40_000)
        const wait = await call('session/wait', request({ timeoutMs: slice, afterSeq: cursor, maxMessages: 40 }),
          slice + 7_000)
        reason = ['idle','timeout','input-required'].includes(wait?.reason) ? wait.reason : 'other'
        const pending = ['approval','question','other'].filter(kind => wait?.state?.pendingInput?.includes(kind))
        const truncation = wait?.output?.truncated === true ? 'true' : wait?.output?.truncated === false ? 'false' : 'unknown'
        const running = wait?.state?.running === true
        const facts = { phase, index: ++waitCount, reason, truncated: truncation, pending, running,
          elapsedMs: Date.now() - promptStarted }
        recordStandardReceipt('wait', facts,
          `STD_WAIT phase=${phase} reason=${reason} truncated=${truncation} pending=${pending.join('+') || 'none'} running=${Number(running)}`)
        // Keep observing the same admitted turn through the bridge's 165s hold
        // limit. Never resend a prompt merely because the wait window expired.
        if (reason === 'timeout' && running && Date.now() < deadline) continue
        if (reason !== 'input-required') break
        if (!approvals || pending.length !== 1 || pending[0] !== 'approval' || Date.now() > deadline) break
        const frames = await approvals.readPending()
        if (!frames.length || frames.length + admittedApprovalCount > (phase === 'first' ? 3 : 2)) {
          throw new Error(`${phase}: no bounded matching fixture approval available`)
        }
        const journal = await readEvents(cursor)
        for (const frame of frames) {
          await approvals.allowOnce(call, frame, journal, { target, phase })
          admittedApprovalCount++
        }
        recordStandardReceipt('approval', { phase, allowedOnce: admittedApprovalCount },
          `STD_APPROVAL phase=${phase} allowedOnce=${admittedApprovalCount}`)
      }
      const journal = await readEvents(cursor)
      const last = journal.findLast(e => e.type === 'assistant/message')?.data?.message
      const marker = phase === 'first' ? 'STANDARD_FIRST_OK' : 'STANDARD_CONTINUED_OK'
      const routeOk = last?.source?.provider === 'antigravity-acp' && last?.source?.model === PRIMARY
      const content = last?.content?.filter(block => block.type === 'text').map(block => block.text).join('').trim()
      const markOk = content === marker
      const readOk = hasCompletedTool(journal, ['read', 'read_file'], 'fixture.json')
      const editOk = hasCompletedTool(journal, ['edit', 'apply_patch'], 'fixture.json')
      const checkOk = hasCompletedTool(journal, ['bash'], `node check.mjs ${phase}`)
      const facts = terminalFacts(journal)
      const count = kind => journal.filter(e => e.type === kind).length
      const counts = { turns: count('turn/start'), steps: count('step/start'), endedSteps: count('step/end'), headers: count('request/header'),
        assistants: count('assistant/message'), attempts: count('assistant/attempt'), calls: count('tool/call'), results: count('tool/result'),
        asks: count('approval/asked'), retries: count('llm/retry-started') }
      const retry = retryFacts(journal)
      recordStandardReceipt('result', { phase, ...facts, route: routeOk, marker: markOk,
        read: readOk, edit: editOk, check: checkOk, counts, retry },
        `STD_RESULT phase=${phase} terminal=${facts.terminal} failure=${facts.failure} http=${facts.http} route=${Number(routeOk)} marker=${Number(markOk)} read=${Number(readOk)} edit=${Number(editOk)} check=${Number(checkOk)} steps=${counts.steps} calls=${counts.calls} results=${counts.results} asks=${counts.asks} retries=${counts.retries} retryFailure=${retry.failure} retryScope=${retry.scope}`)
      assert.ok(reason === 'idle', `${phase}: failed to reach bounded idle`)
      standardWorkflow(`${phase}-turn-idle`)
      assert.ok(routeOk, `${phase}: committed assistant model route did not match Sonnet`)
      assert.ok(markOk, `${phase}: exact assistant marker not found`)
      if (requireRead) assert.ok(readOk, 'first: no matching read result')
      assert.ok(editOk, `${phase}: no matching edit result`)
      assert.ok(checkOk, `${phase}: no successful DSH bash check`)
      assert.ok(JSON.parse(readFileSync(target, 'utf8')).phase === expect, `${phase}: fixture does not have the expected content`)
    } catch (error) {
      await call('session/cancel', request({})).catch(() => {})
      throw error
    }
  }
  standardWorkflow('sonnet-selecting')
  const { selected } = await call('session/selectModel', request({ provider: 'antigravity-acp', model: PRIMARY }))
  assert.ok(selected.provider === 'antigravity-acp' && selected.model === PRIMARY, 'failed to select Sonnet as the Standard primary')
  standardWorkflow('sonnet-selected')
  await turn([
    'Use the DSH read tool to read fixture.json. Use the DSH edit tool to change only its phase to stage-one.',
    'Run exactly node check.mjs first using the DSH bash tool, then reply exactly STANDARD_FIRST_OK.',
    'Remember the plan for a later second phase: change phase to delta-cove-317 using edit, run node check.mjs second with bash, and reply exactly STANDARD_CONTINUED_OK. Do not perform the second phase yet.',
    'Do not touch any files outside this fixture directory. Do not use agents or network tools.',
  ].join(' '), 'stage-one', 'first', true)
  recordStandardReceipt('milestone', { name: 'first-read-edit-check' }, 'DSH Standard product probe first read/edit/check: passed')
  if (config.stage === 'tools') return
  const before = await call('session/state', request({}))
  standardWorkflow('compact-submitting')
  const result = await call('commands/execute', { agentId: sessionId, line: '/compact', submittedAttachments: [] }, 100_000)
  assert.ok(result?.result?.kind === 'success' && Number.isSafeInteger(result.result.sourceEventSeq),
    'official /compact did not commit a summary')
  const journal = await readEvents(before.cursor)
  const summary = journal.find(e => e.type === 'compaction/summary' && e.seq === result.result.sourceEventSeq &&
    e.data?.sourceCommandId === result.commandId)
  assert.ok(summary?.data?.provider === SUMMARIZER && summary?.data?.model === SUMMARY &&
    summary.data.shadowedSeqs?.length > 0, 'a non-empty DeepSeek summary with the expected route was not verified')
  assert.ok(journal.some(e => e.type === 'compaction/end' && e.data.compactionId === summary.data.compactionId &&
    !e.data.error), 'compaction did not finish successfully')
  recordStandardReceipt('milestone', { name: 'deepseek-compact-summary' }, 'DSH Standard product probe official /compact: DeepSeek durable summary passed')
  await turn([
    'Continue with the second phase we planned. Use the DSH edit tool and then DSH bash to run the planned check.',
    'Do not touch any files outside this fixture directory. Do not use agents or network tools.',
  ].join(' '), 'delta-cove-317', 'second', false)
  recordStandardReceipt('milestone', { name: 'same-session-continuation' }, 'DSH Standard product probe continuation on the same Sonnet session: passed')
}
