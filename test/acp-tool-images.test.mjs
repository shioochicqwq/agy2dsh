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

test('ACP disjoint totals take precedence over a coincidental match of cache and thought counts', () => {
  const raw = { inputTokens: 1902, cachedReadTokens: 200, outputTokens: 202, thoughtTokens: 200 }
  const expected = {
    inputTokens: 1902, cacheReadTokens: 200, cacheWriteTokens: 0,
    outputTokens: 202, reasoningTokens: 200, totalTokens: 2304,
  }
  assert.deepEqual(normalizeAcpUsage({ ...raw, totalTokens: 2304 }), expected)
  assert.deepEqual(normalizeAcpUsage(raw), expected)
  assert.deepEqual(normalizeAcpUsage({
    input_tokens: 1802, cached_read_tokens: 280, cache_write_tokens: 20,
    output_tokens: 202, reasoning_tokens: 200, total_tokens: 2304,
  }), { ...expected, inputTokens: 1802, cacheReadTokens: 280, cacheWriteTokens: 20 })
})

test('ACP only rebuckets inclusive input or separate thoughts when the reported total proves it', () => {
  const raw = { inputTokens: 800, outputTokens: 120, cachedWriteTokens: 20, thoughtTokens: 80 }
  const expected = { inputTokens: 780, outputTokens: 120, cacheReadTokens: 0, cacheWriteTokens: 20, reasoningTokens: 80 }
  assert.deepEqual(normalizeAcpUsage({ ...raw, totalTokens: 920 }), { ...expected, totalTokens: 920 })
  assert.deepEqual(normalizeAcpUsage({ ...raw, totalTokens: 1000 }), { ...expected, outputTokens: 200, totalTokens: 1000 })
  assert.deepEqual(normalizeAcpUsage({ ...raw, totalTokens: 1020 }), { ...expected, inputTokens: 800, outputTokens: 200, totalTokens: 1020 })
  assert.deepEqual(normalizeAcpUsage({ ...raw, totalTokens: 940 }), { ...expected, inputTokens: 800, totalTokens: 940 })
  assert.deepEqual(normalizeAcpUsage({ ...raw, totalTokens: 921 }), { ...expected, inputTokens: 800 })
})
