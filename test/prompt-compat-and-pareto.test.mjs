import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DSH_HARNESS_IDENTITY_OPENER,
  stripDshHarnessIdentity,
  stripDshHarnessIdentityBlocks,
} from '../src/dsh-native/prompt-compat.mjs'
import {
  applyProgressiveDisclosure,
  buildMcpToolEagerness,
  createProgressiveDisclosureController,
  isDeferredInMode,
} from '../src/dsh-native/progressive-tools.mjs'
import { applyAtomicEdits, normalizeEditArgs } from '../src/dsh-native/pi-edit-tool.mjs'
import { resolveHarnessAcpOverlay } from '../src/dsh-native/agent-bundle.mjs'
import { createMcpToolServer } from '../src/dsh-native/mcp-host.mjs'
import { resolveHostShell, withShellTool } from '../src/dsh-native/host-shell.mjs'
import { FROZEN_E2_MCP_TOOLS } from '../src/e2/frozen-e2.mjs'
import { DSH_NATIVE_MODES } from '../src/harness-groups.mjs'

test('bundle keeps harness-dev-context enabled for non-AGY sessions while stripping it at the AGY boundary', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.doesNotMatch(patch, /- id: harness-dev-context\n  disabled: true\n/)
})

test('stripDshHarnessIdentity removes ONLY exact leading DeepSeek Harness opener with no replacement', () => {
  const original = `${DSH_HARNESS_IDENTITY_OPENER}\n\nYou are a coding agent powered by the gemini-4-neon model.\nKeep every other line verbatim.`
  const res = stripDshHarnessIdentity(original)
  assert.equal(res.removed, true)
  assert.equal(
    res.text,
    'You are a coding agent powered by the gemini-4-neon model.\nKeep every other line verbatim.',
  )
  assert.ok(!res.text.includes('DeepSeek Harness'))

  // Mid-prompt occurrence or different text is untouched
  const other = 'Intro line.\nYou are an AI agent powered by DeepSeek Harness.\nTail.'
  const untouched = stripDshHarnessIdentity(other)
  assert.equal(untouched.removed, false)
  assert.equal(untouched.text, other)

  // Block array helper drops empty opener block without injecting replacement
  const blocks = stripDshHarnessIdentityBlocks([
    { type: 'text', text: DSH_HARNESS_IDENTITY_OPENER },
    { type: 'text', text: 'Second section stays verbatim.' },
  ])
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].text, 'Second section stays verbatim.')
})

test('scoped optimizations preserve upstream mode differences across all 4 DSH Native modes', () => {
  const byId = Object.fromEntries(DSH_NATIVE_MODES.map((m) => [m.id, m]))
  assert.equal(byId.standard.optimizations.piEditPort, true)
  assert.equal(byId.standard.optimizations.progressiveToolDisclosure, true)
  assert.equal('removeObservationTax' in byId.standard.optimizations, false)

  assert.equal(byId.ptc.optimizations.piEditPort, true)
  assert.equal(byId.ptc.optimizations.progressiveToolDisclosure, false)

  // Minimal disables tool-fs edit upstream -> Pi edit is NOT forced into Minimal
  assert.equal(byId.minimal.optimizations.piEditPort, false)
  assert.equal(byId.minimal.optimizations.progressiveToolDisclosure, false)
  assert.equal(byId.minimal.usesPersistentShell, true)

  assert.equal(byId.cordis.optimizations.piEditPort, true)
  assert.equal(byId.cordis.optimizations.progressiveToolDisclosure, false)
  assert.equal(byId.cordis.usesCreatorTools, true)
})

test('progressive tool disclosure applies ONLY to Standard mode and reveals tools on demand', () => {
  assert.equal(isDeferredInMode('standard', 'read'), false)
  assert.equal(isDeferredInMode('standard', 'edit'), false)
  assert.equal(isDeferredInMode('standard', 'bash'), false)
  assert.equal(isDeferredInMode('standard', 'web_search'), true)
  assert.equal(isDeferredInMode('standard', 'subagent'), true)
  assert.equal(isDeferredInMode('standard', 'schedule_create'), true)

  // Non-Standard modes NEVER defer tools
  assert.equal(isDeferredInMode('ptc', 'web_search'), false)
  assert.equal(isDeferredInMode('minimal', 'persistent_bash'), false)
  assert.equal(isDeferredInMode('cordis', 'cordis_inspect'), false)
  assert.equal(isDeferredInMode('cordis', 'web_search'), false)

  const schemas = [
    { name: 'read', description: 'Read file', parameters: {} },
    { name: 'web_search', description: 'Search the web', parameters: {} },
    { name: 'subagent', description: 'Spawn subagent', parameters: {} },
  ]
  const stdProjected = applyProgressiveDisclosure('standard', schemas)
  assert.equal(stdProjected.find((s) => s.name === 'read').deferLoading, undefined)
  assert.equal(stdProjected.find((s) => s.name === 'web_search').deferLoading, true)

  const cordisProjected = applyProgressiveDisclosure('cordis', schemas)
  assert.equal(cordisProjected.find((s) => s.name === 'web_search').deferLoading, undefined)

  const ctrl = createProgressiveDisclosureController('standard', schemas)
  assert.equal(ctrl.isDeferred('web_search'), true)
  const found = ctrl.discover('web')
  assert.equal(found.length, 1)
  assert.equal(found[0].name, 'web_search')
  assert.equal(ctrl.isDeferred('web_search'), false)

  const stdEager = buildMcpToolEagerness('standard', ['read', 'edit', 'web_search'])
  assert.deepEqual(stdEager, {
    read: { eager: true },
    edit: { eager: true },
    web_search: { eager: false },
  })
  const ptcEager = buildMcpToolEagerness('ptc', ['run_code', 'web_search'])
  assert.deepEqual(ptcEager, {
    run_code: { eager: true },
    web_search: { eager: true },
  })
})

test('Pi edit[] port applies batch edits atomically with CRLF/BOM preservation and rejects conflicts', () => {
  const original = '\uFEFFline1\r\nalpha = 1\r\nbeta = 2\r\n'
  const res = applyAtomicEdits(original, [
    { oldText: 'alpha = 1', newText: 'alpha = 10' },
    { oldText: 'beta = 2', newText: 'beta = 20' },
  ])
  assert.equal(res.operationsApplied, 2)
  assert.equal(res.content, '\uFEFFline1\r\nalpha = 10\r\nbeta = 20\r\n')

  assert.throws(() => normalizeEditArgs({}), /at least one replacement/i)
  assert.throws(() => applyAtomicEdits('a\nb\n', [{ oldText: 'missing', newText: 'x' }]))
})

test('the hosted shell dialect selects the AGY shell tool, not the platform', async () => {
  assert.deepEqual(withShellTool(FROZEN_E2_MCP_TOOLS, 'pwsh'), ['edit', 'write', 'pwsh', 'job_list', 'job_output', 'job_kill'])
  assert.deepEqual(withShellTool(FROZEN_E2_MCP_TOOLS, 'bash'), ['edit', 'write', 'bash', 'job_list', 'job_output', 'job_kill'])
  assert.deepEqual(resolveHostShell({ get: () => ({ program: { dialect: 'pwsh', executable: 'C:\\Tools\\pwsh.exe' } }) }),
    { dialect: 'pwsh', executable: 'C:\\Tools\\pwsh.exe', source: 'host' })
  assert.deepEqual(resolveHostShell({ get: () => undefined }), {
    dialect: process.platform === 'win32' ? 'pwsh' : 'bash', executable: undefined, source: 'platform-fallback',
  })

  process.env.AGY2DSH_SHELL_DIALECT = 'pwsh'
  try {
    const srv = createMcpToolServer({ mode: 'optimized', workspace: process.cwd(), permissionMode: 'workspace-write' })
    const names = (await srv.handleRequest({ method: 'tools/list' })).tools.map(t => t.name)
    assert.deepEqual(names, withShellTool(FROZEN_E2_MCP_TOOLS, 'pwsh'))
    assert.ok(!names.includes('bash'))
    if (process.platform === 'win32') {
      const res = await srv.handleRequest({ method: 'tools/call', id: 1, params: { name: 'pwsh',
        arguments: { command: 'Get-Location', description: 'Check the workspace' } } })
      assert.notEqual(res.isError, true)
    }
  } finally {
    delete process.env.AGY2DSH_SHELL_DIALECT
  }
})

if (process.platform === 'win32' && process.env.DSH_INSTALL_DIR) {
  test('Windows Optimized runs pwsh through DSH under the default workspace-write policy', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'agy2dsh pwsh 中文-'))
    const overlay = resolveHarnessAcpOverlay('agy-optimized-preview', { cwd: dir })
    const [spec] = overlay.acpMcpServers
    assert.equal(spec.args[2], 'optimized')
    const env = Object.fromEntries(spec.env.map(e => [e.name, e.value]))
    assert.equal(env.DSH_PERMISSION_MODE, 'workspace-write')
    assert.equal(env.AGY2DSH_SHELL_DIALECT, 'pwsh')
    const restore = process.env.AGY2DSH_HOST_ENTRY
    process.env.AGY2DSH_HOST_ENTRY = env.AGY2DSH_HOST_ENTRY
    const server = createMcpToolServer({ mode: spec.args[2], workspace: dir, permissionMode: env.DSH_PERMISSION_MODE })
    t.after(async () => {
      if (restore === undefined) delete process.env.AGY2DSH_HOST_ENTRY
      else process.env.AGY2DSH_HOST_ENTRY = restore
      await server.close()
      rmSync(dir, { recursive: true, force: true })
    })
    const call = async (name, args) => {
      const res = await server.handleRequest({ method: 'tools/call', id: 1, params: { name, arguments: args } })
      assert.ok(!res.isError, res.content[0].text)
      return res.content[0].text
    }

    // Write/read inside the workspace, including a space and Chinese path.
    await call('pwsh', { command: "New-Item -ItemType Directory -Force -Path 'sub dir' | Out-Null",
      description: 'Create a directory with a space' })
    await call('write', { path: 'sub dir/样例 文件.txt', content: '第一行' })
    // Windows PowerShell 5.1 decodes an unprefixed UTF-8 file with the ANSI
    // code page, so the read states its encoding explicitly.
    assert.equal(await call('pwsh', { command: "Get-Content -LiteralPath 'sub dir/样例 文件.txt' -Raw -Encoding utf8",
      description: 'Read the sample file' }), 'exit_code=0\n第一行')
    await call('pwsh', { command: "Set-Content -LiteralPath 'sub dir/样例 输出.txt' -Value '中文输出' -Encoding utf8",
      description: 'Write a file with PowerShell' })
    assert.equal(await call('pwsh', { command: "Get-Content -LiteralPath 'sub dir/样例 输出.txt' -Raw -Encoding utf8",
      description: 'Read the written file' }), 'exit_code=0\n中文输出')

    // Exit code and stderr survive.
    const failed = await call('pwsh', {
      command: "[Console]::Error.WriteLine('boom'); Write-Output 'before'; exit 17",
      description: 'Check exit status and streams',
    })
    assert.match(failed, /^exit_code=17\n/)
    assert.match(failed, /before/)
    assert.match(failed, /boom/)

    // Foreground cancellation through notifications/cancelled.
    const pending = server.handleRequest({ method: 'tools/call', id: 7, params: { name: 'pwsh', arguments: {
      command: 'Start-Sleep -Seconds 60; Write-Output finished', description: 'Wait so the call can be cancelled' } } })
    await new Promise(r => setTimeout(r, 1500))
    await server.handleRequest({ method: 'notifications/cancelled', params: { requestId: 7 } })
    const cancelled = await pending
    assert.notEqual(cancelled.isError, true, JSON.stringify(cancelled))
    assert.match(cancelled.content[0].text, /cancelled/)

    // Background job listing and kill.
    const { jobId } = JSON.parse(await call('pwsh', { command: 'Start-Sleep -Seconds 30; Write-Output done',
      description: 'Run a background wait', run_in_background: true }))
    assert.equal(JSON.parse(await call('job_list', {}))[0].id, jobId)
    await call('job_kill', { jobId })
    assert.equal(JSON.parse(await call('job_output', { jobId })).running, false)
  })
}

test('MCP host executes Pi edit[] and write with zero observation tax (no prior read required)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh MCP 中文-'))
  try {
    const target = join(dir, 'sample.txt')
    writeFileSync(target, 'foo = 1\nbar = 2\n', 'utf8')

    const srv = createMcpToolServer({ mode: 'dsh-standard', workspace: dir, permissionMode: 'workspace-write' })
    const listRes = await srv.handleRequest({ method: 'tools/list' })
    const names = listRes.tools.map((t) => t.name)
    assert.ok(names.includes('edit'))
    assert.ok(names.includes('discover_tools'))

    // Edit directly without calling read first -> succeeds (no observation tax!)
    const editRes = await srv.handleRequest({
      method: 'tools/call',
      params: {
        name: 'edit',
        arguments: {
          path: 'sample.txt',
          edits: [
            { oldText: 'foo = 1', newText: 'foo = 100' },
            { oldText: 'bar = 2', newText: 'bar = 200' },
          ],
        },
      },
    })
    assert.notEqual(editRes.isError, true)
    assert.equal(readFileSync(target, 'utf8'), 'foo = 100\nbar = 200\n')
    const outside = await srv.handleRequest({ method: 'tools/call', params: {
      name: 'edit', arguments: { path: join('..', 'outside.txt'), edits: [{ oldText: 'x', newText: 'y' }] },
    } })
    assert.equal(outside.isError, true)
    assert.match(outside.content[0].text, /escapes workspace/)

    const [server] = resolveHarnessAcpOverlay('agy-optimized-preview', { cwd: dir }).acpMcpServers
    const init = execFileSync(server.command, server.args, {
      cwd: dir, encoding: 'utf8', timeout: 5000,
      input: JSON.stringify({ jsonrpc: '2.0', method: 'initialize', params: {}, id: 1 }) + '\r\n',
    })
    assert.ok(JSON.parse(init).result.capabilities.tools)
    if (process.platform === 'win32') {
      const shell = createMcpToolServer({ mode: 'e2', workspace: dir })
      const result = await shell.handleRequest({ method: 'tools/call', params: {
        name: 'bash', arguments: { command: 'echo test', description: 'Check shell availability' },
      } })
      assert.equal(result.isError, true)
      assert.match(result.content[0].text, /requires \/bin\/bash/)
      const preview = createMcpToolServer({ mode: 'optimized', workspace: dir, permissionMode: 'read-only' })
      const blocked = await preview.handleRequest({ method: 'tools/call', params: {
        name: 'pwsh', arguments: { command: 'Get-Location', description: 'Check read-only behavior' },
      } })
      assert.equal(blocked.isError, true)
      assert.match(blocked.content[0].text, /blocked in read-only/)
      const previewTools = preview.tools.map(t => t.name)
      assert.ok(previewTools.includes('pwsh'))
      assert.ok(!previewTools.includes('bash'))
      assert.deepEqual(previewTools.slice().sort(), withShellTool(FROZEN_E2_MCP_TOOLS, 'pwsh').sort())
    }

    // AGY Native overlay returns null (no MCP override)
    assert.equal(resolveHarnessAcpOverlay('agy-native', { cwd: dir }), null)

    // E2 overlay keeps read_file native and exposes 6 MCP tools
    const e2 = resolveHarnessAcpOverlay('agy-optimized-e2', { cwd: dir })
    assert.equal(e2.experimental, true)
    assert.equal(e2.agentName, 'agy2dsh-e2')
    assert.deepEqual(e2.mcpTools, ['edit', 'write', 'bash', 'job_list', 'job_output', 'job_kill'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
