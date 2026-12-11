import { createServer, request } from 'node:http'
import { pipeline } from 'node:stream'

const MODEL_ROUTE = /^\/(?:v1|v1beta)\/models(?:\/[A-Za-z0-9_.-]+)?$/
const GENERATE_ROUTE = /^\/(?:v1|v1beta)\/models\/[A-Za-z0-9_.-]+:(?:generateContent|streamGenerateContent)(?:\?alt=sse)?$/
const COUNT_ROUTE = /^\/(?:v1|v1beta)\/models\/[A-Za-z0-9_.-]+:countTokens$/
const HOP = ['host', 'connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'proxy-authenticate', 'proxy-authorization']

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
export async function openStepLoopback({ upstream, fixture = false }) {
  const origin = new URL(upstream)
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || !origin.port ||
      origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) {
    throw new Error('Step relay requires an explicit owner loopback HTTP origin and port')
  }
  let barrier
  let closed = false
  let inFlight = 0
  const server = createServer((incoming, outgoing) => {
    const { method, url: target } = incoming
    const generate = method === 'POST' && GENERATE_ROUTE.test(target)
    if (!generate && !(method === 'POST' && COUNT_ROUTE.test(target)) && !(method === 'GET' && MODEL_ROUTE.test(target))) {
      outgoing.writeHead(404).end()
      return
    }
    // Do not receive primary credentials. This transport only accepts the
    // explicitly isolated owner/fixture endpoint, with no authentication relay.
    const forbidden = ['authorization', 'cookie', 'x-goog-api-key', 'x-api-key', 'proxy-authorization']
    if (forbidden.some(key => incoming.headers[key] !== undefined &&
        !(fixture && key === 'x-goog-api-key' && incoming.headers[key] === 'mock-only-not-a-real-account'))) {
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
    const forward = () => {
      if (signal.signal.aborted) return
      if (generate) {
        inFlight++
        outgoing.once('close', () => { inFlight-- })
      }
      const headers = relayHeaders(incoming.headers)
      if (fixture) delete headers['x-goog-api-key'] // Fixture sentinel only; never forward it.
      const upstreamRequest = request({ hostname: origin.hostname, port: origin.port, path: target, method, headers, signal: signal.signal }, response => {
        outgoing.writeHead(response.statusCode, relayHeaders(response.headers))
        pipeline(response, outgoing, () => {})
      })
      upstreamRequest.on('error', fail)
      pipeline(incoming, upstreamRequest, () => {})
    }
    if (!generate || !barrier || barrier.after-- > 0) return forward()
    // Leave the body unread; the socket provides backpressure. Only rollback
    // can release it to the original endpoint, at most once. Successful
    // retirement must close this listener AFTER the old prompt has ended.
    const held = barrier
    held.requests.add(forward)
    outgoing.once('close', () => held.requests.delete(forward))
    held.arrived(true)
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
    holdNextGeneration({ after = 0 } = {}) {
      if (closed || barrier || inFlight) throw new Error('Generation barrier requires an idle relay')
      if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid generation barrier offset')
      let arrived
      const reached = new Promise(resolve => { arrived = resolve })
      const held = { after, arrived, requests: new Set() }
      barrier = held
      return { reached, retire() {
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
