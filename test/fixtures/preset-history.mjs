// Loaded only in the first integration-test Web process. Use DSH's storage
// service so recovery has to read real persisted headers and selection events.
export const inject = ['sessionData', 'sessionPersistence']

export async function apply(ctx, { cwd, sessions }) {
  for (const { sessionId, presetId } of sessions) {
    const changed = presetId === 'agy-optimized-preview'
    const seed = [{
      type: 'session/title', seq: 0, time: Date.now(),
      data: { title: `Original ${presetId}`, messageSeqs: [], source: { kind: 'user' } },
    }]
    if (changed) seed.push({ type: 'agent-preset/selected', seq: 1, time: Date.now(), data: { agentPreset: presetId } })
    const data = await ctx.sessionData.create(sessionId, { cwd, agentPreset: changed ? 'agy-native' : presetId }, { seed })
    try { await data.flush() } finally { await data.close() }
  }
}
