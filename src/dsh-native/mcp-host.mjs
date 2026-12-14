#!/usr/bin/env node
/**
 * Model-free MCP stdio tool server for agy2dsh DSH Native modes and Frozen E2.
 *
 * Serves:
 *   - `e2`: Frozen Experimental E2 tools (`edit` via vendored Pi edit matching
 *     core + atomic write, `write`, `bash`, `job_list`, `job_output`, `job_kill`).
 *     Native AGY `read_file` stays on AGY side.
 *   - `dsh-standard` / `dsh-ptc` / `dsh-minimal` / `dsh-cordis`:
 *     DSH Native tool surface with Pi `edits[]` (on standard/ptc/cordis; NOT minimal),
 *     no observation tax, and Standard-only `discover_tools` progressive disclosure.
 *
 * Windows `optimized` uses the host's DSH PowerShell executor. JSON-RPC 2.0 MCP over stdio
 * (newline-delimited JSON, MCP protocolVersion 2024-11-05 / 2025-03-26).
 */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, readdir, stat } from 'node:fs/promises'
import { isAbsolute, resolve as resolvePath, sep } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { applyAtomicEdits, normalizeEditArgs } from './pi-edit-tool.mjs'
import { atomicWriteText, withFileMutationQueue } from './utils.mjs'
import { createProgressiveDisclosureController } from './progressive-tools.mjs'
import { DSH_NATIVE_TOOL_ROSTERS } from './agent-bundle.mjs'
import { openWindowsPwsh } from './windows-pwsh.mjs'
import { SHELL_DIALECTS, resolveHostShell, shellToolName, withShellTool } from './host-shell.mjs'
import { FROZEN_E2_MCP_TOOLS } from '../e2/frozen-e2.mjs'

function parseCli(argv) {
  let mode = process.env.AGY2DSH_MODE || 'e2'
  let workspace = process.env.AGY2DSH_WORKSPACE || process.cwd()
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--mode' && argv[i + 1]) mode = argv[++i]
    else if (argv[i] === '--workspace' && argv[i + 1]) workspace = argv[++i]
  }
  return { mode, workspace: resolvePath(workspace) }
}

function resolveInWorkspace(workspace, targetPath, permissionMode) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error('path must be a non-empty string')
  }
  const abs = isAbsolute(targetPath) ? resolvePath(targetPath) : resolvePath(workspace, targetPath)
  if (permissionMode === 'read-only') {
    throw new Error(`write denied in read-only permission mode: ${abs}`)
  }
  if (permissionMode === 'workspace-write') {
    if (abs !== workspace && !abs.startsWith(workspace + sep)) {
      throw new Error(`path escapes workspace in workspace-write mode: ${abs}`)
    }
  }
  return abs
}

export function createMcpToolServer({ mode, workspace, permissionMode = process.env.DSH_PERMISSION_MODE || 'workspace-write' }) {
  const jobs = new Map()
  let nextJobId = 1
  const hostShell = resolveHostShell()
  const dialect = SHELL_DIALECTS.includes(process.env.AGY2DSH_SHELL_DIALECT)
    ? process.env.AGY2DSH_SHELL_DIALECT
    : hostShell.dialect
  const shellExecutable = process.env.AGY2DSH_SHELL_EXECUTABLE || hostShell.executable
  const pwshMode = mode === 'optimized' && dialect === 'pwsh'
  const pending = new Map()
  let shell
  const dshMode = mode.startsWith('dsh-') ? mode.slice(4) : null
  const allowedSet = new Set(mode === 'optimized' ? withShellTool(FROZEN_E2_MCP_TOOLS, dialect)
    : mode === 'e2' ? FROZEN_E2_MCP_TOOLS
      : (DSH_NATIVE_TOOL_ROSTERS[dshMode] ?? DSH_NATIVE_TOOL_ROSTERS.standard))

  const allToolDefs = [
    {
      name: 'read',
      description: 'Read a text file from the workspace with optional 1-based offset and limit.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Path to the file to read.' },
          offset: { type: 'integer', minimum: 1, description: '1-based start line.' },
          limit: { type: 'integer', minimum: 1, description: 'Maximum lines to return.' },
        },
      },
      async handler(args) {
        const abs = isAbsolute(args.path) ? resolvePath(args.path) : resolvePath(workspace, args.path)
        const raw = await readFile(abs, 'utf8')
        const lines = raw.split(/\r?\n/)
        const start = Math.max(0, (Number(args.offset) || 1) - 1)
        const end = args.limit ? start + Number(args.limit) : lines.length
        return lines.slice(start, end).map((line, i) => `${start + i + 1}: ${line}`).join('\n')
      },
    },
    {
      name: 'edit',
      description: 'Edit a file by replacing exact text. For multiple edits to the same file, pass all replacements in one `edits[]` call (Pi edits[] semantics: exact-then-fuzzy matching, BOM/CRLF preservation, atomic write, zero observation tax).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'edits'],
        properties: {
          path: { type: 'string', description: 'Path to the file to edit.' },
          edits: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['oldText', 'newText'],
              properties: {
                oldText: { type: 'string', description: 'Exact text to find and replace.' },
                newText: { type: 'string', description: 'Replacement text.' },
              },
            },
          },
        },
      },
      async handler(args) {
        const abs = resolveInWorkspace(workspace, args.path, permissionMode)
        const { edits } = normalizeEditArgs(args)
        return await withFileMutationQueue(abs, async () => {
          const original = await readFile(abs, 'utf8')
          const applied = applyAtomicEdits(original, edits, 32, args.path)
          await atomicWriteText(abs, applied.content)
          return `Successfully replaced ${applied.operationsApplied} block(s) in ${args.path}.`
        })
      },
    },
    {
      name: 'write',
      description: 'Create or overwrite a file atomically (zero observation tax).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'content'],
        properties: {
          path: { type: 'string', description: 'Path to write.' },
          content: { type: 'string', description: 'Full UTF-8 file content.' },
        },
      },
      async handler(args) {
        const abs = resolveInWorkspace(workspace, args.path, permissionMode)
        if (typeof args.content !== 'string') throw new Error('content must be a string')
        return await withFileMutationQueue(abs, async () => {
          await atomicWriteText(abs, args.content)
          return `Wrote ${args.content.length} chars to ${args.path}.`
        })
      },
    },
    {
      name: 'bash',
      description: 'Run a shell command in the workspace.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['command', 'description'],
        properties: {
          command: { type: 'string', description: 'Shell command to run.' },
          description: { type: 'string', description: 'Brief description of the command.' },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000 },
          background: { type: 'boolean' },
        },
      },
      async handler(args, signal) {
        if (permissionMode === 'read-only') {
          throw new Error('bash execution blocked in read-only mode')
        }
        const timeoutMs = Number(args.timeoutMs) || 60_000
        // The host's own executor identity decides which shell this is.
        if (dialect !== 'bash') throw new Error(mode === 'e2'
          ? 'This tool requires /bin/bash on a Unix host'
          : 'bash tool unavailable: the host serves the pwsh dialect')
        const child = spawn(shellExecutable || '/bin/bash', ['-lc', String(args.command)], {
          cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'],
        })
        await once(child, 'spawn')
        if (args.background === true) {
          const id = `job-${nextJobId++}`
          const state = { id, command: String(args.command), pid: child.pid, running: true, exitCode: null, output: '', child }
          const append = (chunk) => { state.output = (state.output + chunk.toString('utf8')).slice(-65536) }
          child.stdout.on('data', append)
          child.stderr.on('data', append)
          child.on('close', (code) => { state.running = false; state.exitCode = code })
          jobs.set(id, state)
          return JSON.stringify({ jobId: id, pid: child.pid, status: 'running' })
        }
        return await new Promise((resolve) => {
          let out = ''
          const append = (chunk) => { out = (out + chunk.toString('utf8')).slice(-131072) }
          child.stdout.on('data', append)
          child.stderr.on('data', append)
          const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs)
          timer.unref()
          child.on('close', (code) => {
            clearTimeout(timer)
            resolve(`exit_code=${code ?? -1}\n${out}`.trim())
          })
        })
      },
    },
    {
      name: 'pwsh',
      description: 'Execute a PowerShell command (`pwsh -Command`) in the workspace and return its stdout/stderr. '
        + 'Paths use native Windows form (`C:\\...`); read environment variables with `$env:NAME`. '
        + 'Each call runs in a fresh process; provide `description` before `command`. '
        + 'A force-killed command settles as exit code 1 without a signal marker, so treat it as an interruption, not a command failure. '
        + 'Long output is truncated to its tail.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['command', 'description'],
        properties: {
          command: { type: 'string', description: 'The PowerShell command to execute.' },
          description: { type: 'string', description: 'Clear, concise description of what this command does in active voice, 5-10 words.' },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000 },
          run_in_background: { type: 'boolean', description: 'Run in the background and return a job id immediately (collect with job_output, stop with job_kill). No timeout applies.' },
        },
      },
      async handler(args, signal) {
        if (!pwshMode) throw new Error('pwsh tool unavailable: the host does not serve the pwsh dialect')
        if (permissionMode === 'read-only') {
          throw new Error('pwsh execution blocked in read-only mode')
        }
        const command = String(args.command)
        const background = args.run_in_background === true
        const timeoutMs = Number(args.timeoutMs) || 60_000
        shell ??= openWindowsPwsh(workspace, permissionMode, shellExecutable)
        const runtime = await shell
        signal?.throwIfAborted()
        const execution = await runtime.execute({ command, timeoutMs, signal, onExpiry: background ? 'none' : 'kill' })
        if (background) {
          const id = `job-${nextJobId++}`
          const job = { id, command, running: true, exitCode: null, output: '', execution }
          jobs.set(id, job)
          execution.done.then(() => { job.running = false; job.exitCode = execution.exitCode })
          return JSON.stringify({ jobId: id, status: 'running' })
        }
        const result = await execution.result()
        const reason = result.timedOut ? 'timed out' : result.aborted ? 'cancelled' : ''
        const output = execution.readOutput().delta
        return [`exit_code=${reason ? -1 : result.exitCode ?? -1}`, reason, output].filter(Boolean).join('\n').trim()
      },
    },
    {
      name: 'persistent_bash',
      description: 'Run commands in a bash shell (DSH Minimal mode shell surface).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['command'],
        properties: {
          command: { type: 'string', description: 'Shell command to execute.' },
        },
      },
      async handler(args) {
        const bashTool = allToolDefs.find((t) => t.name === 'bash')
        return bashTool.handler({ command: args.command, description: 'minimal shell command' })
      },
    },
    {
      name: 'job_list',
      description: 'List background jobs.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      async handler() {
        return JSON.stringify([...jobs.values()].map(({ id, command, pid, running, exitCode }) => ({ id, command, pid, running, exitCode })))
      },
    },
    {
      name: 'job_output',
      description: 'Read buffered output from a background job.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['jobId'],
        properties: { jobId: { type: 'string' } },
      },
      async handler(args) {
        const job = jobs.get(args.jobId)
        if (!job) throw new Error(`unknown jobId: ${args.jobId}`)
        if (job.execution) job.output = (job.output + job.execution.readOutput().delta).slice(-65536)
        return JSON.stringify({ id: job.id, running: job.running, exitCode: job.exitCode, output: job.output })
      },
    },
    {
      name: 'job_kill',
      description: 'Terminate a background job.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['jobId'],
        properties: { jobId: { type: 'string' } },
      },
      async handler(args) {
        const job = jobs.get(args.jobId)
        if (!job) throw new Error(`unknown jobId: ${args.jobId}`)
        if (job.execution) {
          const killed = job.execution.kill()
          await job.execution.done
          return killed ? `Stopped ${job.id}.` : `${job.id} already finished.`
        }
        job.child.kill('SIGTERM')
        return `Sent SIGTERM to ${job.id}.`
      },
    },
    {
      name: 'glob',
      description: 'List entries under a workspace directory.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { path: { type: 'string' } },
      },
      async handler(args) {
        const dir = args?.path ? (isAbsolute(args.path) ? args.path : resolvePath(workspace, args.path)) : workspace
        const entries = await readdir(dir)
        const detailed = []
        for (const entry of entries.slice(0, 200)) {
          const st = await stat(resolvePath(dir, entry)).catch(() => null)
          detailed.push(st?.isDirectory() ? `${entry}/` : entry)
        }
        return detailed.join('\n')
      },
    },
  ]

  const activeDefs = allToolDefs.filter((t) => allowedSet.has(t.name))
  const progressive = dshMode === 'standard'
    ? createProgressiveDisclosureController('standard', activeDefs.map((d) => ({ name: d.name, description: d.description, parameters: d.inputSchema })))
    : null

  if (dshMode === 'standard') {
    activeDefs.push({
      name: 'discover_tools',
      description: 'Reveal deferred Standard-mode tools on demand.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { query: { type: 'string' } },
      },
      async handler(args) {
        return JSON.stringify(progressive.discover(args?.query ?? ''), null, 2)
      },
    })
  }

  const byName = new Map(activeDefs.map((t) => [t.name, t]))

  async function handleRequest(msg) {
    if (pwshMode && msg.method === 'notifications/cancelled') {
      pending.get(msg.params?.requestId)?.abort()
      return
    }
    if (msg.method === 'initialize') {
      return {
        protocolVersion: msg.params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: `agy2dsh-${mode}`, version: '0.1.0' },
      }
    }
    if (msg.method === 'tools/list') {
      return {
        tools: activeDefs.map(({ name, description, inputSchema }) => ({ name, description, inputSchema,
          ...(mode === 'optimized' ? { _meta: { 'antigravity/alwaysLoad': true } } : {}),
        })),
      }
    }
    if (msg.method === 'tools/call') {
      const tool = byName.get(msg.params?.name)
      if (!tool) {
        return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${msg.params?.name}` }] }
      }
      const controller = pwshMode && tool.name === 'pwsh' ? new AbortController() : null
      if (controller) pending.set(msg.id, controller)
      try {
        const text = await tool.handler(msg.params?.arguments ?? {}, controller?.signal)
        return { content: [{ type: 'text', text: String(text) }] }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err?.message ?? String(err) }] }
      } finally {
        if (controller) pending.delete(msg.id)
      }
    }
    if (msg.method === 'notifications/initialized') return undefined
    throw Object.assign(new Error(`Method not found: ${msg.method}`), { code: -32601 })
  }

  async function close() {
    for (const controller of pending.values()) controller.abort()
    const runtime = await shell?.catch(() => null)
    await runtime?.close()
  }
  return { handleRequest, tools: activeDefs, progressive, close, shellName: shellToolName(dialect) }
}

if (import.meta.main) {
  const { mode, workspace } = parseCli(process.argv.slice(2))
  const server = createMcpToolServer({ mode, workspace })
  if (mode === 'optimized') process.stdin.once('end', () => server.close().catch(() => { process.exitCode = 1 }))
  async function respond(msg) {
    try {
      const result = await server.handleRequest(msg)
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n')
    } catch (err) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: err?.code ?? -32000, message: err?.message ?? String(err) },
      }) + '\n')
    }
  }
  const decoder = new StringDecoder('utf8')
  let buf = ''
  process.stdin.on('data', async (chunk) => {
    buf += decoder.write(chunk)
    let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.id === undefined) {
        await server.handleRequest(msg).catch(() => {})
        continue
      }
      // A cancellation can arrive in the same stdin chunk as its command.
      if (mode === 'optimized' && msg.method === 'tools/call' &&
          msg.params?.name === server.shellName) void respond(msg)
      else await respond(msg)
    }
  })
}
