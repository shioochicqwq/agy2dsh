import { mkdtemp, rmdir } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** One private Unix socket per worker. The hook supplies timing and correlation
 * only. Tool data and permission decisions stay on the original ACP connection. */
export async function openInvocationHooks() {
  const dir = await mkdtemp(join(tmpdir(), 'agy2dsh-'))
  const path = join(dir, 'invocation.sock')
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
    await rmdir(dir)
    throw error
  }
  let closing
  return {
    path,
    arm({ nativeId, signal }) {
      if (active || closing || signal.aborted) return
      const { promise: reached, resolve } = Promise.withResolvers()
      const tools = []
      let started = false
      let waiting
      let terminating = false
      let stopped = false
      const gate = {
        nativeId, reached,
        accept(event, socket) {
          if (event.hookEventName === 'Stop') {
            stopped = terminating && event.terminationReason === 'TERMINAL_CUSTOM_HOOK' && event.fullyIdle === true
          } else if (!waiting && event.hookEventName === 'PostToolUse') {
            if (tools.length <= 32) tools.push({ id: event.id, name: event.name })
          } else if (!waiting && event.hookEventName === 'PreInvocation') {
            if (!started && event.invocationNum === 0) started = true
            else if (started && event.invocationNum === 1 && tools.length && tools.length <= 32) {
              waiting = socket
              socket.setTimeout(0)
              // Once admitted, losing the DSH process must not silently send a
              // stale generation. The command hook defaults to terminate now.
              socket.write('hold\n')
              resolve({ tools })
              return true
            } else gate.release()
          }
          return false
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
          resolve(false)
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
      return closing ??= new Promise(resolve => server.close(resolve)).then(() => rmdir(dir))
    },
  }
}
