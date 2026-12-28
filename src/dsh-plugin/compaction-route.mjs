import { AsyncLocalStorage } from 'node:async_hooks'
import { AGY_PROVIDER_ID } from '../config.mjs'

// A provider may reuse one frozen finish chunk across many requests. Give each
// successful delegation its own identity without extending DSH's wire format.
const routes = new WeakMap()

// The runtime projects messages between the waterfall and the adapter, and
// may delegate calls concurrently under the same session and AbortSignal.
// Scope the original selection to this exact stream, never to a session id.
const selections = new AsyncLocalStorage()
export function currentCompactionSelection() {
  return selections.getStore()
}

function selectedStream(selection, next) {
  const iterator = selections.run(selection, () => next()[Symbol.asyncIterator]())
  return {
    [Symbol.asyncIterator]() { return this },
    next: () => selections.run(selection, () => iterator.next()),
    return: () => selections.run(selection, () => iterator.return?.() ?? { done: true }),
  }
}

/**
 * Independent compactors with immutable requests may pass the original finish
 * chunk after draining the stream. Undefined means no fallback was recorded.
 */
export function getCompactionFallbackRoute(finish) {
  return routes.get(finish)
}

/** Withhold partial output until the auxiliary stream has completed cleanly. */
export async function collectFallbackSummary(stream, request) {
  const chunks = []
  const { signal } = request
  let finish
  let text = false
  for await (const chunk of stream) {
    signal?.throwIfAborted()
    if (finish) throw new Error('compaction fallback emitted data after finish')
    if (chunk.type === 'finish') {
      finish = chunk
      continue
    }
    if (chunk.type === 'text-delta' && chunk.text.trim()) text = true
    if (chunk.type === 'block-end' && chunk.block.type === 'text' && chunk.block.text.trim()) text = true
    chunks.push(chunk)
  }
  signal?.throwIfAborted()
  if (['error', 'aborted', 'max-tokens'].includes(finish?.reason?.kind)) return [finish]
  if (finish?.reason?.kind !== 'stop' || !text) throw new Error('compaction fallback returned no complete text summary')
  const receipt = { ...finish }
  routes.set(receipt, Object.freeze({ provider: request.provider, model: request.model }))
  chunks.push(receipt)
  return chunks
}

// 0.4 RC1 projects/clones options before dispatch, then summarizeWithLlm reads
// provider/model from the ORIGINAL auxiliary call after exhausting its stream.
// Observe that call at the public waterfall. Never edit an in-flight request,
// the agent's model, or a session event. All Basic engines use this same seam.
export function trackCompactionRoute(options, next, selection) {
  if (options.purpose !== 'compaction' || (!selection && options.provider !== AGY_PROVIDER_ID)) return next()
  const stream = selection ? selectedStream(selection, next) : next()
  return (async function* () {
    selection?.assertCurrent()
    let last
    for await (const chunk of stream) {
      if (chunk.type === 'finish') selection?.assertCurrent()
      last = chunk
      yield chunk
    }
    selection?.assertCurrent()
    if (options.provider !== AGY_PROVIDER_ID) return
    const route = getCompactionFallbackRoute(last)
    if (!route) return
    // In-turn compaction can commit immediately after the stream resolves.
    // Cancellation during delivery must therefore reject the whole call.
    options.signal?.throwIfAborted()
    if (Object.getOwnPropertyDescriptor(options, 'provider')?.writable &&
        Object.getOwnPropertyDescriptor(options, 'model')?.writable) {
      Object.assign(options, route)
    }
  })()
}
