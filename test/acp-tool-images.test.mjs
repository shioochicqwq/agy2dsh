import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeAcpUsage } from '../src/acp/agy-protocol-adapter.mjs'

test('ACP usage is flattened to DSH TokenUsage so projections never receive NaN', () => {
  const usage = normalizeAcpUsage({
    inputTokens: 10273, outputTokens: 32, cachedReadTokens: 0, cachedWriteTokens: 0,
    thoughtTokens: 25, totalTokens: 10305,
  }, 'gemini-4-hydrogen')
  assert.deepEqual(usage, {
    inputTokens: 10273, outputTokens: 32, cacheReadTokens: 0, cacheWriteTokens: 0,
    reasoningTokens: 25, totalTokens: 10305,
  })
  assert.equal('messageUsage' in usage, false)
  assert.equal('turnUsage' in usage, false)
  for (const value of Object.values(usage)) assert(Number.isFinite(value))
})
