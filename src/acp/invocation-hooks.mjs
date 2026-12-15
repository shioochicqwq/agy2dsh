import { link, mkdir, mkdtemp, readFile, readdir, rm, rmdir, stat, symlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// AGY finds hooks relative to --gemini-dir. Give the worker a temporary
// configuration view, leaving the actual login, stores and global hooks alone.
async function workerProfile(geminiDir) {
  const root = resolve(geminiDir)
  const base = join(root, 'agy2dsh', 'workers')
  await mkdir(base, { recursive: true, mode: 0o700 })
  const view = await mkdtemp(join(base, 'acp-'))
  async function mount(subdir, skip) {
    const src = join(root, subdir)
    const dest = join(view, subdir)
    await mkdir(dest, { recursive: true, mode: 0o700 })
    const names = await readdir(src).catch(error => { if (error.code === 'ENOENT') return []; throw error })
    for (const name of names) {
      if (skip.includes(name.toLowerCase())) continue
      const from = join(src, name), to = join(dest, name)
      if (process.platform !== 'win32') await symlink(from, to)
      else if ((await stat(from)).isDirectory()) await symlink(from, to, 'junction')
      else await link(from, to)
    }
  }
  try {
    await mkdir(join(root, 'antigravity-cli'), { recursive: true, mode: 0o700 })
    await mount('', ['config', 'agy2dsh'])
    await mount('config', ['hooks.json'])
    const old = await readFile(join(root, 'config', 'hooks.json'), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '{}'
      throw error
    })
    let config
    try { config = JSON.parse(old) } catch { throw new Error('Invalid AGY config/hooks.json') }
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Expected an AGY hooks object')
    const script = fileURLToPath(new URL('../../bin/agy-invocation-hook.mjs', import.meta.url))
    const quote = value => process.platform === 'win32' ? `"${value}"` : `'${value.replaceAll("'", "'\\''")}'`
    const command = `${quote(process.execPath)} ${quote(script)}`
    const hook = { command, timeout: 120 }
    if (!Object.values(config).some(c => c?.PreInvocation?.some?.(h => h.command?.includes('agy-invocation-hook.mjs')))) {
      config[`agy2dsh-${randomUUID()}`] = { PreInvocation: [hook], PostToolUse: [{ matcher: '*', hooks: [hook] }], Stop: [hook] }
    }
    await writeFile(join(view, 'config', 'hooks.json'), JSON.stringify(config), { flag: 'wx', mode: 0o600 })
    return view
  } catch (error) {
    await rm(view, { recursive: true, force: true })
    throw error
  }
}

/** A Windows named pipe has no filesystem entry, so it needs no temporary
 * directory or cleanup. */
export function invocationPipePath({ pid = process.pid, id = randomUUID() } = {}) {
  return `\\\\.\\pipe\\agy2dsh-${pid}-${id}`
}

/** One private local endpoint per worker. Unix uses a mode-0700 temporary
 * directory and socket; Windows uses a named pipe. The hook supplies timing
 * and correlation only. Tool data and permission decisions stay on the
 * original ACP connection. */
export async function openInvocationHooks({ geminiDir } = {}) {
  const dir = process.platform === 'win32' ? undefined : await mkdtemp(join(tmpdir(), 'agy2dsh-'))
  const path = dir ? join(dir, 'invocation.sock') : invocationPipePath()
  let active
  const sockets = new Set()
  const server = createServer(socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setTimeout(3000, () => socket.destroy())
    let input = ''
    socket.setEncoding('utf8').on('data', chunk => {
      input += chunk
      if (input.length > 4096) return socket.destroy()
      if (!input.includes('\n')) return
      socket.removeAllListeners('data')
      let event
      try { event = JSON.parse(input) } catch { return socket.end('{}') }
      if (active && event?.conversationId === active.nativeId && active.accept(event, socket)) return
      socket.end('{}')
    })
  })
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(path, resolve)
    })
  } catch (error) {
    if (dir) await rmdir(dir).catch(() => {})
    throw error
  }
  let view, closing
  try { if (geminiDir) view = await workerProfile(geminiDir) } catch (error) {
    server.close()
    if (dir) await rmdir(dir).catch(() => {})
    throw error
  }
  return {
    path, geminiDir: view,
    arm({ nativeId, signal }) {
      if (active || closing || signal.aborted) return
      let pending = Promise.withResolvers()
      let tools = []
      let expected = 0
      let waiting
      let terminating = false
      let stopped = false
      const gate = {
        nativeId,
        get reached() { return pending.promise },
        accept(event, socket) {
          if (event.hookEventName === 'Stop') {
            stopped = terminating && event.terminationReason === 'TERMINAL_CUSTOM_HOOK' && event.fullyIdle === true
          } else if (!waiting && event.hookEventName === 'PostToolUse') {
            if (tools.length <= 32) tools.push({ id: event.id, name: event.name })
          } else if (!waiting && event.hookEventName === 'PreInvocation') {
            if (event.invocationNum !== expected) gate.release()
            else if (expected === 0) expected++
            else if (tools.length && tools.length <= 32) {
              waiting = socket
              socket.setTimeout(0)
              // Once admitted, losing the DSH process must not silently send a
              // stale generation. The command hook defaults to terminate now.
              socket.write('hold\n')
              pending.resolve({ tools })
              return true
            } else gate.release()
          }
          return false
        },
        // Release just this generation. Another tool in the same ACP prompt
        // can exceed the step budget even after a small, ordinary first call.
        advance() {
          if (active !== gate || !waiting || waiting.destroyed || waiting.writableEnded || terminating) return false
          pending = Promise.withResolvers()
          tools = []
          expected++
          waiting.end('{}')
          waiting = undefined
          return true
        },
        terminate() {
          if (!waiting || waiting.destroyed || waiting.writableEnded) throw new Error('AGY invocation hook disconnected')
          terminating = true
          waiting.end('{"terminationBehavior":"terminate"}')
        },
        retire: () => stopped,
        release() {
          if (active !== gate) return
          active = undefined
          signal.removeEventListener('abort', gate.release)
          pending.resolve(false)
          if (waiting && !waiting.writableEnded) waiting.end(signal.aborted ? '{"terminationBehavior":"terminate"}' : '{}')
        },
      }
      active = gate
      signal.addEventListener('abort', gate.release, { once: true })
      return gate
    },
    close() {
      active?.release()
      for (const socket of sockets) socket.destroy()
      return closing ??= new Promise(resolve => server.close(resolve)).then(() => Promise.all([
        dir && rmdir(dir), view && rm(view, { recursive: true, force: true, maxRetries: 3 }),
      ]))
    },
  }
}
