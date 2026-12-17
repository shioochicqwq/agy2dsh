import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { importHostModule } from '../src/node-runtime.mjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agyAcpArgs, permissionCatalog } from '../src/acp/agy-sandbox.mjs'
import { invocationPipePath, openInvocationHooks } from '../src/acp/invocation-hooks.mjs'
import { AgyStateStore } from '../src/acp/state-store.mjs'
import { AgyAcpAgent } from '../src/dsh-plugin/acp-agent.mjs'
import { normalizeConfig } from '../src/config.mjs'

test('invocation hooks use the platform local endpoint', async () => {
  const pipe = invocationPipePath({ pid: 42, id: 'fixture' })
  assert.equal(pipe, '\\\\.\\pipe\\agy2dsh-42-fixture')
  const hooks = await openInvocationHooks()
  try {
    if (process.platform === 'win32') assert.ok(hooks.path.startsWith(`\\\\.\\pipe\\agy2dsh-${process.pid}-`))
    else assert.ok(hooks.path.endsWith('invocation.sock'))
  } finally {
    await hooks.close()
  }
})

function makeFakeSession(id, cwd) {
  const events = []
  return {
    id,
    header: { id, cwd, agentPreset: 'agy-native' },
    events,
    append(type, data, opts) {
      const ev = { seq: events.length, time: Date.now(), type, data, ...(opts ?? {}) }
      events.push(ev)
      return ev
    },
    snapshotEvents() {
      return [...events]
    },
  }
}

function createFakeAcpConnector(behavior = {}) {
  const launches = []
  const connect = (opts) => {
    const launch = { ...opts, requests: [], responses: [], notifications: [], closed: false }
    launches.push(launch)
    const conn = {
      launchInfo: { permissionPreset: opts.permissionPreset },
      async request(method, params) {
        launch.requests.push({ method, params })
        if (method === 'initialize') {
          return {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' },
            agentCapabilities: {
              promptCapabilities: { image: true, embeddedContext: true },
              sessionCapabilities: { resume: {}, close: {}, fork: {}, list: {} },
            },
          }
        }
        if (method === 'session/new') {
          return {
            sessionId: behavior.nativeId || `native-${launches.length}`,
            configOptions: behavior.modelOptions ?? [
              { type: 'select', id: 'model', category: 'model', name: 'Model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
              { type: 'select', id: 'thought_level', category: 'thought_level', name: 'Effort', currentValue: 'high', options: [{ value: 'high', name: 'High' }, { value: 'low', name: 'Low' }] },
            ],
          }
        }
        if (method === 'session/resume') {
          if (behavior.missing) throw Object.assign(new Error('missing'), { code: 'agy-native-session-not-found' })
          if (behavior.failResume) throw new Error('resume-failed')
          return { sessionId: params.sessionId, configOptions: [] }
        }
        if (method === 'session/set_config_option' && behavior.onSetConfig) return behavior.onSetConfig(params)
        if (method === 'session/prompt') {
          if (behavior.onPrompt) {
            return await behavior.onPrompt({ params, opts, conn, launch })
          }
          opts.onUpdate?.({
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } },
          })
          opts.onUpdate?.({
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello world' } },
          })
          return { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }
        }
        return {}
      },
      notify(method, params) {
        launch.notifications.push({ method, params })
      },
      respond(id, result) {
        launch.responses.push({ id, result })
        behavior.onRespond?.(id, result)
      },
      close() { launch.closed = true },
      async shutdown() { launch.closed = true },
    }
    return conn
  }
  return { connect, launches }
}

test('agyAcpArgs maps DSH permission presets accurately without silent escalation', () => {
  const ws = agyAcpArgs({ permissionPreset: 'workspace-write' })
  assert.ok(ws.includes('--sandbox'))
  assert.ok(!ws.includes('--dangerously-skip-permissions'))

  const full = agyAcpArgs({ permissionPreset: 'danger-full-access' })
  assert.ok(full.includes('--dangerously-skip-permissions'))
  assert.ok(!full.includes('--sandbox'))

  const withAgent = agyAcpArgs({ permissionPreset: 'workspace-write', agent: 'agy2dsh-dsh-standard' })
  assert.deepEqual(withAgent.slice(withAgent.indexOf('--agent'), withAgent.indexOf('--agent') + 2), ['--agent', 'agy2dsh-dsh-standard'])

  assert.deepEqual(permissionCatalog({ enabled: false }).map((p) => p.id), ['workspace-write', 'danger-full-access'])
  assert.deepEqual(permissionCatalog({ enabled: true }).map((p) => p.id), ['read-only', 'workspace-write', 'danger-full-access'])
})

test('AgyAcpAgent streams deltas, projects tool calls/diffs, and routes approvals through ctx.approval', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-agent-'))
  try {
    const store = new AgyStateStore(join(dir, 'sessions.json'))
    const session = makeFakeSession('session-1', dir)
    const approvalCalls = []
    let permissionReplyResolve
    const permissionReply = new Promise((r) => { permissionReplyResolve = r })

    const { connect } = createFakeAcpConnector({
      nativeId: 'native-abc',
      onRespond(_id, result) { permissionReplyResolve(result) },
      async onPrompt({ params, opts }) {
        opts.onUpdate({
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'plan step' } },
        })
        opts.onUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-1',
            name: 'edit_file',
            rawInput: { path: 'a.txt' },
          },
        })
        opts.onRequest({
          jsonrpc: '2.0',
          id: 99,
          method: 'session/request_permission',
          params: {
            toolCall: { toolCallId: 'tc-1', name: 'edit_file', title: 'Edit a.txt' },
            options: [
              { optionId: 'opt-allow', kind: 'allow_once', name: 'Allow once' },
              { optionId: 'opt-reject', kind: 'reject_once', name: 'Reject' },
            ],
          },
        })
        const replied = await permissionReply
        assert.deepEqual(replied, { outcome: { outcome: 'selected', optionId: 'opt-allow' } })
        opts.onUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-1',
            status: 'completed',
            content: [{ type: 'diff', path: 'a.txt', oldText: 'old', newText: 'new' }],
          },
        })
        opts.onUpdate({
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } },
        })
        return { stopReason: 'end_turn' }
      },
    })

    const streams = []
    const statuses = []
    const rootCtx = {
      get(key) {
        if (key === 'approval') {
          return {
            async request(req) {
              approvalCalls.push(req)
              return 'allowed-once'
            },
          }
        }
        return undefined
      },
    }

    const agent = new AgyAcpAgent({
      ctx: rootCtx,
      agentCtx: rootCtx,
      session,
      config: normalizeConfig({ stateFile: join(dir, 'sessions.json'), acp: { executable: 'mock-agy' } }),
      stateStore: store,
      presetId: 'agy-native',
      connect,
      emitAgentEvent: (ev, p) => { if (ev === 'agent/status') statuses.push(p.status) },
      emitAssistantStream: (p) => streams.push(p.frame.type),
    })

    agent.followup({ id: 'u1', role: 'user', content: [{ type: 'text', text: 'Edit a.txt' }], source: { kind: 'user' } })
    await agent.whenIdle()

    assert.equal(approvalCalls.length, 1)
    assert.equal(approvalCalls[0].toolName, 'edit_file')
    assert.ok(streams.includes('start'))
    assert.ok(streams.includes('chunk'))
    assert.ok(streams.includes('end'))
    assert.deepEqual(statuses, ['running', 'idle'])

    const types = session.events.map((e) => e.type)
    assert.ok(types.includes('turn/start'))
    assert.ok(types.includes('tool/call'))
    assert.ok(types.includes('tool/result'))
    assert.ok(types.includes('assistant/message'))
    assert.ok(types.includes('turn/end'))
    const toolResult = session.events.find((e) => e.type === 'tool/result')
    const callId = session.events.find(e => e.type === 'tool/call').data.callId
    assert.deepEqual(toolResult.data.message.source, { kind: 'tool', callId })
    assert.equal(toolResult.data.message.toolCallId, callId)
    assert.equal(toolResult.data.meta.diffs[0].path, 'a.txt')

    await agent.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('permission switching enforces explicit confirmDanger, rejects unconfigured read-only, and preserves nativeId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-perm-'))
  try {
    const store = new AgyStateStore(join(dir, 'sessions.json'))
    const session = makeFakeSession('session-perm', dir)
    const { connect, launches } = createFakeAcpConnector({ nativeId: 'native-keep-1' })

    const agent = new AgyAcpAgent({
      ctx: { get: () => undefined },
      agentCtx: {},
      session,
      config: normalizeConfig({ stateFile: join(dir, 'sessions.json'), acp: { executable: 'mock-agy' } }),
      stateStore: store,
      presetId: 'agy-native',
      connect,
    })

    agent.followup({ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
    await agent.whenIdle()
    assert.equal(agent.nativeId, 'native-keep-1')
    assert.equal(launches[0].permissionPreset, 'workspace-write')

    // Rejects danger-full-access without explicit confirmation
    await assert.rejects(() => agent.setPermissionPreset('danger-full-access'), /confirmDanger/)
    // Rejects read-only when sandbox is disabled
    await assert.rejects(() => agent.setPermissionPreset('read-only'), /sandbox\.enabled/)

    // Explicit confirmDanger switches worker and resumes SAME nativeId
    await agent.setPermissionPreset('danger-full-access', { confirmDanger: true })
    assert.equal(agent.policy.permissionPreset, 'danger-full-access')
    assert.equal(agent.nativeId, 'native-keep-1')
    assert.equal(launches.length, 2)
    assert.equal(launches[1].permissionPreset, 'danger-full-access')
    assert.ok(launches[1].requests.some((r) => r.method === 'session/resume' && r.params.sessionId === 'native-keep-1'))

    await agent.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cancel aborts in-flight turn, notifies ACP session/cancel, and closes unsettled tools cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-cancel-'))
  try {
    const store = new AgyStateStore(join(dir, 'sessions.json'))
    const session = makeFakeSession('session-cancel', dir)
    let rejectPrompt
    const { connect, launches } = createFakeAcpConnector({
      nativeId: 'native-cancel',
      onPrompt({ params, opts }) {
        opts.onUpdate({
          sessionId: params.sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'tc-hang', name: 'run_command', rawInput: { CommandLine: 'sleep 99' } },
        })
        return new Promise((_resolve, reject) => { rejectPrompt = reject })
      },
    })

    const agent = new AgyAcpAgent({
      ctx: { get: () => undefined },
      agentCtx: {},
      session,
      config: normalizeConfig({ stateFile: join(dir, 'sessions.json'), acp: { executable: 'mock-agy' } }),
      stateStore: store,
      presetId: 'agy-native',
      connect,
    })

    agent.followup({ id: 'u1', role: 'user', content: [{ type: 'text', text: 'run slow cmd' }], source: { kind: 'user' } })
    await new Promise((r) => setTimeout(r, 30))
    agent.cancel({ kind: 'user' })
    rejectPrompt(new Error('aborted'))
    await agent.whenIdle()

    assert.ok(launches[0].notifications.some((n) => n.method === 'session/cancel'))
    const turnEnd = session.events.find((e) => e.type === 'turn/end')
    assert.deepEqual(turnEnd.data.reason, { kind: 'aborted', reason: { kind: 'user' } })
    const toolRes = session.events.find((e) => e.type === 'tool/result')
    assert.equal(toolRes.data.message.isError, true)

    await agent.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a live steer supersedes its primary prompt once, without a queued second execution', { timeout: 3000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-steer-'))
  const session = makeFakeSession('steer', dir)
  const started = Promise.withResolvers()
  const primary = Promise.withResolvers()
  const prompts = []
  const { connect } = createFakeAcpConnector({
    onPrompt({ params }) {
      prompts.push(params.prompt[0].text)
      if (prompts.length === 1) { started.resolve(); return primary.promise }
      primary.resolve({ stopReason: 'cancelled' })
      return { stopReason: 'end_turn' }
    },
  })
  const agent = new AgyAcpAgent({ session, connect, config: normalizeConfig({ acp: { executable: '/nonexistent', geminiDir: dir } }),
    stateStore: new AgyStateStore(join(dir, 'state')), presetId: 'agy-native' })
  t.after(async () => { await agent.dispose(); rmSync(dir, { recursive: true, force: true }) })
  agent.send('first')
  await started.promise
  agent.steer('change course')
  await agent.whenIdle()
  assert.deepEqual(session.events.filter(e => e.type === 'user/message').map(e => e.data.content[0].text), ['first', 'change course'])
  assert.deepEqual(prompts, ['first', 'change course'])
  assert.deepEqual(session.events.filter(e => e.type === 'turn/end').map(e => e.data.reason.kind), ['completed'])
})

for (const phase of ['primary', 'steer']) {
  test(`cancel during ${phase} image resolution prevents late prompt dispatch`, { timeout: 3000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-image-cancel-'))
    const session = makeFakeSession('image-cancel', dir)
    const reading = Promise.withResolvers()
    const image = Promise.withResolvers()
    const primary = Promise.withResolvers()
    const { connect, launches } = createFakeAcpConnector({
      onPrompt({ params }) {
        if (params.prompt[0].type === 'text') { agent.steer(input); return primary.promise }
        return { stopReason: 'end_turn' }
      },
    })
    const input = { content: [{ type: 'image', attachment: { mediaType: 'image/png' } }] }
    const ctx = { get: key => key === 'attachments' ? { readImage() { reading.resolve(); return image.promise } } : undefined }
    const agent = new AgyAcpAgent({ ctx, session, connect, config: normalizeConfig({ acp: { executable: '/nonexistent', geminiDir: dir } }),
      stateStore: new AgyStateStore(join(dir, 'state')), presetId: 'agy-native' })
    t.after(async () => { await agent.dispose(); rmSync(dir, { recursive: true, force: true }) })
    agent.send(phase === 'primary' ? input : 'first')
    await reading.promise
    agent.cancel()
    image.resolve({ data: Buffer.from('fixture') })
    await new Promise(resolve => setImmediate(resolve))
    primary.resolve({ stopReason: 'end_turn' })
    await agent.whenIdle()
    // A primary image can be canceled during preflight, before ACP launches.
    const prompts = launches.flatMap(launch => launch.requests.filter(r => r.method === 'session/prompt'))
    assert.equal(prompts.length, phase === 'primary' ? 0 : 1)
    assert.equal(session.events.at(-1).data.reason.kind, 'aborted')
    assert.equal(agent.nativeContextDirty, phase === 'steer')
  })
}

test('failed candidate drains a finished oversized command without losing its DSH result', { timeout: 3000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-drain-'))
  const session = makeFakeSession('drain', dir)
  session.surface = { replaceGeneration: 0 }
  session.deriveMessages = () => session.events.filter(e => e.surfaceOp).map(e => e.data.message ?? e.data)
  const original = Promise.withResolvers()
  const failed = Promise.withResolvers()
  const output = 'x'.repeat(32_769)
  const flushes = []
  const services = {
    sessions: { flush() { flushes.push(session.snapshotEvents()) } },
    compaction: {
      config: { summarizationProvider: 'fixture', summarizationModel: 'summary' },
      compactIfNeeded() { session.surface.replaceGeneration++; return null },
    },
  }
  const { connect, launches } = createFakeAcpConnector({
    onPrompt({ opts, params }) {
      opts.onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'task', name: 'run_command' } })
      return original.promise
    },
  })
  let released = false
  const agent = new AgyAcpAgent({
    ctx: { get: key => services[key] }, session, stateStore: new AgyStateStore(join(dir, 'state')), presetId: 'agy-native',
    config: normalizeConfig({ acp: { executable: '/nonexistent', geminiDir: dir } }),
    connect(opts) {
      const conn = connect(opts)
      const request = conn.request.bind(conn)
      conn.request = async (method, params) => {
        if (method === 'session/new' && agent.nativeId) { failed.resolve(); throw new Error('candidate failed') }
        return request(method, params)
      }
      conn.notify = method => { if (method === 'session/cancel') original.resolve({ stopReason: 'cancelled' }) }
      return conn
    },
    stepBarrier: ({ match, signal }) => ({ reached: match(['task'], signal).then(ok => ok && ['task']),
      release() { released = true }, retire: () => true }),
  })
  agent.stepLoopback = { async close() {} }
  t.after(async () => { await agent.dispose(); rmSync(dir, { recursive: true, force: true }) })
  agent.send('start')
  await failed.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(session.events.some(e => e.type === 'turn/end'), false)
  launches[0].onUpdate({ sessionId: agent.nativeId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'task',
    status: 'completed', rawOutput: { exit_code: 0, output } } })
  await agent.whenIdle()
  assert.equal(session.events.at(-1).data.reason.kind, 'error')
  assert.equal(released, false)
  assert.equal(agent.generation, 1)
  assert.equal(launches[0].requests.filter(r => r.method === 'session/prompt').length, 1)
  const results = flushes.at(-1).filter(e => e.type === 'tool/result')
  assert.equal(results.length, 1)
  assert.equal(results[0].data.message.content[0].text.length, output.length)
})

for (const scenario of ['retained', 'summarized', 'no pressure', 'unknown', 'unsettled', 'different id', 'duplicate', 'oversized',
  'orphan', 'unsupported block', 'rejected', 'cancelled tool', 'cancel during summary', 'summary failure', 'summary overflow', 'unconfirmed stop']) {
  test(`official invocation handoff: ${scenario}`, { timeout: 5000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-hooks-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const session = makeFakeSession('hooks', dir)
    session.surface = { replaceGeneration: 0 }
    session.deriveMessages = () => session.events.filter(e => e.surfaceOp &&
      !(scenario === 'summarized' && session.surface.replaceGeneration && ['tool/result', 'assistant/message'].includes(e.type)))
      .map(e => e.data.message ?? e.data)
    const original = Promise.withResolvers()
    const id = 'bbf0c60a-2e1c-4bd5-9467-33c587981926'
    const name = scenario === 'unknown' ? 'other_tool' : 'read_file'
    const tools = [{ id: scenario === 'different id' ? 'other' : 'read', name }]
    const success = ['retained', 'summarized'].includes(scenario)
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const raw = { message: 'short', nested: [false, 0, { count: 17 }] }
    let pressure = 0, terminated = 0, approvals = 0
    const services = {
      sessions: { flush() {} },
      approval: { request() { approvals++; return 'rejected' } },
      agentPresets: { serviceFor: (_, key) => key === 'compaction' ? engine : undefined },
      llm: { resolveModelInfo() { return { inputModalities: ['text', 'image'] } } },
      attachments: {
        saveImages(inputs) { return inputs.map(({ mediaType }) => ({ attachmentId: 'saved', mediaType })) },
        readImage(ref) { return { ref, data: Buffer.from(png, 'base64') } },
      },
    }
    if (success && process.env.AGY2DSH_DSH_DIR) {
      const entry = join(process.env.AGY2DSH_DSH_DIR, 'node_modules/@deepseek-ai/dsh/package.json')
      const { Context } = await importHostModule('@deepseek-ai/cordis', entry)
      const { LocalAttachmentStore } = await importHostModule('@deepseek-ai/dsh-attachment-local', entry)
      const ctx = new Context()
      t.after(() => ctx.fiber.dispose())
      await ctx.plugin(LocalAttachmentStore, { dshHome: dir })
      services.attachments = ctx.attachments
    }
    const engine = {
      config: { summarizationProvider: 'fixture', summarizationModel: 'digest' },
      compactIfNeeded(owner, trigger) {
        if (scenario === 'summary failure' || scenario === 'summary overflow') {
          pressure++
          if (scenario === 'summary overflow') throw Object.assign(new Error('summary too long'), { code: 'CONTEXT_OVERFLOW' })
          throw Object.assign(new Error('summary unavailable'), { status: 402 })
        }
        if (!owner._activeTurn.acceptingUpdates) return null // post-turn check
        pressure++
        assert.equal(trigger, 'pressure')
        if (scenario === 'no pressure') return null
        if (scenario === 'cancel during summary') { owner.cancel(); return null }
        session.surface.replaceGeneration++
        return null
      },
    }
    const { connect, launches } = createFakeAcpConnector({ nativeId: id,
      modelOptions: [{ type: 'select', id: 'model', category: 'model', currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] }],
      async onPrompt({ opts, params }) {
        if (params.sessionId !== id) return { stopReason: 'end_turn' }
        const update = data => opts.onUpdate({ sessionId: id, update: data })
        const call = { sessionUpdate: 'tool_call', toolCallId: 'read', name, status: 'in_progress' }
        if (scenario !== 'orphan') update(call)
        if (scenario === 'duplicate') update(call)
        if (scenario === 'rejected') {
          await agent._handlePermissionRequest({ id: 9, params: { sessionId: id, toolCall: call,
            options: [{ kind: 'reject_once', optionId: 'deny' }] } })
        }
        if (success) {
          const other = scenario === 'retained' ? 'search_web' : 'edit_file'
          tools.push({ id: 'other', name: other })
          update({ sessionUpdate: 'tool_call', toolCallId: 'other', name: other })
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'other', rawOutput: raw })
          update({ sessionUpdate: 'tool_call_update', toolCallId: 'other', status: 'failed', rawOutput: null })
        }
        const content = [{ type: 'content', content: { type: 'text', text: scenario === 'oversized' ? 'x'.repeat(150_001) : 'full text' } }]
        if (success) content.push({ type: 'content', content: { type: 'image', data: png, mimeType: 'image/png' } })
        if (scenario === 'unsupported block') content.push({ type: 'terminal', terminalId: 'unresolved' })
        if (scenario !== 'unsettled') update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', name, content,
          status: scenario === 'rejected' ? 'failed' : scenario === 'cancelled tool' ? 'cancelled' : 'completed' })
        return original.promise
      },
    })
    const agent = new AgyAcpAgent({ ctx: { get: k => services[k] }, session, presetId: 'agy-native',
      stateStore: new AgyStateStore(join(dir, 'state')), config: normalizeConfig({ acp: { executable: '/nonexistent', geminiDir: dir } }),
      connect(opts) {
        const conn = connect(opts)
        const request = conn.request.bind(conn)
        conn.request = async (method, params) => {
          const value = await request(method, params)
          if (method === 'session/new' && agent.nativeId) value.sessionId = 'new-session'
          return value
        }
        return conn
      },
      stepBarrier: () => ({
        reached: new Promise(resolve => setImmediate(() => resolve({ tools }))),
        terminate() { terminated++; original.resolve({ stopReason: 'end_turn' }) },
        retire: () => scenario !== 'unconfirmed stop',
        release() { original.resolve({ stopReason: 'end_turn' }) },
      }),
    })
    t.after(() => agent.dispose())
    agent.send('use the tools')
    await agent.whenIdle()
    const prompts = launches[0].requests.filter(r => r.method === 'session/prompt')
    const results = session.events.filter(e => e.type === 'tool/result')
    if (scenario === 'summary failure' || scenario === 'summary overflow') {
      assert.equal(pressure, 1, 'do not retry a failed summary at turn end')
      assert.equal(terminated, 1)
      const { error } = session.events.at(-1).data.reason
      if (scenario === 'summary overflow') assert.equal(error.code, 'CONTEXT_OVERFLOW')
      else assert.equal(error.status, 402)
      assert.match(error.message, /fixture\/digest/)
      assert.equal(prompts.length, 1)
      assert.equal(results.length, 1)
      assert.equal(agent.generation, 1)
      return
    }
    assert.equal(session.events.at(-1).data.reason.kind, scenario === 'unconfirmed stop' ? 'error' : scenario === 'cancel during summary' ? 'aborted' : 'completed', JSON.stringify(session.events.at(-1).data.reason))
    assert.equal(pressure, Number(success || ['unconfirmed stop', 'cancel during summary', 'no pressure'].includes(scenario)))
    assert.equal(terminated, Number(success || scenario === 'unconfirmed stop'))
    assert.equal(approvals, Number(scenario === 'rejected'))
    assert.equal(prompts.length, success ? 2 : 1)
    assert.equal(agent.generation, prompts.length)
    assert.equal(results.length, success ? 2 : 1)
    if (scenario === 'oversized') assert.equal(results[0].data.message.content[0].text.length, 150_001)
    if (scenario === 'unconfirmed stop') {
      assert.equal(agent.nativeContextDirty, true)
      assert.equal(session.events.filter(e => e.type === 'developer/message').length, 1)
    }
    if (scenario === 'rejected') assert.equal(launches[0].responses[0].result.outcome.optionId, 'deny')
    if (!success) return
    assert.equal(session.events.filter(e => e.type === 'turn/start').length, 1)
    assert.equal(session.events.filter(e => e.type === 'tool/call').length, 2)
    assert.equal(results[0].data.message.isError, true)
    assert.deepEqual(results[0].data.meta.agy.rawOutput, raw)
    const ref = results[1].data.message.content[1].attachment
    assert.ok(ref.attachmentId)
    const stored = await services.attachments.readImage(ref)
    const replay = prompts[1].params.prompt
    assert.equal(prompts[1].params.sessionId, 'new-session')
    assert.deepEqual(replay.filter(p => p.type === 'image'), [{ type: 'image', mimeType: ref.mediaType,
      data: Buffer.from(stored.data).toString('base64') }])
    assert.equal(replay.filter(p => p.text === 'full text').length, 1)
    assert.equal(replay.filter(p => p.text === JSON.stringify(raw)).length, 1)
    assert.ok(replay.some(p => p.text?.includes('"taskId":"other","status":"failed"')))
    assert.ok(replay.every(p => ['text', 'image'].includes(p.type)))
  })
}

test('native ACP turn publishes the user-facing artifact and returns the real plan consent', { timeout: 5000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-native-artifact-'))
  const nativeId = 'a4d26831-02b1-411a-be11-234005b12072'
  const path = join(dir, 'antigravity-cli', 'brain', nativeId)
  const markdown = '# User-facing plan\n\nEdit only the target file.'
  const session = makeFakeSession('native-artifact-test', dir)
  let answer
  const response = new Promise((resolve) => { answer = resolve })
  const { connect, launches } = createFakeAcpConnector({
    nativeId,
    onRespond: (_id, result) => answer(result),
    async onPrompt({ params, opts }) {
      assert.equal(opts.agent, undefined, 'native AGY is unmodified')
      assert.equal(params.prompt[0].text, 'Plan this change')
      mkdirSync(path, { recursive: true })
      writeFileSync(join(path, 'plan.md'), markdown)
      writeFileSync(join(path, 'plan.md.metadata.json'), '{"userFacing":true,"requestFeedback":true}')
      opts.onRequest({
        id: 'review',
        method: 'session/request_permission',
        params: {
          sessionId: nativeId,
          toolCall: { name: 'exit_plan_mode', toolCallId: 'review-plan', rawInput: { plan: markdown } },
          options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
        },
      })
      assert.deepEqual(await response, { outcome: { outcome: 'selected', optionId: 'allow' } })
      return { stopReason: 'end_turn' }
    },
  })
  const attachments = {
    async saveFile({ name, data }) {
      assert.equal(data.toString(), markdown)
      return { name }
    },
    fileHostPath: (ref) => '/attachments/' + ref.name,
  }
  const userQuestions = {
    async ask({ questions }) {
      assert.equal(questions[0].detail, markdown)
      assert.equal(questions[0].intent.kind, 'plan-review')
      return { answers: [{ id: questions[0].id, selected: ['Approve'] }] }
    },
  }
  const services = { attachments, userQuestions }
  const agent = new AgyAcpAgent({
    ctx: { get: (key) => services[key] },
    session,
    config: normalizeConfig({ acp: { geminiDir: dir, executable: '/nonexistent' } }),
    stateStore: new AgyStateStore(join(dir, 'sessions.json')),
    connect,
  })
  t.after(async () => {
    await agent.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  agent.send({ content: [{ type: 'text', text: 'Plan this change' }] })
  await agent.whenIdle()
  assert.equal(launches[0].responses.length, 1)
  const delivered = session.events.findIndex((event) => event.type === 'deliverables/presented')
  assert.ok(delivered > 0)
  assert.ok(delivered < session.events.findIndex((event) => event.type === 'turn/end'))
  assert.deepEqual(session.events[delivered].data.files, [{ path: '/attachments/plan.md' }])
})

test('native launch resolves the host sandbox and rejects stale or out-of-session approvals', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-host-permission-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const session = makeFakeSession('permission-host', dir)
  let hostMode = 'workspace-write'
  let asks = 0
  let makeLate = false
  const outcomes = []
  const services = {
    sandboxPolicy: { resolve({ session: selected }) {
      assert.equal(selected, session)
      return { mode: hostMode, workspaceRoot: dir, additionalWritableRoots: ['/extra'] }
    } },
    approval: {
      effectivePolicy: () => 'ask',
      async request({ toolName }) {
        asks++
        assert.equal(toolName, 'write_file')
        if (makeLate) agent._activeTurn = null
        return 'allowed-once'
      },
    },
  }
  const agent = new AgyAcpAgent({
    ctx: { get: (name) => services[name] }, session,
    config: normalizeConfig({ acp: { executable: '/nonexistent' } }),
    stateStore: new AgyStateStore(join(dir, 'state')),
  })
  assert.equal(agent._resolveLaunchPolicy().mode, 'workspace-write')
  assert.deepEqual(agent._resolveLaunchPolicy().sandbox.extraWritable, ['/extra'])
  hostMode = 'danger-full-access'
  assert.equal(agent._resolveLaunchPolicy().mode, 'workspace-write', 'combined full-filesystem + ask does not become no-ask')
  if (process.platform === 'win32') {
    const preview = new AgyAcpAgent({
      ctx: { get: name => services[name] }, session, presetId: 'agy-optimized-preview',
      config: normalizeConfig({ acp: { executable: 'mock-agy', geminiDir: dir } }),
      stateStore: new AgyStateStore(join(dir, 'preview-state')),
    })
    const mode = () => preview._buildOverlay(preview._resolveLaunchPolicy()).acpMcpServers[0].env
      .find(e => e.name === 'DSH_PERMISSION_MODE').value
    assert.equal(mode(), 'workspace-write')
    services.approval.effectivePolicy = () => 'never'
    assert.equal(mode(), 'danger-full-access')
    services.approval.effectivePolicy = () => 'ask'
    await preview.dispose()
  }
  hostMode = 'read-only'
  assert.throws(() => agent._resolveLaunchPolicy(), /requires a configured OS sandbox/)
  agent.nativeId = 'selected-native'
  agent.conn = { respond(_id, result) { outcomes.push(result.outcome) } }
  const event = {
    id: 1, method: 'session/request_permission',
    params: {
      sessionId: 'other-native', toolCall: { name: 'write_file' },
      options: [
        { optionId: 'once', kind: 'allow_once' },
        { optionId: 'always', kind: 'allow_always' },
        { optionId: 'no', kind: 'reject_once' },
      ],
    },
  }
  agent._activeTurn = {}
  await agent._handlePermissionRequest(event)
  assert.equal(asks, 0)
  event.params.sessionId = agent.nativeId
  makeLate = true
  await agent._handlePermissionRequest(event)
  assert.equal(asks, 1)
  assert.deepEqual(outcomes, [
    { outcome: 'selected', optionId: 'no' },
    { outcome: 'cancelled' },
  ])
})


test('an unavailable or incorrectly acknowledged native model never sends an ACP prompt', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-model-fence-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const selection = { provider: 'antigravity-acp', model: 'claude-sonnet-5-5' }
  for (const advertised of [false, true]) {
    const values = ['gemini-4-neon', ...(advertised ? [selection.model] : [])]
    const modelOptions = [{
      id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-neon',
      options: values.map(value => ({ value, name: value })),
    }]
    const { connect, launches } = createFakeAcpConnector({
      modelOptions, onSetConfig: () => ({ configOptions: modelOptions }),
    })
    const session = makeFakeSession('model-fence-' + advertised, dir)
    const agent = new AgyAcpAgent({
      ctx: {}, session, presetId: 'agy-native', stateStore: new AgyStateStore(join(dir, 'state')),
      config: normalizeConfig({ acp: { executable: '/nonexistent' } }), connect,
    })
    agent.model.select(selection)
    agent.send('bounded fixture message')
    await agent.whenIdle()
    const methods = launches[0].requests.map((request) => request.method)
    assert.equal(methods.includes('session/set_config_option'), advertised)
    assert.equal(methods.includes('session/prompt'), false)
    assert.equal(session.events.findLast((event) => event.type === 'turn/end').data.reason.kind, 'error')
    await agent.dispose()
  }
})

test('Preview routes only admitted generation, defers a switch through tool completion and rolls back a rejected candidate', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-orthogonal-'))
  const session = makeFakeSession('orthogonal', cwd)
  session.deriveMessages = () => session.events.flatMap(e => e.type === 'user/message' ? [e.data]
    : e.type === 'assistant/message' || e.type === 'tool/result' ? [e.data.message] : [])
  const native = { provider: 'antigravity-acp', model: 'gemini-4-neon' }
  const external = { provider: 'test', model: 'a', reasoningEffort: 'low' }
  const failure = { code: 'HTTP_402', status: 402, message: 'Rejected by second adapter' }
  const requests = []
  const llm = { async prepareCall(config) {
    return { config, context: { contextWindow: 64000 }, async *stream(req) {
      requests.push(req)
      if (config.model === 'b') return yield { type: 'finish', reason: { kind: 'error', failure } }
      yield { type: 'text-delta', index: 0, text: 'delivered' }
      yield { type: 'usage', usage: { inputTokens: 9, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } }
  const prompts = []
  const { connect, launches } = createFakeAcpConnector({ async onPrompt({ opts, params }) {
    const update = update => opts.onUpdate({ sessionId: params.sessionId, update })
    const text = params.prompt.map(p => p.text).join('\n')
    prompts.push(text)
    if (prompts.length === 1) {
      update({ sessionUpdate: 'tool_call', toolCallId: 'original', title: 'read_file', status: 'in_progress', rawInput: { Path: 'x' } })
      agent.model.select(external)
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'original', status: 'completed', rawOutput: 'retained-result' })
    }
    if (opts.appDataDir) {
      const { GOOGLE_GEMINI_BASE_URL: origin, GEMINI_API_KEY: key } = opts.extraEnv
      const post = (tools, secret = key, content = text) => fetch(origin + '/v1beta/models/carrier:streamGenerateContent?alt=sse', {
        method: 'POST', headers: { 'x-goog-api-key': secret, 'content-type': 'application/json' },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: '<System Prompt>\nYou are a software engineering assistant working with the user in a shared project.\n\n## Work from evidence\nCustom persona' }] },
          tools, contents: [{ role: 'user', parts: [{ text: `<USER_REQUEST>\n${content}\n</USER_REQUEST>` }] }] }),
      })
      const tools = [{ functionDeclarations: [{ name: 'read_file' }] }]
      assert.equal((await post(tools, 'other-worker')).status, 404)
      assert.equal((await post([])).status, 400)
      assert.equal((await post(tools, key, 'stale prompt')).status, 400)
      assert.equal((await post(tools, key, `quoted prompt: ${text}`)).status, 400)
      const response = await post(tools)
      if (response.ok) {
        assert.match(await response.text(), /delivered/)
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'delivered' } })
      }
    }
    return { stopReason: 'end_turn' }
  } })
  const store = new AgyStateStore(join(cwd, 'state'))
  const agent = new AgyAcpAgent({ ctx: { get: key => key === 'llm' ? llm : undefined }, session,
    presetId: 'agy-optimized-preview', stateStore: store, config: normalizeConfig({ acp: { executable: '/unused', geminiDir: cwd } }), connect })
  t.after(async () => {
    try { await agent.dispose() } finally {
      store.close()
      rmSync(cwd, { recursive: true, force: true })
    }
  })
  async function send(text) {
    agent.send(text)
    await agent.whenIdle()
    return session.events.findLast(e => e.type === 'turn/end').data.reason
  }
  assert.equal((await send('read once')).kind, 'completed')
  assert.equal(requests.length, 0)
  assert.equal((await send('remember it')).kind, 'completed')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].sessionId, session.id)
  assert.equal(requests[0].reasoningEffort, 'low')
  assert.match(requests[0].system, /Custom persona/)
  assert.match(JSON.stringify(requests[0].messages), /retained-result/)
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /agy2dsh-turn-/)
  assert.equal(session.events.findLast(e => e.type === 'assistant/message').data.usage.inputTokens, 9)
  const saved = agent.nativeId
  agent.model.select({ ...external, model: 'b' })
  assert.deepEqual(await send('fail'), { kind: 'error', error: failure })
  assert.equal(store.get(session.id).nativeId, saved)
  assert.equal(requests.length, 2)
  agent.model.select(native)
  assert.equal((await send('continue')).kind, 'completed')
  assert.match(prompts.at(-1), /delivered/)
  assert.equal(session.events.filter(e => e.type === 'tool/result').length, 1)
  assert.deepEqual(launches.map(l => l.agent), ['agy2dsh-optimized-preview-gemini', 'agy2dsh-optimized-preview',
    'agy2dsh-optimized-preview', 'agy2dsh-optimized-preview-gemini'])
  assert.ok(launches.every(l => l.permissionPreset === 'workspace-write'))
})

test('restore a missing AGY projection from DSH without replaying provider reasoning or executing the old tool', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-projection-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const session = makeFakeSession('restore', dir)
  const store = new AgyStateStore(join(dir, 'state'))
  store.set(session.id, { nativeId: 'gone' })
  session.deriveMessages = () => [
    { role: 'assistant', content: [{ type: 'reasoning', text: 'private' }, { type: 'tool-call', id: 'c1', name: 'edit', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'edit already done' }] },
  ]
  const { connect, launches } = createFakeAcpConnector({ missing: true })
  const agent = new AgyAcpAgent({ ctx: {}, session, connect, stateStore: store, presetId: 'agy-native',
    config: normalizeConfig({ acp: { executable: '/unused', geminiDir: dir } }) })
  t.after(() => agent.dispose())
  agent.send('continue')
  await agent.whenIdle()
  assert.equal(session.events.at(-1).data.reason.kind, 'completed')
  const prompts = launches.flatMap(l => l.requests.filter(r => r.method === 'session/prompt'))
  assert.equal(prompts.length, 1)
  const text = prompts[0].params.prompt.map(b => b.text).join('')
  assert.match(text, /edit already done.*<\/conversation-checkpoint>continue/)
  assert.doesNotMatch(text, /private|<thinking>/)
  assert.notEqual(store.get(session.id).nativeId, 'gone')
})

test('Preview keeps its MCP process while a background job still has unread output', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-preview-jobs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const session = makeFakeSession('jobs', dir)
  session.deriveMessages = () => []
  const llm = { prepareCall: async config => ({ config }) }
  const { connect, launches } = createFakeAcpConnector()
  const agent = new AgyAcpAgent({ ctx: { get: key => key === 'llm' ? llm : undefined }, session, connect,
    stateStore: new AgyStateStore(join(dir, 'state')), presetId: 'agy-optimized-preview',
    config: normalizeConfig({ acp: { executable: '/unused', geminiDir: dir } }) })
  t.after(() => agent.dispose())
  const selected = agent.model.current()
  agent.send('start')
  await agent.whenIdle()
  const result = (name, data) => agent._appendToolResult({ turn: 1, step: 1 }, { name, callId: name, text: JSON.stringify(data) })
  await result('mcp_e2_bash', { status: 'running', jobId: 'job-1' })
  agent.model.select({ provider: 'other', model: 'flash' })
  agent.send('change')
  await agent.whenIdle()
  assert.match(session.events.at(-1).data.reason.error.message, /job_output/)
  assert.equal(launches[0].closed, false)
  agent.model.select(selected)
  agent.send('collect')
  await agent.whenIdle()
  assert.equal(session.events.at(-1).data.reason.kind, 'completed')
  await result('mcp_e2_job_output', { running: false, id: 'job-1', exitCode: 0, output: 'finished' })
  assert.equal(agent._nativeHasRunningTasks(), false)
  assert.equal(launches.length, 1)
})
