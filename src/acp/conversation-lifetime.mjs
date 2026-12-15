import { inspectNativeBackgroundTasks } from './agy-protocol-adapter.mjs'
import { conversationStorePath, deleteConversation } from './conversation-store.mjs'
import { extractAgyReplayPayload } from './reconcile.mjs'

/** Only the store may authorize deletion. A detached worker can leave native jobs running. */
export async function collectConversations(store, remove = deleteConversation) {
  return await store?.collect?.(async ({ nativeId, geminiDir, appDataDir }) => {
    const jobs = inspectNativeBackgroundTasks(nativeId, { geminiDir, appDataDir, strict: true })
    if (jobs.some(task => task.status === 'running' || task.status === 'stopping')) return false
    return await remove(geminiDir, nativeId, appDataDir)
  })
}

/** Retain all replay points, including those inherited by a DSH branch before its first request. */
export function retainReplayHistory(store, sessionId, messages, profile, retained = new Set()) {
  if (!store?.retain || !sessionId || !messages) return
  for (const message of messages) {
    const nativeId = extractAgyReplayPayload(message)?.conversationId
    if (!nativeId || retained.has(nativeId)) continue
    try { conversationStorePath(profile.geminiDir, nativeId, profile.appDataDir) } catch { continue }
    store.retain(sessionId, { ...profile, nativeId, kind: 'history' }, { scope: 'history' })
    retained.add(nativeId)
  }
}

// rc.2's session/disposed (also forwarded as api-session/removed) is just
// detachment. Only an explicit deletion plus a definitive persistence miss
// may retire the durable references. Re-check live handles after the await.
export async function releaseDeletedSession(ctx, store, id) {
  if (typeof id !== 'string' || !id.trim()) throw new TypeError('Expected a deleted DSH session ID')
  const sessions = ctx.get?.('sessions')
  const persistence = ctx.get?.('sessionPersistence')
  const active = () => sessions.get(id) || ctx.get('agents')?.get?.(id)
  if (!sessions?.get || !persistence?.stat || active()) return false
  const expectedRevision = store.get(id)?.revision ?? 0
  if (await persistence.stat(id) !== undefined || ctx.get('sessionPersistence') !== persistence ||
      ctx.get('sessions') !== sessions || active()) return false
  const deleted = store.delete(id, { expectedRevision })
  await collectConversations(store)
  return deleted
}
