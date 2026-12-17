import { readNativeBoundary } from '../acp/native-sources.mjs'
import { transcriptDigest } from '../acp/reconcile.mjs'
import { AGY_PROVIDER_ID } from '../config.mjs'
import { applyOriginalHeadroom, defaultLocalMaxContextTokens } from './model-catalog.mjs'

// Estimates are only used for admission. Never publish them as observed usage or
// replace a provider's catalogue window with a local serializer limit.
export function estimateContent(messages) {
  let bytes = 0
  for (const message of messages) {
    for (const part of Array.isArray(message.content) ? message.content : [message]) {
      if (part.type === 'reasoning') continue
      if (part.type === 'image') bytes += part.attachment?.bytes ?? Buffer.byteLength(part.data ?? '')
      else bytes += Buffer.byteLength(part.text ?? JSON.stringify(part))
    }
  }
  return Math.ceil(bytes / 4)
}

export function planRetention({
  boundary,
  contextWindow,
  localMax,
  output,
  policy,
  history,
  pending,
  delta,
  measured,
  acceptedCheckpoint = false,
}) {
  const overhead = boundary?.overheadTokens ?? Math.ceil(((boundary?.systemBytes ?? 0) + (boundary?.toolBytes ?? 0)) / 4)
  const local = (Number.isSafeInteger(localMax) && localMax > 0 ? localMax : undefined) || boundary?.maxContextTokens || Infinity
  const provider = contextWindow || Infinity
  const headroom = policy.headroomTokens ?? 0
  const threshold = Math.min(provider * (policy.thresholdRatio ?? 1), provider - output - headroom)
  const projected = Math.max(history + overhead, measured ?? 0) + pending
  const fresh = history + overhead + pending
  const live = Math.max(boundary?.usage?.total ?? 0, boundary?.estimatedTokensUsed ?? 0) + pending + delta
  const unsafe = ['unexpected', 'unknown'].includes(boundary?.classification) || live >= local || live + output >= provider
  const rebuild = unsafe && fresh < local && fresh + output < provider
  if (acceptedCheckpoint) {
    // The user explicitly kept AGY's native checkpoint on this hot session:
    // evaluate pressure strictly against AGY's live post-checkpoint usage, not
    // the larger pre-checkpoint DSH transcript length.
    return {
      local, provider, overhead, output, pending, delta, fresh, live, projected, threshold, unsafe, rebuild,
      needsSummary: live >= local || live + output >= provider || (live >= threshold && !rebuild),
    }
  }
  return { local, provider, overhead, output, pending, delta, fresh, live, projected, threshold, unsafe, rebuild,
    needsSummary: fresh >= local || fresh + output >= provider || (Math.max(projected, live) >= threshold && !rebuild) }
}

export async function retentionPlan(agent, ts, signal, { input = [], results = [] } = {}) {
  const engine = agent._compactionEngine()
  const selected = ts.selectedModel
  const config = engine?.config ?? {}
  const override = config.modelPolicies?.find(p => p.provider === selected.provider && p.model === selected.model)
  const policy = { ...config, ...override }
  if (override?.retainRatio !== undefined) delete policy.retainTokens
  let boundary
  if (agent.nativeId) {
    const readBoundary = typeof agent._readNativeBoundary === 'function'
      ? () => agent._readNativeBoundary()
      : () => readNativeBoundary({ ...agent._nativeProfile(), nativeId: agent.nativeId })
    try { boundary = readBoundary() }
    catch {
      // Never infer a zero start for a real conversation we cannot read.
      // An absent native session can still be rebuilt from the DSH surface.
      if (agent.nativeCheckpoint || agent.nativeImport) boundary = { classification: 'unknown' }
    }
  }
  const header = agent.session.requestHeader?.()
  const same = header?.config?.provider === selected.provider && header.config.model === selected.model
  const messages = agent.session.deriveMessages?.() ?? []
  const digest = transcriptDigest(messages)
  const version = agent._surfaceVersion()
  const meter = agent._service('tokenMeter')
  const measurement = header && meter?.measure?.(agent.session, same ? header : { ...header, config: selected })
  const info = await agent._service('llm')?.resolveModelInfo?.(selected.provider, selected.model, signal)
  signal.throwIfAborted()
  agent._assertSurface(digest, version)
  const contextWindow = ts.external?.contextWindow ?? info?.context?.contextWindow ??
    (agent._lastContextWindow?.model === selected.model ? agent._lastContextWindow.size : undefined)
  // 1.5.28 records the actual generator limit separately from chat's local
  // serialization budget. Never carry that limit over to a different route.
  const sameBinding = !ts.external && selected.provider === agent.binding.provider && selected.model === agent.binding.model
  const agyService = agent._service?.('agy2dsh')
  if (sameBinding && selected.provider === AGY_PROVIDER_ID &&
      Number.isSafeInteger(boundary?.maxContextTokens) && boundary.maxContextTokens > 0) {
    try { agyService?.observeLocalMax?.(selected.model, boundary.maxContextTokens) } catch { /* ignore observer errors */ }
  }
  let rawLocalMax
  if (sameBinding && Number.isSafeInteger(boundary?.maxContextTokens) && boundary.maxContextTokens > 0) {
    rawLocalMax = boundary.maxContextTokens
  } else if (selected.provider === AGY_PROVIDER_ID) {
    rawLocalMax = agyService?.localMaxFor?.(selected.model) ??
      agent.stateStore?.getModelLocalMax?.(selected.model) ??
      defaultLocalMaxContextTokens(selected.model)
  }
  const hardBlocked = typeof agent._hardBlocked === 'function'
    ? agent._hardBlocked()
    : agent.config?.compactor?.interceptNativeAutoCheckpoint === true
  const localMax = applyOriginalHeadroom(rawLocalMax, hardBlocked)
  const acceptedCheckpoint = Boolean(
    boundary?.classification === 'checkpoint' &&
    agent._matchesAcceptedCheckpoint?.(agent.nativeId, boundary),
  )
  const output = Math.max((same && header.config.maxTokens) || info?.defaultMaxTokens || 0,
    (sameBinding && boundary?.maxOutputTokens) || 0)
  const history = estimateContent(messages)
  const plan = planRetention({ boundary, policy, contextWindow, localMax, output, history, measured: measurement?.totalTokens,
    pending: estimateContent(input), delta: estimateContent(results), acceptedCheckpoint })
  const retain = policy.retainTokens ?? Math.floor(((contextWindow ?? output) - output) * (policy.retainRatio ?? 0))
  return { ...plan, retain, measurement, boundary, history }
}

// rc.2 compactRegion accepts an inclusive span of surface seqs. Preserve the
// active user and the last whole tool batch. After the first span is exhausted,
// earlier settled batches of a long task can be summarized independently.
export function compactableSpan(session, plan, userId, batchIds = []) {
  const nodes = session.surface.nodes
  const measured = plan.measurement?.nodes
  if (!nodes?.length || !session.deriveEventMessage || !session.eventAt) return
  if (measured && (nodes.length !== measured.length || nodes.some((seq, i) => measured[i].seq !== seq))) {
    throw new Error('DSH changed while pricing the retained history')
  }
  const messages = nodes.map(seq => session.deriveEventMessage(session.eventAt(seq)))
  const start = messages[0]?.role === 'system' ? 1 : 0
  const active = messages.findIndex(m => m?.id === userId && m.role === 'user')
  if (userId && active < 0) throw new Error('The current DSH user request is no longer on the active branch')
  const cuts = new Set(), open = new Set()
  for (const [i, m] of messages.entries()) {
    if (!open.size) cuts.add(i)
    if (m?.role === 'assistant') for (const p of m.content) {
      if (p.type === 'tool-call') {
        if (!p.id || open.has(p.id)) throw new Error('Ambiguous DSH tool call')
        open.add(p.id)
      }
    }
    if (m?.role === 'tool' && !open.delete(m.toolCallId)) throw new Error('Unpaired DSH tool result')
  }
  if (open.size) throw new Error('Unsettled DSH tool call')
  let cutoff = nodes.length, tokens = 0
  while (cutoff > start && tokens < plan.retain) {
    cutoff--
    tokens += measured?.[cutoff]?.tokens ?? estimateContent([messages[cutoff]])
  }
  if (!open.size) cuts.add(messages.length)
  for (const id of batchIds) {
    const index = messages.findIndex(m => m?.role === 'tool' && m.toolCallId === id)
    if (index < 0) throw new Error('Missing retained tool receipt')
    cutoff = Math.min(cutoff, index)
  }
  while (cutoff > start && !cuts.has(cutoff)) cutoff--
  let first = start
  if (active >= start) {
    if (active > start && !(active === start + 1 && messages[start].source?.kind === 'compact-checkpoint')) cutoff = Math.min(active, cutoff)
    else first = active + 1
  }
  if (!cuts.has(first)) return
  if (cutoff <= first) {
    // A provider-sized tail may exceed the local serializer's entire budget.
    // Only on a hard limit, try the largest legal span retaining the last
    // node and its whole batch. This still makes at most one summary call.
    if (plan.retain > 1 && (plan.fresh >= plan.local || plan.fresh + plan.output >= plan.provider)) {
      return compactableSpan(session, { ...plan, retain: 1 }, userId, batchIds)
    }
    return
  }
  return { start: nodes[first], end: nodes[cutoff - 1] }
}

export function retentionFailure(message = 'AGY would omit retained history. The request was stopped before generation. Retry after compacting or reducing the input.') {
  return Object.assign(new Error(message), { code: 'AGY_PREFIX_TRIM', status: 413 })
}
