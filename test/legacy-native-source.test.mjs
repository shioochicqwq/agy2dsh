import assert from 'node:assert/strict'
import test from 'node:test'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { installLegacyNativeSource, legacyNativeView, normalizeLegacyUsageEvents } from '../src/dsh-plugin/legacy-native-source.mjs'

const id = 'legacy-bound'
const route = { provider: 'antigravity-acp', model: 'gemini-3.1-pro' }
function sample() {
  return [
    { type: 'session', id, version: 4, agentPreset: 'agy-native' },
    { type: 'request/header', data: { header: { config: { ...route } } } },
    { type: 'assistant/message', surfaceOp: 'append', data: { stream: [], message: {
      role: 'assistant', content: [{ type: 'tool-call', id: 'c1', arguments: '{}' }], source: { ...route },
    } } },
    { type: 'user/message', data: { source: { kind: 'compact-checkpoint', compactionId: 's' } } },
  ]
}
const plain = rows => Buffer.from(rows.map(row => JSON.stringify(row) + '\n').join(''))

for (const compression of ['none', 'zstd']) test(`0.3.0 Native recovery preserves original ${compression} journal and only fills assistant source kind`, async () => {
  const rows = sample()
  const original = compression === 'none' ? plain(rows) : Buffer.concat(rows.map(row => zstdCompressSync(plain([row]))))
  const copy = Buffer.from(original)
  const view = await legacyNativeView(original, id, compression)
  assert.deepEqual(original, copy)
  rows[2].data.message.source.kind = 'model'
  assert.deepEqual(compression === 'none' ? view : zstdDecompressSync(view), plain(rows))
  assert.equal(await legacyNativeView(view, id, compression), undefined)
  const torn = original.subarray(0, -1)
  if (compression === 'none') assert.equal(await legacyNativeView(torn, id, compression), undefined)
  else await assert.rejects(legacyNativeView(torn, id, compression))
})

test('foreign, ambiguous, mismatched and explicitly attributed records are excluded', async () => {
  for (const change of [r => r[0].agentPreset = 'standard', r => r[0].id = 'other', r => r[0].version = 3,
    r => r[1].data.header.config.model = 'other', r => r[2].data.message.source.kind = 'plugin',
    r => r[2].data.message.source.extra = true, r => r[2].surfaceOp = 'replace', r => r.splice(1, 1)]) {
    const rows = sample()
    change(rows)
    assert.equal(await legacyNativeView(plain(rows), id, 'none'), undefined)
  }
})

test('recovery requires the pinned refusal and native binding, preserves revision and revalidates', async () => {
  const refusal = new Error('session', { cause: new Error('format v4 message requires a producer-owned source kind') })
  let bound, calls = 0, decode, failure = refusal
  const original = plain(sample())
  class Storage {
    compression = 'none'
    hasStoredJsonl() {}
    decodeStoredLog(path, key, bytes, revision) {
      calls++
      assert.deepEqual([path, key, revision], ['journal', id, 'r1'])
      if (bytes === original) throw failure
      return { recoveredTail: [], bytes }
    }
  }
  installLegacyNativeSource({ accessor: (_, descriptor) => { decode = descriptor.get(new Storage()) } }, { get: () => bound })
  const open = () => decode('journal', id, original, 'r1')
  await assert.rejects(open(), refusal)
  bound = { nativeId: 'old' }
  failure = new Error('unrelated')
  await assert.rejects(open(), failure)
  assert.equal(calls, 2)
  failure = refusal
  assert.match((await open()).bytes.toString(), /"kind":"model"/)
  assert.equal(calls, 4)
})

test('legacy nested ACP usage is normalized in memory without changing stored events', () => {
  const nested = {
    messageUsage: { inputTokens: 10273, outputTokens: 32, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 25 },
    turnUsage: { uncachedInputTokens: 10273, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 32, reasoningTokens: 25, totalTokens: 10305 },
    promptTokens: 10273,
  }
  const event = {
    seq: 10, type: 'assistant/message', data: {
      turn: 1, step: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      stream: [{ type: 'chunk', chunk: { type: 'usage', usage: nested } }],
      usage: nested,
    },
  }
  const events = [event]
  const normalized = normalizeLegacyUsageEvents(events)
  assert.notEqual(normalized, events)
  const usage = normalized[0].data.usage
  assert.deepEqual(usage, {
    inputTokens: 10273, outputTokens: 32, cacheReadTokens: 0, cacheWriteTokens: 0,
    reasoningTokens: 25, totalTokens: 10305,
  })
  assert.equal('messageUsage' in usage || 'turnUsage' in usage, false)
  assert.equal(normalized[0].data.stream[0].chunk.usage.inputTokens, 10273)
  assert.equal(event.data.usage, nested)
  assert.equal(event.data.stream[0].chunk.usage, nested)
  assert.equal(events[0], event)
  const flatEvent = {
    type: 'assistant/message', data: {
      usage: { inputTokens: 1, outputTokens: 2 },
      stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } } }],
      message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    },
  }
  assert.equal(normalizeLegacyUsageEvents([flatEvent])[0], flatEvent)
})
