/** Reuse DSH's immutable file store and the public payload emitted by tool-present.
 * Only the authenticated, mounted session receives this event. No tool result or
 * assistant transcript is fabricated, and we do not give the UI AGY data paths.
 */
export async function presentNativeArtifact(ctx, session, turn, nativeId, artifact, isCurrent) {
  const store = ctx?.get?.('attachments')
  if (!store?.saveFile || !store?.fileHostPath || !isCurrent()) return false
  const callId = `agy-artifact:${nativeId}:${artifact.name}:${artifact.revision}`
  const alreadyPresented = session.snapshotEvents?.().some(
    (event) => event?.type === 'deliverables/presented' && event.data?.callId === callId,
  )
  if (alreadyPresented) return true
  const ref = await store.saveFile({ data: Buffer.from(artifact.markdown, 'utf8'), name: artifact.name })
  const path = store.fileHostPath(ref)
  if (!path || !isCurrent()) return false
  session.append('deliverables/presented', {
    turn, callId,
    files: [{ path, ...(artifact.summary ? { description: artifact.summary } : {}) }],
  })
  return true
}
