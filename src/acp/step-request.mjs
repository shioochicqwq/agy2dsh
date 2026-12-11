import { isDeepStrictEqual } from 'node:util'

const CLOUD_GENERATE = /^\/v1internal:(?:generateContent|streamGenerateContent)(?:\?alt=sse)?$/
const GEMINI_GENERATE = /^\/(?:v1|v1beta)\/models\/[A-Za-z0-9_.-]+:(?:generateContent|streamGenerateContent)(?:\?alt=sse)?$/
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const parts = (entry) => object(entry) && ['user', 'model', 'function'].includes(entry.role) &&
  Array.isArray(entry.parts) && entry.parts.length > 0 && entry.parts.every(object)
const callKeys = ['functionCall', 'function_call']
const responseKeys = ['functionResponse', 'function_response']

function balanced(prefix) {
  const pending = new Map()
  for (const { role, parts } of prefix) {
    for (const part of parts) {
      const calls = callKeys.filter((key) => Object.hasOwn(part, key))
      const results = responseKeys.filter((key) => Object.hasOwn(part, key))
      if (calls.length + results.length > 1) return false
      if (!calls.length && !results.length) continue
      if (calls.length ? role !== 'model' : role === 'model') return false
      const value = part[calls[0] ?? results[0]]
      if (!object(value) || typeof value.name !== 'string' || !value.name ||
          (Object.hasOwn(value, 'id') && (typeof value.id !== 'string' || !value.id))) return false
      const key = JSON.stringify([value.name, value.id ?? null])
      const remaining = (pending.get(key) ?? 0) + (calls.length ? 1 : -1)
      if (remaining < 0) return false
      if (remaining) pending.set(key, remaining)
      else pending.delete(key)
    }
  }
  return pending.size === 0
}

/**
 * Disabled, transport-free request seam. All inputs except parsed body/method/target
 * must come from a trusted worker binding and DSH's committed wire projection,
 * never from HTTP headers or JSON. Returning the same object means send the
 * original bytes. This function neither chooses a cut nor acquires a summary.
 */
export function projectStepRequest({ method, target, body, owner }, projection) {
  if (method !== 'POST' || !object(owner) || owner !== projection?.owner ||
      typeof projection.compactionId !== 'string' || !projection.compactionId ||
      typeof target !== 'string' || target !== projection.target || !object(body)) return body
  const nested = CLOUD_GENERATE.test(target)
  if (!nested && !GEMINI_GENERATE.test(target)) return body
  if (nested && (Object.hasOwn(body, 'contents') || typeof body.model !== 'string' ||
      !body.model || body.model !== projection.model)) return body
  if (!nested && Object.hasOwn(body, 'request')) return body
  const request = nested ? body.request : body
  if (!object(request) || Object.hasOwn(request, 'cachedContent') || Object.hasOwn(request, 'cached_content')) return body
  const { contents } = request
  const { prefix, summary } = projection
  if (!Array.isArray(contents) || !Array.isArray(prefix) || !prefix.length || contents.length <= prefix.length ||
      !contents.every(parts) || !prefix.every((entry, i) => isDeepStrictEqual(entry, contents[i])) ||
      typeof summary !== 'string' || !summary.trim() || !balanced(prefix)) return body
  const tail = contents.slice(prefix.length)
  if (tail[0].role === 'function' || !balanced(tail)) return body
  const next = { ...request, contents: [{ role: 'user', parts: [{ text: summary }] }, ...tail] }
  return nested ? { ...body, request: next } : next
}
