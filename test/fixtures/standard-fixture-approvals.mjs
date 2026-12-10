import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

const MAX_FRAME_BYTES = 256 * 1024
const BASENAME = 'fixture.json'

function singleFile(value, target) {
  return value === BASENAME || value === './' + BASENAME || value === target
}

/** Fail closed on an unknown tool, path, argument, widening or edit content.
 * This authorizes only the concrete, user-approved fixture operation. */
export function isScopedFixtureOperation(call, request, { target, phase }) {
  if (!call?.callId || call.callId !== request?.callId || call.name !== request.toolName ||
      typeof call.arguments !== 'string' || Buffer.byteLength(call.arguments) > 8192) return false
  if (typeof request.reason === 'string' &&
      /escalat|danger.full.access|outside|network|unsandbox|full access/i.test(request.reason)) return false
  let input
  try { input = JSON.parse(call.arguments) } catch { return false }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const only = (...keys) => Object.keys(input).every(key => keys.includes(key))
  if (call.name === 'read' || call.name === 'read_file') {
    return only('path', 'offset', 'limit') && singleFile(input.path, target) &&
      ['offset', 'limit'].every(k => input[k] === undefined ||
        (Number.isInteger(input[k]) && input[k] > 0 && input[k] <= 128))
  }
  if (call.name === 'bash') {
    return ['first', 'second'].includes(phase) &&
      only('command', 'workdir', 'timeoutMs', 'yieldTimeMs') &&
      input.command === 'node check.mjs ' + phase &&
      (input.workdir === undefined || input.workdir === '.' || input.workdir === dirname(target)) &&
      ['timeoutMs', 'yieldTimeMs'].every(key => input[key] === undefined ||
        (Number.isInteger(input[key]) && input[key] >= 100 && input[key] <= 30_000))
  }
  if (call.name !== 'edit' || !only('path', 'edits') || !singleFile(input.path, target) ||
      !Array.isArray(input.edits) || input.edits.length !== 1) return false
  const change = input.edits[0]
  if (!change || Object.keys(change).length !== 2 ||
      typeof change.oldText !== 'string' || !change.oldText ||
      typeof change.newText !== 'string' || change.newText.length > 256) return false
  try {
    const expected = phase === 'first' ? 'stage-one' : phase === 'second' ? 'delta-cove-317' : undefined
    const before = readFileSync(target, 'utf8')
    if (before.length > 256 || !expected || before.indexOf(change.oldText) < 0 ||
        before.indexOf(change.oldText) !== before.lastIndexOf(change.oldText)) return false
    const parsed = JSON.parse(before)
    const next = JSON.parse(before.replace(change.oldText, change.newText))
    return Object.keys(parsed).length === 1 && Object.keys(next).length === 1 &&
      parsed.phase === (phase === 'first' ? 'initial' : 'stage-one') && next.phase === expected
  } catch { return false }
}

/** Observe the same Gateway event stream as the official web client. The
 * caller supplies the exact fixture scope; nothing is answered on arrival. */
export async function openFixtureApprovalEvents({ base, authCookie, alphaBin, sessionId }) {
  const url = new URL('/api/remote.mux', base)
  if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:') throw new Error('fixture approval transport is not local')
  url.protocol = 'ws:'
  const runtime = createRequire(alphaBin)
  const WebSocket = createRequire(runtime.resolve('@deepseek-ai/dsh-api-gateway'))('ws')
  const socket = new WebSocket(url, {
    headers: { Cookie: authCookie, Origin: base },
    handshakeTimeout: 4000, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false,
  })
  const streamId = randomUUID()
  const ready = Promise.withResolvers()
  const pending = new Map()
  const grants = new Set()
  let clientId
  let stopped = false
  const timer = setTimeout(() => ready.reject(new Error('fixture approval event stream was not ready')), 6000)
  socket.once('open', () => socket.send(JSON.stringify({ type: 'open', streamId, endpoint: '$events', payload: { args: {} } })))
  socket.on('error', () => {
    stopped = true
    ready.reject(new Error('fixture approval event stream failed'))
  })
  socket.on('close', () => {
    stopped = true
    pending.clear()
    ready.reject(new Error('fixture approval event stream closed'))
  })
  socket.on('message', raw => {
    try {
      const outer = JSON.parse(raw.toString('utf8'))
      if (outer.streamId !== streamId) return
      if (outer.type === 'error' || outer.type === 'end') {
        stopped = true
        ready.reject(new Error('fixture approval logical stream ended'))
        return
      }
      if (outer.type !== 'item') return
      const frame = outer.value
      if (frame?.type === 'ready' && typeof frame.clientId === 'string' && frame.clientId && !clientId) {
        clientId = frame.clientId
        ready.resolve()
      } else if (frame?.type === 'waterfall' && frame.agentId === sessionId &&
          typeof frame.eventId === 'string' && frame.eventId && pending.size < 8) {
        pending.set(frame.eventId, frame)
      } else if (frame?.type === 'cancel') {
        pending.delete(frame.eventId)
      }
    } catch { /* Never echo putative event payloads or cookies. */ }
  })
  try { await ready.promise }
  catch (error) { socket.terminate(); throw error }
  finally { clearTimeout(timer) }
  return {
    async readPending() {
      for (let i = 0; !stopped && !pending.size && i < 12; i++) await new Promise(resolve => setTimeout(resolve, 100))
      return [...pending.values()]
    },
    async allowOnce(call, frame, journal, scope) {
      const request = frame?.request
      const stillPending = pending.get(frame?.eventId)
      const asked = journal.some(event => event.type === 'approval/asked' &&
        event.data?.callId === request?.callId && event.data?.toolName === request?.toolName &&
        !journal.some(done => done.type === 'approval/decided' && done.data?.id === event.data.id))
      const toolCall = journal.find(event => event.type === 'tool/call' && event.data?.callId === request?.callId)
      if (stopped || !asked || grants.has(request?.callId) || stillPending !== frame || frame?.event !== 'approval/request' ||
          !isScopedFixtureOperation(toolCall?.data, request, scope)) {
        throw new Error('fixture approval did not match an authorized pending operation')
      }
      pending.delete(frame.eventId)
      grants.add(request.callId)
      await call('$events/result', { clientId, eventId: frame.eventId, outcome: { kind: 'result', value: 'allowed-once' } })
      return request.toolName
    },
    close() { pending.clear(); socket.close() },
  }
}
