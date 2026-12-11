import { createServer, request } from 'node:http'
import { pipeline } from 'node:stream'

import { projectStepRequest } from './step-request.mjs'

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
 * listener on disposal. No production launcher wires it without a trusted
 * request ownership/DSH-prefix capture contract.
 */
export async function openStepLoopback({ upstream, owner, readProjection }) {
  if (!owner || typeof owner !== 'object' || typeof readProjection !== 'function') {
    throw new Error('Step relay requires a trusted worker binding and committed projection reader')
  }
  const origin = new URL(upstream)
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || !origin.port ||
      origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) {
    throw new Error('Step relay requires an explicit owner loopback HTTP origin and port')
  }
  const server = createServer((incoming, outgoing) => {
    const { method, url: target } = incoming
    const generate = method === 'POST' && GENERATE_ROUTE.test(target)
    if (!generate && !(method === 'POST' && COUNT_ROUTE.test(target)) && !(method === 'GET' && MODEL_ROUTE.test(target))) {
      outgoing.writeHead(404).end()
      return
    }
    // Do not receive primary credentials. This transport only accepts the
    // explicitly isolated owner/fixture endpoint, with no authentication relay.
    if (['authorization', 'cookie', 'x-goog-api-key', 'x-api-key', 'proxy-authorization'].some(key => incoming.headers[key] !== undefined)) {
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
    const forward = (body, headers = relayHeaders(incoming.headers)) => {
      if (signal.signal.aborted) return
      const upstreamRequest = request({ hostname: origin.hostname, port: origin.port, path: target, method, headers, signal: signal.signal }, response => {
        outgoing.writeHead(response.statusCode, relayHeaders(response.headers))
        pipeline(response, outgoing, () => {})
      })
      upstreamRequest.on('error', fail)
      if (body) upstreamRequest.end(body)
      else pipeline(incoming, upstreamRequest, () => {})
    }
    const length = Number(incoming.headers['content-length'])
    const inspectable = generate && length > 0 && length <= 2 * 1024 * 1024 &&
      !incoming.headers['content-encoding'] &&
      /^application\/json(?:\s*;|$)/i.test(incoming.headers['content-type'] ?? '')
    if (!inspectable) return forward()

    // Preserve invalid JSON, unsupported encodings and unbounded bodies unchanged.
    const chunks = []
    incoming.on('data', chunk => chunks.push(chunk))
    incoming.once('error', fail)
    incoming.once('end', () => {
      const original = Buffer.concat(chunks)
      let body = original
      try {
        const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(original))
        const projected = projectStepRequest({ owner, method, target, body: parsed }, readProjection(target))
        if (projected !== parsed) body = Buffer.from(JSON.stringify(projected))
      } catch { /* unsupported request or missing trusted projection */ }
      forward(body, { ...relayHeaders(incoming.headers), 'content-length': body.length })
    })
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
    close: () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections()
    }),
  }
}
