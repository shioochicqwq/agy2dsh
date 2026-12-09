/**
 * Independent third-party DSH CompactionEngine plugin (ZERO agy2dsh-specific code).
 *
 * Implements the standard `@deepseek-ai/dsh-compaction` (`ctx.compaction`) contract:
 *   - `compactIfNeeded(agent, trigger, signal)`
 *   - `compactNow(agent, signal, sourceCommandId)`
 *   - `compactRegion(start, end, agent, signal)`
 *   - Hooks `agent/pre-step` for automatic pressure compaction when surface nodes exceed threshold.
 */
import { randomUUID } from 'node:crypto'

export const name = 'acme-third-party-compactor'
export const inject = []

export function createAcmeCompactionEngine({
  ctx,
  CompactionEngine,
  compactCheckpointSource,
  createUserMessage,
  pressureThresholdMessages = 4,
  summaryPrefix = '[ACME-COMPACTOR-SUMMARY]',
  failOnCompact = false,
}) {
  const calls = []

  class AcmeCompactionEngine extends CompactionEngine {
    constructor(c) {
      super(c)
      this.calls = calls
      if (typeof c.on === 'function') {
        c.on('agent/pre-step', async ({ agent, signal }, next) => {
          await this.compactIfNeeded(agent, 'pressure', signal)
          return next()
        })
      }
    }

    async compactIfNeeded(agent, trigger, signal) {
      const surface = agent.session.deriveMessages()
      const nonSystem = surface.filter((m) => m.role !== 'system')
      if (trigger === 'pressure' && nonSystem.length < pressureThresholdMessages) {
        return null
      }
      return await this._doCompact(agent, trigger, signal)
    }

    async compactNow(agent, signal, sourceCommandId) {
      return await agent.runMaintenance(async (maintSignal) => {
        return await this._doCompact(agent, 'manual', maintSignal ?? signal, sourceCommandId)
      })
    }

    async compactRegion(start, end, agent, signal) {
      return await this._doCompact(agent, 'region', signal, undefined, { start, end })
    }

    async _doCompact(agent, trigger, signal, sourceCommandId, explicitRange) {
      signal?.throwIfAborted()
      const session = agent.session
      const allEvents = session.snapshotEvents()
      const eventBySeq = new Map(allEvents.map((e) => [e.seq, e]))
      const visible = session.surface.nodes
        .map((seq) => ({ seq, event: eventBySeq.get(seq) }))
        .filter((n) => n.event && n.event.type !== 'system/message')
      if (visible.length === 0) return null

      const firstSeq = explicitRange?.start ?? visible[0].seq
      const lastSeq = explicitRange?.end ?? visible[visible.length - 1].seq
      const shadowedSeqs = visible.map((n) => n.seq)
      const compactionId = `acme_cmp_${randomUUID()}`

      const startEv = session.append('compaction/start', {
        compactionId,
        ...(sourceCommandId ? { sourceCommandId } : {}),
        turn: null,
      })

      if (failOnCompact) {
        session.append('compaction/end', {
          compactionId,
          ...(sourceCommandId ? { sourceCommandId } : {}),
          turn: null,
          error: 'acme compactor simulated failure',
        })
        throw new Error('acme compactor simulated failure')
      }

      const snippet = visible
        .map((n) => {
          const msg = n.event?.data?.message ?? n.event?.data
          const txt = (msg?.content ?? [])
            .filter((b) => b.type === 'text')
            .map((b) => b.text)
            .join(' ')
          return `${msg?.role ?? n.event.type}: ${txt.slice(0, 80)}`
        })
        .join(' | ')

      const summaryBlocks = [
        { type: 'text', text: `${summaryPrefix} (${trigger}, ${shadowedSeqs.length} msgs): ${snippet}` },
      ]

      const summaryEv = session.append('compaction/summary', {
        compactionId,
        ...(sourceCommandId ? { sourceCommandId } : {}),
        summary: summaryBlocks,
        shadowedRange: { start: firstSeq, end: lastSeq },
        shadowedSeqs,
        shadowedTokenCount: shadowedSeqs.length * 100,
        provider: agent.options?.provider || 'unknown',
        model: agent.options?.model || 'unknown',
      })

      const replacementMsg = createUserMessage({
        content: summaryBlocks,
        source: compactCheckpointSource(compactionId),
      })
      session.append('user/message', replacementMsg, {
        surfaceOp: {
          op: 'replace',
          startSeq: firstSeq,
          endSeq: lastSeq,
        },
        sourceEventSeqs: [...shadowedSeqs, startEv.seq, summaryEv.seq],
      })

      const endEv = session.append('compaction/end', {
        compactionId,
        ...(sourceCommandId ? { sourceCommandId } : {}),
        turn: null,
      })

      const record = {
        compactionId,
        trigger,
        startSeq: startEv.seq,
        summarySeq: summaryEv.seq,
        endSeq: endEv.seq,
        summary: summaryBlocks,
        shadowedRange: { start: firstSeq, end: lastSeq },
        shadowedSeqs,
        shadowedTokenCount: shadowedSeqs.length * 100,
      }
      calls.push(record)
      return record
    }
  }

  return { AcmeCompactionEngine, calls }
}
