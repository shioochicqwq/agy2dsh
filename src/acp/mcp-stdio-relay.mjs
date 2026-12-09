#!/usr/bin/env node
/**
 * Minimal stdio-to-loopback-TCP NDJSON relay for AGY ACP `session/new` /
 * `session/load` stdio `mcpServers` (`dsh-deferred` lazy MCP bridge).
 *
 * Avoids any external `nc` dependency for the lazy MCP channel and handles
 * clean shutdown on stdin EOF, socket close, or termination signals.
 */
import net from 'node:net'

const port = Number(process.argv[2])
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  process.stderr.write('mcp-stdio-relay: invalid loopback TCP port\n')
  process.exit(2)
}

const socket = net.createConnection({ host: '127.0.0.1', port })
let exiting = false

function exitClean(code = 0) {
  if (exiting) return
  exiting = true
  try { socket.destroy() } catch { /* ignore */ }
  process.exit(code)
}

socket.on('error', () => exitClean(1))
socket.on('close', () => exitClean(0))

process.stdin.pipe(socket)
socket.pipe(process.stdout)

process.stdin.on('end', () => {
  try { socket.end() } catch { exitClean(0) }
})
process.stdin.on('error', () => exitClean(0))
process.stdout.on('error', () => exitClean(0))

process.on('SIGTERM', () => exitClean(0))
process.on('SIGINT', () => exitClean(0))
