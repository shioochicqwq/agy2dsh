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
