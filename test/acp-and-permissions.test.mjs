import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agyAcpArgs, buildBwrapArgs, permissionCatalog } from '../src/acp/agy-sandbox.mjs'
import { invocationPipePath, openInvocationHooks } from '../src/acp/invocation-hooks.mjs'
import { createAgyLlmAdapter } from '../src/dsh-plugin/llm-provider.mjs'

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

test('agyAcpArgs maps DSH permission presets accurately without silent escalation', () => {
  const ws = agyAcpArgs({ permissionPreset: 'workspace-write' })
  assert.ok(ws.includes('--sandbox'))
  assert.ok(!ws.includes('--dangerously-skip-permissions'))

  const full = agyAcpArgs({ permissionPreset: 'danger-full-access' })
  assert.ok(full.includes('--dangerously-skip-permissions'))
  assert.ok(!full.includes('--sandbox'))

  const withAgent = agyAcpArgs({ permissionPreset: 'workspace-write', agent: 'agy2dsh-bridge' })
  assert.deepEqual(withAgent.slice(withAgent.indexOf('--agent'), withAgent.indexOf('--agent') + 2), ['--agent', 'agy2dsh-bridge'])

  assert.deepEqual(permissionCatalog({ enabled: false }).map((p) => p.id), ['workspace-write', 'danger-full-access'])
  assert.deepEqual(permissionCatalog({ enabled: true }).map((p) => p.id), ['read-only', 'workspace-write', 'danger-full-access'])
})

test('buildBwrapArgs enforces read-only vs workspace-write mounts and rejects danger-full-access', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-bwrap-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const geminiDir = join(dir, 'gemini')
  const cwd = join(dir, 'workspace')
  mkdirSync(geminiDir, { recursive: true })
  mkdirSync(cwd, { recursive: true })

  const ro = buildBwrapArgs({
    executable: '/usr/bin/agy',
    acpArgs: ['acp', '--stdio', '--sandbox'],
    cwd,
    geminiDir,
    permissionPreset: 'read-only',
  })
  assert.ok(ro.includes('--ro-bind'))
  const roIdx = ro.lastIndexOf(cwd)
  assert.equal(ro[roIdx - 2], '--ro-bind')

  const ww = buildBwrapArgs({
    executable: '/usr/bin/agy',
    acpArgs: ['acp', '--stdio', '--sandbox'],
    cwd,
    geminiDir,
    permissionPreset: 'workspace-write',
  })
  const wwIdx = ww.lastIndexOf(cwd)
  assert.equal(ww[wwIdx - 2], '--bind')

  assert.throws(() => buildBwrapArgs({
    executable: '/usr/bin/agy',
    acpArgs: ['acp', '--stdio'],
    cwd,
    geminiDir,
    permissionPreset: 'danger-full-access',
  }), /agy-sandbox-invalid-preset/)
})

test('read-only bridge cannot start an unconfined worker with external isolation disabled', async () => {
  const { startDefaultBridgeTransport } = await import('../src/acp/agy-bridge-host.mjs')
  let touched = false
  await assert.rejects(startDefaultBridgeTransport({
    permissionPreset: 'read-only',
    sandbox: { enabled: false },
    prepareWorker: () => { touched = true },
    connect: () => { touched = true },
  }), { code: 'agy-sandbox-unavailable' })
  assert.equal(touched, false)
})

test('LlmAdapter forwards configured permission preset, sandbox, and nativeInvocationHooks to bridge transport', async () => {
  const captured = []
  const adapter = createAgyLlmAdapter(
    {
      acp: { nativeInvocationHooks: true },
      permission: { defaultPreset: 'workspace-write', sandbox: { enabled: true, extraWritable: ['/tmp'] } },
    },
    {
      enableLiveProbe: false,
      startTransport: async (opts) => {
        captured.push(opts)
        throw new Error('fixture-stop')
      },
    },
  )
  try {
    for await (const _chunk of adapter.stream({
      sessionId: 'sess-perm-1',
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) { /* drain */ }
  } finally {
    await adapter.disposeAll()
  }
  assert.equal(captured.length, 1)
  assert.equal(captured[0].permissionPreset, 'workspace-write')
  assert.deepEqual(captured[0].sandbox, { enabled: true, executable: undefined, extraWritable: ['/tmp'] })
  assert.equal(captured[0].nativeInvocationHooks, true)
})
