// Same human command and native CompactionEngine as DSH 0.3.0-rc.2.
// Only the presentation of a failed operation and pending ACP restore differ.
import { compactionFailure } from './compaction-errors.mjs'

export const name = 'agy2dsh-command-compact'
export const inject = ['commands', 'compaction']

export async function executeCompact(ctx, invocation) {
  if (invocation.rawInput.trim()) return { kind: 'error', text: 'Usage: /compact (no arguments)' }
  const { agent, signal, commandId } = invocation
  try {
    const restored = await agent.retryPendingCompaction?.(signal)
    if (restored) return { kind: 'success', text: 'Restored the previously compacted AGY context.' }
    const result = await ctx.compaction.compactNow(agent, signal, commandId)
    return result === null
      ? { kind: 'success', text: 'No compactable history yet.' }
      : { kind: 'success', text: 'Compacted ' + result.shadowedSeqs.length + ' history items (~' + result.shadowedTokenCount + ' tokens).', sourceEventSeq: result.summarySeq }
  } catch (error) {
    if (signal.aborted) return { kind: 'error', text: 'Compaction cancelled.' }
    const failure = await compactionFailure(error, ctx.compaction, agent)
    return { kind: 'error', text: failure.message }
  }
}

export function apply(ctx) {
  const active = new Set()
  const handler = invocation => {
    const operation = executeCompact(ctx, invocation)
    active.add(operation)
    const retire = () => active.delete(operation)
    operation.then(retire, retire)
    return operation
  }
  ctx.effect(function* () {
    yield async () => { await Promise.allSettled(active) }
    yield ctx.commands.register({
      definitionId: '@deepseek-ai/dsh-command-compact',
      name: 'compact',
      description: 'Compact older conversation history',
      handler,
    })
  }, 'command-compact lifecycle')
}
