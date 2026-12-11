import { createHash } from 'node:crypto'

import { replayPrompt } from '../acp/reconcile.mjs'

/** Backend-independent checkpoint identity, using the public DSH surface. */
export function latestNativeCheckpoint(session) {
  if (typeof session.deriveMessages !== 'function') return null
  const messages = session.deriveMessages() ?? []
  const hasCheckpoint = new Set(messages.filter((m) => m.source?.kind === 'compact-checkpoint').map((m) => m.source.compactionId))
  if (!hasCheckpoint.size) return null
  const latest = session.snapshotEvents?.().findLast((event) =>
    event.type === 'compaction/end' && !event.data.error && hasCheckpoint.has(event.data.compactionId))
  return latest ? { id: latest.data.compactionId, messages } : null
}

/** Bind a previously verified native wire prefix to a committed DSH replacement.
 * The capture comes from the transport owner, not ACP display text or HTTP JSON.
 * No checkpoint is marked applied here: a request rewrite is not an ACP rebind.
 */
export function committedStepProjection(session, capture) {
  if (capture?.session !== session || !Array.isArray(capture.nodes) || !capture.nodes.length ||
      !Array.isArray(capture.prefix) || !capture.prefix.length) return undefined
  const latest = latestNativeCheckpoint(session)
  if (!latest) return undefined
  const events = session.snapshotEvents()
  const end = events.findLastIndex(e => e.type === 'compaction/end' && e.data.compactionId === latest.id && !e.data.error)
  let summary
  for (let i = end - 1; i >= 0; i--) {
    const event = events[i]
    if (event.data.compactionId !== latest.id) continue
    if (event.type === 'compaction/summary') summary = event
    if (event.type === 'compaction/start' || summary) break
  }
  const shadowed = summary?.data.shadowedSeqs
  if (!Array.isArray(shadowed) || shadowed.length !== capture.nodes.length ||
      shadowed.some((seq, index) => seq !== capture.nodes[index])) return undefined
  // The wire projection only replaces a leading conversation span. Keep a
  // separately declared system message out of it, even when DSH has one.
  const first = latest.messages.find(message => message.role !== 'system')
  if (first?.role !== 'user' || first.source?.compactionId !== latest.id ||
      first.source?.kind !== 'compact-checkpoint' || !first.content?.length ||
      !first.content.every(block => block.type === 'text' && typeof block.text === 'string')) return undefined
  return {
    owner: capture.owner, target: capture.target, model: capture.model,
    compactionId: latest.id, prefix: capture.prefix,
    summary: first.content.map(block => block.text).join('\n'),
  }
}

/** Replay all retained history as history, including the summary when the
 * surface ends in a user message. Use the same multimodal ACP codec as the
 * DSH-native provider; never elevate old user/tool text into a system prompt. */
export async function nativeReplayPrompt(messages, next, resolveImage) {
  return replayPrompt(next ? [...messages, next] : messages, {
    historyLength: messages.length,
    resolveImage,
  })
}

export function nativeBindingKey({ mode, cwd, extraWritable }) {
  return createHash('sha256').update(JSON.stringify([mode, cwd, [...extraWritable].sort()])).digest('hex')
}
