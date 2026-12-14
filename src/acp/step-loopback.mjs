import { createServer, request } from 'node:http'
import { randomUUID } from 'node:crypto'
import { pipeline, Readable } from 'node:stream'

const MODEL_ROUTE = /^\/(?:v1|v1beta)\/models(?:\/[A-Za-z0-9_.-]+)?$/
const GENERATE_ROUTE = /^\/(?:v1|v1beta)\/models\/[A-Za-z0-9_.-]+:(?:generateContent|streamGenerateContent)(?:\?alt=sse)?$/
const COUNT_ROUTE = /^\/(?:v1|v1beta)\/models\/[A-Za-z0-9_.-]+:countTokens$/
const HOP = ['host', 'connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'proxy-authenticate', 'proxy-authorization']
export const LOCAL_GEMINI_MARKER = 'agy2dsh-owner-local-gemini'
const BODY_LIMIT = 2 * 1024 * 1024
export const GENERATION_LIMIT = 24 * 1024 * 1024

/** Match only the last tool response batch, never old history or title calls. */
export function nativeGenerationCalls(body) {
  const contents = body?.contents
  if (!Array.isArray(contents)) return []
  const last = contents.at(-1)
  const tail = last?.parts
  if (!Array.isArray(tail) || !tail.length || tail.length > 32) return []
  const ids = new Set()
  for (const part of tail) {
    const result = part?.functionResponse ?? part?.function_response
    if (result?.name !== 'run_command' || typeof result.id !== 'string' || !result.id || ids.has(result.id)) return []
    ids.add(result.id)
  }
  return [...ids]
}

function hasRouteMarker(body, marker) {
  return marker && Array.isArray(body?.contents) && body.contents.some(entry => entry?.role === 'user' &&
    Array.isArray(entry.parts) && entry.parts.some(part => typeof part?.text === 'string' && part.text.includes(marker)))
}

function relayHeaders(headers) {
  const drop = new Set([...HOP, ...String(headers.connection ?? '').toLowerCase().split(/\s*,\s*/)])
  return Object.fromEntries(Object.entries(headers).filter(([key]) => !drop.has(key)))
}

/**
 * Pre-forward carrier for a private, owner-operated Gemini-compatible loopback
 * endpoint. One listener per worker; never use it for Google OAuth Cloud Code or
 * as a general HTTP proxy. The caller must isolate the worker and close the
 * listener on disposal. Arming only holds HTTP; it does not prove that ACP
 * has settled tools or can retire the old prompt without cancelling them.
 */
export async function openStepLoopback({ upstream, fixture = false, ownerLocal = false, dispatch }) {
  // A DSH-backed worker has no HTTP upstream. Bind a fresh capability to
  // just this child, including when the host runs multiple sessions at once.
  const key = dispatch ? randomUUID() : undefined
  const origin = dispatch ? null : new URL(upstream)
  if (origin && (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || !origin.port ||
      origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password)) {
    throw new Error('Step relay requires an explicit owner loopback HTTP origin and port')
  }
  let barrier
  let closed = false
  let inFlight = 0
  const server = createServer((incoming, outgoing) => {
    const { method, url: target } = incoming
    const generate = method === 'POST' && GENERATE_ROUTE.test(target)
    if (dispatch && (!generate || incoming.headers['x-goog-api-key'] !== key)) {
      outgoing.writeHead(404).end()
      return
    }
    if (!generate && !(method === 'POST' && COUNT_ROUTE.test(target)) && !(method === 'GET' && MODEL_ROUTE.test(target))) {
      outgoing.writeHead(404).end()
      return
    }
    // Do not receive primary credentials. This transport only accepts the
    // explicitly isolated owner/fixture endpoint, with no authentication relay.
    const forbidden = ['authorization', 'cookie', 'x-goog-api-key', 'x-api-key', 'proxy-authorization']
    if (forbidden.some(key => incoming.headers[key] !== undefined &&
        !(key === 'x-goog-api-key' && (dispatch || (fixture && incoming.headers[key] === 'mock-only-not-a-real-account') ||
          (ownerLocal && incoming.headers[key] === LOCAL_GEMINI_MARKER))))) {
      outgoing.writeHead(400).end()
      return
    }
    const signal = new AbortController()
    outgoing.once('close', () => signal.abort())
    const fail = () => {
      if (outgoing.destroyed || outgoing.writableEnded) return
      if (!outgoing.headersSent) outgoing.writeHead(502).end()
      else outgoing.destroy()
    }
    const forward = (body = incoming, candidate) => {
      if (signal.signal.aborted) return
      if (generate) {
        inFlight++
        outgoing.once('close', () => { inFlight-- })
      }
      if (candidate) candidate.candidateSeen = true
      if (dispatch) {
        void dispatch({ body, target, outgoing, signal: signal.signal }).then(() => {
          if (candidate && (outgoing.statusCode >= 400 || !outgoing.writableEnded)) candidate.candidateFailed = true
        }).catch(() => {
          if (candidate) candidate.candidateFailed = true
          fail()
        })
        return
      }
      const headers = relayHeaders(incoming.headers)
      if (fixture || ownerLocal) delete headers['x-goog-api-key'] // Only the selected public sentinel can reach here.
      const upstreamRequest = request({ hostname: origin.hostname, port: origin.port, path: target, method, headers, signal: signal.signal }, response => {
        if (candidate && response.statusCode >= 400) candidate.candidateFailed = true
        outgoing.writeHead(response.statusCode, relayHeaders(response.headers))
        pipeline(response, outgoing, () => {})
      })
      upstreamRequest.on('error', () => { if (candidate) candidate.candidateFailed = true; fail() })
      pipeline(body, upstreamRequest, () => {})
    }
    if (!generate || !barrier) return forward()
    // Hold the original bytes (or unread stream). Only rollback sends them.
    const held = barrier
    const park = (body, arrival) => {
      const send = () => forward(body)
      held.requests.add(send)
      outgoing.once('close', () => held.requests.delete(send))
      held.arrived(arrival)
    }
    if (!held.match) {
      if (held.after-- > 0) return forward()
      return park(incoming, true)
    }
    const length = Number(incoming.headers['content-length'])
    if (!(length > 0 && length <= (dispatch ? GENERATION_LIMIT : BODY_LIMIT)) || incoming.headers['content-encoding'] ||
        !/^application\/json(?:\s*;|$)/i.test(incoming.headers['content-type'] ?? '')) {
      return held.parked ? park(incoming, true) : forward()
    }
    void (async () => {
      const chunks = []
      for await (const chunk of incoming) chunks.push(chunk)
      const bytes = Buffer.concat(chunks)
      const body = Readable.from([bytes])
      let parsed
      try { parsed = JSON.parse(bytes) } catch { /* preserve malformed input as-is */ }
      if (barrier === held && held.parked) {
        if (hasRouteMarker(parsed, held.marker)) return forward(body, held)
        return park(body, true)
      }
      const ids = nativeGenerationCalls(parsed)
      const matches = barrier === held && ids.length && await held.match(ids, signal.signal)
      if (signal.signal.aborted) return
      if (barrier === held && held.parked) return park(body, true)
      if (barrier === held && matches) {
        held.parked = true
        park(body, ids)
      }
      else forward(body)
    })().catch(fail)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    ...(dispatch ? { key } : {}),
    holdNextGeneration({ after = 0, match } = {}) {
      if (closed || barrier || inFlight) throw new Error('Generation barrier requires an idle relay')
      if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid generation barrier offset')
      let arrived
      const reached = new Promise(resolve => { arrived = resolve })
      const held = { after, match, arrived, requests: new Set() }
      barrier = held
      return { reached, routeCandidate(marker) {
        if (barrier !== held || !held.parked || typeof marker !== 'string' || !marker) throw new Error('No held generation for candidate routing')
        held.marker = marker
      }, candidateAcknowledged() {
        return held.candidateSeen === true && !held.candidateFailed
      }, blockCandidate() {
        held.marker = undefined
      }, retire() {
        // Only after ACP has acknowledged that the old prompt ended AND
        // the held HTTP client disconnected. Never drop a live request.
        if (barrier !== held || held.requests.size) return false
        barrier = undefined
        arrived(false)
        return true
      }, release() {
        if (barrier !== held) return
        barrier = undefined
        arrived(false)
        for (const forward of held.requests) forward()
        held.requests.clear()
      } }
    },
    close() {
      if (closed) return Promise.resolve()
      closed = true
      barrier?.arrived(false)
      barrier?.requests.clear()
      barrier = undefined
      return new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    },
  }
}
