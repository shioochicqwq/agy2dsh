import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { conversationStorePath } from '../../src/acp/conversation-store.mjs'
import { readNativeReference } from '../../src/acp/native-sources.mjs'
import { stepMarker } from '../../src/acp/step-chunks.mjs'

const hash = s => createHash('sha256').update(s).digest('hex')
const text = m => m.content.map(p => p.text ?? '').join('')

// The raw ACP result is only a description. DSH's public replacement must
// point both to the original SQLite bytes and to the admitted host image.
export async function verifyNativeImage({ results, session, agent, attachments, png }) {
  assert.equal(results.length, 2, `expected one repair, issues=${JSON.stringify(agent.nativeStatus.sourceIssues?.map(i => i.code))}`)
  const [original, replacement] = results
  assert.deepEqual(original.data.message.content, [{ type: 'text', text: 'Showing binary file of type image/png' }])
  assert.deepEqual(replacement.sourceEventSeqs, [original.seq])
  assert.equal(replacement.data.message.id, original.data.message.id)
  const visible = session.deriveMessages().filter(m => m.role === 'tool')
  assert.equal(visible.length, 1)
  assert.equal(visible[0].id, original.data.message.id)
  const images = visible[0].content.filter(p => p.type === 'image')
  assert.equal(images.length, 1)
  const ref = images[0].attachment
  assert.deepEqual(replacement.data.meta, original.data.meta)
  const refs = agent.stateStore.get(session.id).nativeReferences.filter(r => r.type === 'media' && r.attachmentId === ref.attachmentId &&
    r.callId === original.data.message.toolCallId && r.messageId === original.data.message.id)
  assert.equal(refs.length, 1)
  const [source] = refs
  assert.equal(source.nativeId, agent.nativeId)
  assert.equal(source.mediaType, 'image/png')
  assert.ok(agent.nativeReferences.some(r => r.attachmentId === ref.attachmentId && r.sha256 === source.sha256))
  const raw = readNativeReference({ ...agent._nativeProfile(), nativeId: agent.nativeId }, source)
  assert.equal(raw.data.toString('base64'), png)
  assert.equal(source.sha256, hash(raw.data))
  const stored = await attachments.readImage(ref)
  assert.equal(stored.ref.mediaType, 'image/webp')
  assert.equal(stored.data.length, ref.bytes)
  assert.equal(`sha256:${hash(stored.data)}`, ref.attachmentId)
  console.log(JSON.stringify({ original: source.sha256, pngBytes: raw.data.length, normalized: ref.attachmentId,
    webpBytes: ref.bytes, sourceSeq: original.seq, replacementSeq: replacement.seq }))
}

// Keep the tool below the native 48k split threshold. Only the added result
// should take the old history and native overhead across the DSH threshold.
export function summaryTool({ ctx, sample, marker, agent, write }) {
  const input = 'Call the fixture MCP once and report the failure. FIXTURE_TURN_2_END'
  const output = `FIXTURE_MCP_BEGIN${'0123456789'.repeat(4000)}FIXTURE_MCP_END`
  writeFileSync(sample, output)
  ctx.provide('approval', { request: async ({ reason }) => reason?.includes('large') ? 'allowed-once' : 'rejected' })
  const script = [{ usage: 1000, call: { name: 'mcp_fixture_large', args: { toolSummary: 'Get the synthetic sample once' } } }]
  const stops = []
  return {
    input, script,
    observe() {
      // Attach only after the first turn has started the real ACP worker. The
      // native gate still decides whether a Stop is a retirement receipt.
      const hooks = agent.invocationHooks
      const arm = hooks.arm
      hooks.arm = options => {
        const gate = arm(options)
        const accept = gate.accept
        gate.accept = (event, socket) => {
          const result = accept.call(gate, event, socket)
          if (event.hookEventName === 'Stop' && gate.retire()) {
            assert.ok(event.terminationReason === 'TERMINAL_CUSTOM_HOOK' && event.fullyIdle === true)
            stops.push({ nativeId: gate.nativeId, fullyIdle: true, reason: event.terminationReason })
            write('stops.json', stops)
          }
          return result
        }
        return gate
      }
    },
    validate({ events, main, summaries, mapped, body, turns }) {
      assert.equal(turns[0].summaries, 0)
      assert.equal(turns[1].generation, turns[0].generation + 1)
      assert.notEqual(turns[0].nativeId, turns[1].nativeId)
      assert.deepEqual(stops.map(s => s.nativeId), [turns[0].nativeId])
      assert.equal(mapped.length, 1)
      assert.deepEqual(mapped[0].covered, [1])
      const [summary] = summaries
      assert.equal(summary.turn, 2)
      assert.ok(main[1].n < summary.n && summary.n < main[2].n, 'expected summary after tool and before continuation')
      assert.deepEqual(main.map(m => m.turn), [1, 2, 2])
      assert.deepEqual(main.map(m => m.answer), ['PONG', script[0].call.name, 'PONG'])
      assert.deepEqual(main.map(m => m.promptTokens), [1000, 1000, 1000])
      assert.deepEqual(main.map(m => m.stops), [0, 0, 1])
      assert.equal(summary.stops, 1, 'AGY summary sent before Stop')
      assert.ok(Number.isInteger(summary.worker) && main.every(m => Number.isInteger(m.worker) && m.worker !== summary.worker))
      assert.equal(main[0].worker, main[1].worker)
      assert.doesNotMatch(JSON.stringify(body(summary).contents), /FIXTURE_TURN_2_END|FIXTURE_MCP_BEGIN|functionCall|functionResponse/)
      const calls = events.filter(e => e.type === 'tool/call')
      const results = events.filter(e => e.type === 'tool/result')
      assert.equal(calls.length, 1)
      assert.equal(results.length, 1)
      assert.ok(calls[0].seq < results[0].seq && results[0].seq < mapped[0].seq)
      assert.equal(readFileSync(marker, 'utf8'), 'x')
      const { message, meta } = results[0].data
      const id = calls[0].data.callId
      assert.equal(message.toolCallId, id)
      assert.ok(message.isError && meta.agy.status === 'failed')
      assert.equal(hash(text(message)), hash(output))
      const parts = body(main[2]).contents.flatMap(c => c.parts)
      const pairs = parts.flatMap(p => p.functionCall ?? p.functionResponse ?? [])
      assert.deepEqual(pairs.map(p => p.id), [id, id])
      assert.equal(pairs[0].name, pairs[1].name)
      assert.ok(pairs[0].args && pairs[1].response.error.includes(output))
      assert.equal(JSON.stringify(parts).split('FIXTURE_MCP_BEGIN').length, 2)
      return { toolCalls: 1, mcpRuns: 1, toolResult: { id, isError: true, sha256: hash(output) }, stops }
    },
  }
}

// Same check for the stock split probe and the full pressure fixture. The
// model sees one error response plus labelled model text, never two results.
export function projectedError(parts, group) {
  assert.ok(group?.isError && group.partCount > 1)
  const bodies = [], steps = []
  let previous = -1
  for (const { partIndex, stepSha256, sha256 } of group.parts) {
    const marker = stepMarker({ ...group, partIndex })
    const matches = p => (p.text ?? p.functionResponse?.response?.error ?? '').includes(marker)
    const index = parts.findIndex(matches)
    assert.ok(index > previous && index === parts.findLastIndex(matches))
    previous = index
    const part = parts[index]
    if (partIndex) assert.ok(part.role === 'model' && part.text && !part.functionCall && !part.functionResponse)
    else assert.equal(part.functionResponse.id, group.callId)
    const raw = part.text ?? part.functionResponse.response.error
    const payload = raw.slice(raw.indexOf(marker))
    const body = payload.slice(marker.length)
    assert.ok(Buffer.byteLength(payload) <= 48_000 && hash(payload) === stepSha256 && hash(body) === sha256)
    steps.push(Buffer.byteLength(payload))
    bodies.push(body)
  }
  assert.equal(steps.length, group.partCount)
  return { reconstructed: bodies.join(''), steps }
}

export function pressureTools({ ctx, sample, marker, probeData, geminiDir, agent }) {
  const input = 'Read the first sample, inspect the failing MCP result, then read the final sample once. FIXTURE_TURN_1_END'
  const short = 'FIRST_SHORT_TOOL_END', late = 'LAST_SHORT_TOOL_END'
  writeFileSync(`${sample}.short`, short)
  writeFileSync(sample, probeData)
  writeFileSync(`${sample}.late`, late)
  ctx.provide('approval', { request: async ({ reason }) => reason?.includes('large') ? 'allowed-once' : 'rejected' })
  const script = [
    { usage: 1000, call: { name: 'read_file', args: { Path: `${sample}.short` } } },
    { usage: 300000, call: { name: 'mcp_fixture_large', args: { toolSummary: 'Get the synthetic sample once' } } },
    { usage: 300000, call: { name: 'read_file', args: { Path: `${sample}.late` } } },
  ]
  return {
    input, script,
    validate({ events, main, body, turns }) {
      assert.equal(turns.length, 1)
      assert.equal(turns[0].reason, 'completed')
      assert.ok(agent.generation > 1, 'expected a fresh generation after tool pressure')
      const data = type => events.filter(e => e.type === type).map(e => e.data)
      assert.equal(data('turn/start').length, 1)
      assert.deepEqual(data('user/message').map(text), [input])
      assert.equal(text(data('assistant/message').at(-1).message).trim(), 'PONG')
      const result = data('tool/result'), calls = data('tool/call')
      const ids = calls.map(c => c.callId)
      assert.equal(new Set(ids).size, 3)
      assert.equal(ids.length, 3)
      assert.deepEqual(result.map(r => r.message.toolCallId), ids)
      assert.deepEqual(result.map(r => r.meta.agy.name), script.map(s => s.call.name))
      assert.deepEqual(result.map(r => r.message.isError), [false, true, false])
      assert.deepEqual(result.map(r => r.meta.agy.status), ['completed', 'failed', 'completed'])
      assert.ok(text(result[0].message).includes(short) && text(result[2].message).includes(late))
      assert.equal(hash(text(result[1].message)), hash(probeData))
      assert.equal(readFileSync(marker, 'utf8'), 'x', 'MCP execution count')
      assert.deepEqual(main.map(r => r.answer), [...script.map(s => s.call.name), 'PONG'])
      assert.deepEqual(main.map(r => r.promptTokens), [...script.map(s => s.usage), 1000])
      const records = readFileSync(`${conversationStorePath(geminiDir, agent.nativeId)}.checkpoints`, 'utf8')
        .trim().split('\n').map(line => JSON.parse(line))
      const group = records.flatMap(r => r.projection?.groups ?? []).find(g => g.callId === ids[1])
      const verified = main.map((receipt, i) => {
        const parts = body(receipt).contents.flatMap(c => c.parts.map(p => ({ ...p, role: c.role })))
        const user = parts.filter(p => p.role === 'user').map(p => p.text ?? '').join('')
        assert.ok(user.includes(input) && user.split('FIXTURE_TURN_1_END').length === 2, `user omitted or duplicated at ${i + 1}`)
        const calls = parts.flatMap(p => p.functionCall ?? [])
        const replies = parts.flatMap(p => p.functionResponse ?? [])
        assert.deepEqual(calls.map(c => c.id), ids.slice(0, i))
        assert.deepEqual(replies.map(r => r.id), ids.slice(0, i))
        const checked = replies.map(({ name, response }, j) => {
          assert.equal(name, calls[j].name)
          assert.equal(typeof response.error === 'string', j === 1)
          const parsed = j === 1 ? projectedError(parts, group) : { reconstructed: response.output }
          assert.equal(hash(parsed.reconstructed), hash(text(result[j].message)), `result ${j + 1} at request ${i + 1}`)
          return { id: ids[j], name, isError: j === 1, steps: parsed.steps, sha256: hash(parsed.reconstructed) }
        })
        return { request: receipt.n, userSha256: hash(input), pairs: checked }
      })
      return { verified, mapped: [], toolCalls: ids.length, mcpRuns: 1, group }
    },
  }
}
