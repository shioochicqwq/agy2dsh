import { stat } from 'node:fs/promises'
import { nativeTokenPath } from '../acp/agy-auth.mjs'

const LIVE_TTL_MS = 5 * 60_000
export const ORIGINAL_LOCAL_HEADROOM_RATIO = 0.9

/**
 * Cold-start prior defaults for AGY's local serialization window before any
 * real SQLite `maxContextTokens` metadata has been observed for `modelId`.
 * Observed SQLite values immediately override this table and persist per model.
 */
export function defaultLocalMaxContextTokens(modelId) {
  if (typeof modelId !== 'string') return undefined
  const id = modelId.trim().toLowerCase()
  if (!id) return undefined
  if (/^gemini-4(?:[-._/]|$)/.test(id)) return 512_000
  if (/^claude(?:[-._/]|$)/.test(id)) return 200_000
  return 256_000
}

/**
 * Reserve headroom below AGY's local limit so DSH proactive compaction fires
 * reliably before AGY's native checkpoint threshold.
 */
export function applyOriginalHeadroom(tokens) {
  if (!Number.isSafeInteger(tokens) || tokens <= 0) return undefined
  return Math.max(1024, Math.floor(tokens * ORIGINAL_LOCAL_HEADROOM_RATIO))
}

// Only these classifications cross the diagnostics/discovery boundary. Never
// forward provider text, account metadata, file names or discovery credentials.
export function modelFailure(error) {
  const { code, status } = error ?? {}
  if (code === 'AUTH' || code === 'UNAUTHENTICATED' || code === 'agy-auth-required' || status === 401) return 'auth'
  if (code === 'HTTP_403' || code === 'PERMISSION_DENIED' || status === 403) return 'denied'
  if (code === 'QUOTA' || status === 402) return 'quota'
  if (code === 'RATE_LIMIT') return 'rate-limit'
  if (code === 'agy-quota-or-rate-limit' || code === 'RESOURCE_EXHAUSTED' || status === 429) return 'quota-or-rate-limit'
  if (code === 'AGY_MISSING' || code === 'agy-executable-unavailable') return 'missing'
  return 'failed'
}

// Native terminal login/logout may happen outside the host process. Check the
// file identity on catalog reads without opening or caching any credentials.
async function catalogKey({ acp }) {
  let revision
  try {
    const file = await stat(nativeTokenPath(acp), { bigint: true })
    revision = `${file.ino}/${file.mtimeNs}/${file.ctimeNs}`
  } catch (error) { revision = error.code }
  return JSON.stringify([acp.executable, acp.autoInstall, acp.geminiDir, acp.appDataDir, revision])
}

// One caller cancelling a shared probe must not interrupt another consumer.
async function waitForProbe(job, signal) {
  job.readers++
  let abort
  try {
    if (!signal) return await job.promise
    return await Promise.race([job.promise, new Promise((_, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
    })])
  } finally {
    if (abort) signal.removeEventListener('abort', abort)
    job.readers--
    if (job.readers === 0 && signal?.aborted) job.controller.abort()
  }
}

/** Own the latest diagnostic snapshot independently of the successful catalog cache. */
export function createModelCatalog({ enabled, fallback, readConfig, load, shared, changed, stateStore }) {
  let key, current, pending
  let generation = 0
  let lastCall = 'unknown'
  const observed = new Map()
  const observedLocalMax = new Map()
  let hydratedFromStore = false
  const disabled = { models: fallback, issue: 'disabled' }

  function resolveStore() {
    return stateStore ?? shared()?.stateStore
  }

  function hydratePersistedLocalMax() {
    if (hydratedFromStore) return
    const store = resolveStore()
    if (typeof store?.listModelLocalMax !== 'function') return
    hydratedFromStore = true
    try {
      for (const [id, tokens] of store.listModelLocalMax()) {
        if (!observedLocalMax.has(id) && Number.isSafeInteger(tokens) && tokens > 0) {
          observedLocalMax.set(id, tokens)
        }
      }
    } catch { /* ignore unreadable store during hydration */ }
  }

  // Eagerly warm persisted real measurements when stateStore is already bound.
  hydratePersistedLocalMax()

  function observedLocalMaxFor(id) {
    hydratePersistedLocalMax()
    const exact = typeof id === 'string' && id ? observedLocalMax.get(id) : undefined
    return Number.isSafeInteger(exact) && exact > 0 ? exact : undefined
  }

  function localMaxFor(id, { includePrior = true } = {}) {
    const exact = observedLocalMaxFor(id)
    if (exact !== undefined) return exact
    return includePrior ? defaultLocalMaxContextTokens(id) : undefined
  }

  function effectiveLocalMaxFor(id, { includePrior = true } = {}) {
    const raw = localMaxFor(id, { includePrior })
    return applyOriginalHeadroom(raw)
  }

  function windowFor(id, fallbackSize, { includePrior = false } = {}) {
    hydratePersistedLocalMax()
    const sharedSize = shared()?.contextWindowForModel?.(id)
    const modelSize = Number.isSafeInteger(sharedSize) && sharedSize > 0 ? sharedSize : observed.get(id)
    const base = Number.isSafeInteger(modelSize) && modelSize > 0
      ? modelSize
      : (Number.isSafeInteger(fallbackSize) && fallbackSize > 0 ? fallbackSize : undefined)
    const measuredLocal = observedLocalMaxFor(id)
    const rawLocalMax = measuredLocal ?? (includePrior || (Number.isSafeInteger(base) && base > 0) ? defaultLocalMaxContextTokens(id) : undefined)
    const effectiveLocal = applyOriginalHeadroom(rawLocalMax)
    if (Number.isSafeInteger(base) && base > 0 && Number.isSafeInteger(effectiveLocal) && effectiveLocal > 0) {
      return Math.min(base, effectiveLocal)
    }
    if (Number.isSafeInteger(effectiveLocal) && effectiveLocal > 0) return effectiveLocal
    return modelSize
  }

  function observe(model, size) {
    if (!model || !Number.isSafeInteger(size) || size <= 0) return
    observed.set(model, size)
    shared()?.observeContextWindow?.(model, size)
  }

  function observeLocalMax(model, maxTokens) {
    if (!model || !Number.isSafeInteger(maxTokens) || maxTokens <= 0) return
    hydratePersistedLocalMax()
    const prev = observedLocalMax.get(model)
    observedLocalMax.set(model, maxTokens)
    try { resolveStore()?.setModelLocalMax?.(model, maxTokens) } catch { /* ignore store write errors */ }
    if (prev !== maxTokens) {
      try { changed?.() } catch { /* ignore observer errors */ }
    }
  }

  function invalidate() {
    generation++
    key = current = undefined
    observed.clear()
    observedLocalMax.clear()
    hydratedFromStore = false
    lastCall = 'unknown'
    pending?.controller.abort()
    pending = undefined
  }

  async function resolve({ refresh = false, signal } = {}) {
    signal?.throwIfAborted()
    if (!enabled) return disabled
    const version = generation
    const config = readConfig()
    const next = await catalogKey(config)
    signal?.throwIfAborted()
    // Concurrent readers of the same new login can join the first re-probe.
    if (generation !== version && key !== next) throw new DOMException('AGY catalog changed', 'AbortError')
    const replaced = key !== undefined && key !== next
    if (replaced) {
      invalidate()
      shared()?.clearContextWindows?.()
    }
    key = next
    if (pending?.controller.signal.aborted) pending = undefined
    if (pending) return waitForProbe(pending, signal)
    if (!refresh && current && !current.issue && Date.now() - current.at < LIVE_TTL_MS) return current

    const job = { controller: new AbortController(), readers: 0 }
    pending = job
    job.promise = (async () => {
      const result = await load(config, job.controller.signal)
      job.controller.signal.throwIfAborted()
      const previous = current
      for (const [id, size] of result.observed ?? []) observed.set(id, size)
      current = result.issue ? { models: fallback, issue: result.issue } : { models: result.models, at: Date.now() }
      // Failure snapshots are diagnostic only. The very next read can recover.
      const recoveredOrRenewed = !current.issue && (refresh || previous)
      const lostListing = current.issue && previous && !previous.issue
      if (replaced || recoveredOrRenewed || lostListing) changed()
      return current
    })().finally(() => { if (pending === job) pending = undefined })
    return waitForProbe(job, signal)
  }

  function status() {
    const snapshot = enabled ? current : disabled
    const models = snapshot?.models ?? []
    let measured = 0, estimated = 0
    for (const model of models) {
      if (windowFor(model.id)) measured++
      else if (windowFor(model.id, model.context?.contextWindow, { includePrior: true })) estimated++
    }
    return {
      source: pending ? 'probing' : !snapshot ? 'idle' : snapshot.issue ? 'fallback' : 'live',
      ...(snapshot?.issue ? { issue: snapshot.issue } : {}),
      count: models.length,
      observed: measured,
      estimated,
      lastCall,
    }
  }

  function reportModelOutcome(model, reason) {
    if (!model) return
    if (reason?.kind === 'error') lastCall = modelFailure(reason.failure ?? reason.error)
    else if (['stop', 'tool-calls', 'completed', 'max-tokens'].includes(reason?.kind)) lastCall = 'success'
  }

  return {
    resolve,
    invalidate,
    status,
    windowFor,
    // Meter reads are synchronous. Never start a probe, touch credentials
    // or infer another model's modalities from the active session.
    textOnly(id) {
      const modalities = (current?.models ?? fallback).find(m => m.id === id)?.inputModalities
      return modalities !== undefined && !modalities.includes('image')
    },
    observedLocalMaxFor,
    localMaxFor,
    effectiveLocalMaxFor,
    observe,
    observeLocalMax,
    reportModelOutcome,
  }
}
