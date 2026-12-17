// Imported only by --retention=... in real-agy-loopback-smoke.mjs. Every
// profile, endpoint and conversation here belongs to this synthetic run.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { pressureTools, summaryTool } from './retention-tools.mjs'

const sha = s => createHash('sha256').update(s).digest('hex')
const text = content => content.filter(p => p.type === 'text').map(p => p.text).join('')
const logical = m => ({ role: m.role, text: text(m.content) })
const describe = ({ role, text }) => ({ role, bytes: Buffer.byteLength(text), sha256: sha(text) })
const markers = s => s.match(/FIXTURE_TURN_\d+_END|FIXTURE_DIGEST_[a-f0-9]{16}_END|PONG/g) ?? []
const usage = [100000, 200000, 300000, 100000, 200000, 300000, 100000, 200000]
const selectedModel = 'gemini-3.1-pro'
const wireModel = 'gemini-3.1-pro-preview'

function binaryHash(file) {
  const hash = createHash('sha256'), buffer = Buffer.alloc(1024 * 1024)
  const fd = openSync(file, 'r')
  try {
    let n
    while ((n = readSync(fd, buffer))) hash.update(buffer.subarray(0, n))
    return hash.digest('hex')
  } finally { closeSync(fd) }
}

// Online backup reads one SQLite snapshot, including committed WAL changes.
// Never copy a live database and its sidecars independently.
export async function snapshotStore(source, dest) {
  assert.ok(!existsSync(dest))
  const db = new DatabaseSync(source, { readOnly: true, timeout: 2000 })
  try { await backup(db, dest) } finally { db.close() }
  const saved = new DatabaseSync(dest, { readOnly: true })
  try {
    assert.equal(saved.prepare('PRAGMA quick_check').get().quick_check, 'ok')
    return saved.prepare('SELECT idx, step_type, status FROM steps ORDER BY idx').all()
  } finally { saved.close() }
}

// The raw model request is the observation point. Require every selected
// message byte-for-byte, in order, and reject repeated or unselected turns.
export function verifyWire(body, messages, label) {
  const parts = body.contents.flatMap(c => c.parts.map(p => p.text ?? ''))
  const wire = parts.join('')
  const expected = messages.flatMap(m => markers(m.text))
  assert.deepEqual(markers(wire), expected, `${label}: missing, duplicate or unselected history`)
  let cursor = 0
  for (const [i, m] of messages.entries()) {
    const pos = wire.indexOf(m.text, cursor)
    assert.ok(m.text.length && pos !== -1, `${label}: incomplete ${m.role} body ${i}, sha256=${sha(m.text)}`)
    cursor = pos + m.text.length
  }
  return { markers: expected, bodies: messages.map(describe) }
}

function validate({ dir, inputs, turns, streams, session, scenario, tools }) {
  const path = join(dir, 'receipts.jsonl')
  const receipts = existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  const main = receipts.filter(r => r.kind === 'main')
  const summaries = receipts.filter(r => r.kind === 'summary')
  const body = r => {
    const bytes = readFileSync(join(dir, `body-${r.n}.json`))
    assert.equal(sha(bytes), r.sha256)
    return JSON.parse(bytes)
  }
  for (const r of receipts) assert.notEqual(r.maximum, 16384, 'AGY attempted its own checkpoint')
  const events = session.snapshotEvents()
  if (scenario === 'tools') {
    assert.equal(streams.length + summaries.length, 0, 'no completed prior turn to summarize')
    assert.ok(main.every(r => r.model === wireModel))
    return tools.validate({ events, main, body, turns })
  }
  if (!tools) assert.ok(!events.some(e => e.type === 'tool/call' || e.type === 'tool/result'))
  const completed = turns.filter(t => t.reason === 'completed').length
  assert.equal(main.length, completed + (tools ? 1 : 0), 'unexpected number of main requests')
  const blocked = ['guard', 'blocked'].includes(scenario)
  if (blocked) {
    assert.equal(turns.at(-1).reason, 'error')
    assert.equal(turns.at(-1).code, 'AGY_PREFIX_TRIM')
    assert.equal(summaries.length + streams.length, 0, 'auto=false issued a summary')
    assert.ok(!receipts.some(r => r.turn === turns.length && r.action !== 'countTokens'), 'blocked turn reached generation')
  } else assert.equal(completed, inputs.length, 'incomplete retention run')

  // Reconstruct the visible sequence at each user admission from the durable
  // replace records. This also handles a second summary of a prior checkpoint.
  const live = [], verified = [], mapped = []
  for (const e of events) {
    if (e.type !== 'user/message' && e.type !== 'assistant/message') continue
    const message = session.deriveEventMessage(e)
    if (!message) continue
    const item = { seq: e.seq, ...logical(message), covered: [] }
    if (tools && message.role === 'assistant' && message.content.some(p => p.type === 'tool-call')) continue
    if (message.source?.kind === 'compact-checkpoint') {
      const record = events.find(r => r.type === 'compaction/summary' && r.data.compactionId === message.source.compactionId)
      assert.ok(record)
      const { shadowedSeqs, provider, model, summary } = record.data
      const call = streams[mapped.length], wire = summaries[mapped.length]
      assert.ok(call && wire, 'missing AGY auxiliary request for Basic checkpoint')
      assert.equal(provider, 'antigravity-acp')
      assert.equal(model, selectedModel)
      assert.equal(wire.model, wireModel)
      assert.equal(call.sessionId, session.id)
      assert.equal(call.provider, provider)
      assert.equal(call.model, model)
      assert.equal(text(summary), wire.answer)
      assert.equal(wire.answer, `FIXTURE_DIGEST_${wire.sha256.slice(0, 16)}_END`)
      assert.ok(item.text.includes(wire.answer))
      const selected = shadowedSeqs.map(seq => session.deriveEventMessage(session.eventAt(seq))).filter(Boolean).map(logical)
      const actual = call.messages.map(logical)
      assert.match(actual.at(-1).text, /CONTEXT CHECKPOINT COMPACTION/)
      assert.deepEqual(actual.slice(0, -1).map(describe), selected.map(describe), 'summary input differs from committed range')
      const checked = verifyWire(body(wire), actual, `summary ${mapped.length + 1}`)
      const at = live.findIndex(l => shadowedSeqs.includes(l.seq))
      assert.ok(at >= 0)
      const replaced = live.splice(at, selected.length, item)
      assert.deepEqual(replaced.map(describe), selected.map(describe))
      item.covered = replaced.flatMap(m => m.covered)
      mapped.push({ seq: e.seq, request: wire.n, provider, model, shadowedSeqs, covered: item.covered, ...checked })
    } else {
      live.push(item)
      if (message.role === 'assistant') {
        assert.equal(item.text.trim(), 'PONG')
        continue
      }
      const index = verified.length
      assert.equal(sha(item.text), sha(inputs[index]), 'original DSH user input changed')
      if (index === completed && blocked) continue
      const wire = main[index]
      assert.equal(wire.turn, index + 1)
      assert.equal(wire.model, wireModel)
      item.covered = [wire.turn]
      const covered = live.flatMap(m => m.covered)
      assert.deepEqual(covered, Array.from({ length: index + 1 }, (_, i) => i + 1))
      const checked = verifyWire(body(wire), live, `main ${wire.turn}`)
      verified.push({ turn: wire.turn, request: wire.n, covered, ...checked })
    }
  }
  assert.equal(verified.length, completed)
  if (blocked) assert.equal(live.at(-1).text, inputs[completed], 'missing full pending user request')
  assert.equal(mapped.length, streams.length)
  assert.equal(mapped.length, summaries.length)
  if (tools) {
    const evidence = tools.validate({ events, main, summaries, mapped, body, turns })
    const final = main[2]
    assert.equal(final.model, wireModel)
    assert.equal(live.at(-1).text.trim(), 'PONG')
    const retained = live.slice(0, -1)
    const checked = verifyWire(body(final), retained, 'tool continuation')
    const covered = retained.flatMap(m => m.covered)
    assert.deepEqual(covered, [1, 2])
    verified.push({ turn: 2, request: final.n, covered, ...checked })
    return { verified, mapped, ...evidence }
  }
  if (scenario === 'agy') assert.ok(mapped.some(m => verified.some(v => v.request > m.request)), 'expected an applied AGY summary')
  if (scenario === 'incoming') {
    const checkpoint = mapped.find(m => m.request > main[1].n && m.request < main[2].n)
    assert.ok(checkpoint && !checkpoint.covered.includes(3), 'new input must trigger compression of earlier history only')
    assert.equal(summaries.find(r => r.n === checkpoint.request).turn, 3)
  }
  return { verified, mapped }
}

export function retentionFixture(scenario) {
  process.umask(0o077)
  process.env.AGY2DSH_DISABLE_LIVE_PROBE = '1'
  const dir = mkdtempSync(join(tmpdir(), `agy2dsh-${scenario}-`))
  console.log(`Synthetic retention evidence ${dir}`)
  const incoming = scenario === 'incoming'
  const afterTool = scenario === 'tool-summary'
  const pressure = incoming ? [1000, 2000, 3000] : afterTool ? [1000, 1000] : scenario === 'tools' ? [1000] :
    scenario === 'branch' ? [1000, 1000, 1000, 1000] : scenario === 'retry' ? usage.slice(0, 4) : usage
  const inputs = pressure.map((_, n) => {
    const bytes = incoming ? [32000, 32000, 120000][n] : afterTool && !n ? 48000 : scenario === 'agy' ? 56000 : 0
    return `body-${n + 1}-`.repeat(Math.ceil(bytes / 7)).slice(0, bytes) + `FIXTURE_TURN_${n + 1}_END`
  })
  const workers = new Map(), streams = [], turns = [], snapshots = []
  let workerId = 0
  const write = (name, data) => writeFileSync(join(dir, name), JSON.stringify(data) + '\n')
  // The native estimate is 30,817 before this result and 40,825 afterwards.
  // A 3.2% threshold on the 1,048,576 provider window lies between them.
  const options = { headroomTokens: 128, maxTokens: 2048, retainTokens: 1, auto: !['blocked', 'guard'].includes(scenario),
    ...(incoming ? { thresholdRatio: .035 } : afterTool ? { thresholdRatio: .032 } : scenario === 'agy' ? { thresholdRatio: .04 } : {}) }
  return {
    dir,
    worker(file) {
      if (!workers.has(file)) workers.set(file, binaryHash(file))
      write('workers.json', [...workers.values()])
      return ++workerId
    },
    async run({ ctx, anchor, cwd, raw, root, TokenMeter, BasicCompactionEngine, load, sample, marker, probeData }) {
      raw.stateFile = join(root, 'bindings.json')
      raw.compactor.nativeAutoCompactOverride = '250000'
      const fallback = scenario.endsWith('fallback')
      if (fallback) Object.assign(raw.compactor, { fallbackEnabled: scenario === 'fallback', fallbackProvider: 'fixture', fallbackModel: 'verified' })
      const stores = join(raw.acp.geminiDir, 'antigravity-cli', 'conversations')
      const capture = async (label, currentId) => {
        if (!existsSync(stores)) return
        for (const name of readdirSync(stores).filter(n => /^[\da-f-]{36}\.db$/.test(n))) {
          // Previously retired stores do not change. Save every new worker
          // (including short-lived summaries) and the live turn's own store.
          if (name !== `${currentId}.db` && snapshots.some(s => s.file.endsWith(`-${name}`))) continue
          const file = `${label}-${name}`
          const steps = await snapshotStore(join(stores, name), join(dir, file))
          snapshots.push({ file, steps })
          write('snapshots.json', snapshots)
        }
      }
      const entry = process.argv[1]
      try {
        // Resolve the same installed host modules as the actual DSH entry.
        process.argv[1] = anchor
        await ctx.plugin(await import('../../src/index.mjs'), raw)
        await ctx.plugin(await import('../../src/dsh-plugin/llm-provider.mjs'))
        await ctx.plugin(TokenMeter)
        await ctx.plugin(BasicCompactionEngine, options)
        await ctx.plugin(await import('../../src/dsh-plugin/compaction.mjs'))
        assert.ok(ctx.get('compaction') instanceof BasicCompactionEngine)
        assert.equal(ctx.get('agy2dsh').config.acp.geminiDir, raw.acp.geminiDir)
        await ctx.plugin(await import('../../src/dsh-plugin/agent-factory.mjs'))
        const handle = await ctx.agents.create({ sessionId: 'fixture-retention', meta: { cwd, agentPreset: 'agy-native' },
          agentOptions: { provider: 'antigravity-acp', model: selectedModel } })
        const { agent } = handle
        await using cleanup = new AsyncDisposableStack()
        cleanup.defer(() => handle.dispose())
        if (fallback) {
          const { createUserMessage, LlmAdapter } = await load('dsh-llm')
          const session = agent.session
          session.append('turn/start', { turn: 1 })
          const selection = []
          for (let i = 0; i < 6; i++) {
            const text = i && i < 5 ? `FIXTURE_TURN_${i}_END` + 'abc1234567'.repeat(30000) : `OUTSIDE_${i}`
            const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
            if (i && i < 5) selection.push(message)
            session.append('user/message', message, { surfaceOp: 'append' })
          }
          await ctx.sessions.flush(session)
          const nodes = [...session.surface.nodes]
          write('turn.json', { turn: 1, usage: 1000 })
          write('inputs.json', { scenario, selection })
          let delegated = 0
          ctx.llm.registerAdapter(['fixture'], new class extends LlmAdapter {
            async resolveModel(provider, id) { return { provider, id, name: id, context: { contextWindow: 1048576 } } }
            async *stream(o) {
              delegated++
              assert.equal(o.purpose, 'compaction')
              assert.deepEqual(o.messages.slice(0, -1).map(logical).map(describe), selection.map(logical).map(describe))
              assert.match(logical(o.messages.at(-1)).text, /CONTEXT CHECKPOINT COMPACTION/)
              write('fallback.json', o.messages)
              const text = 'Verified fallback summary'
              yield { type: 'block-start', index: 0, blockType: 'text' }
              yield { type: 'text-delta', index: 0, text }
              yield { type: 'block-end', index: 0, block: { type: 'text', text } }
              yield { type: 'finish', reason: { kind: 'stop' } }
            }
          }())
          ctx.on('llm/stream', (o, next) => {
            if (o.provider !== 'antigravity-acp' || o.purpose !== 'compaction') return next()
            write('summary-inputs.json', o.messages)
            const source = next()
            return (async function* () {
              for await (const chunk of source) {
                if (chunk.type === 'finish') {
                  write('finish.json', chunk.reason)
                  await capture('auxiliary')
                }
                yield chunk
              }
            })()
          })
          const request = ctx.compaction.compactRegion(nodes[1], nodes[4], agent, new AbortController().signal)
          if (scenario === 'fallback') assert.ok(await request)
          else await assert.rejects(request)
          session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
          await ctx.sessions.flush(session)
          const finish = JSON.parse(readFileSync(join(dir, 'finish.json')))
          assert.ok(snapshots.some(s => s.steps.some(row => row.step_type === 17)))
          if (scenario === 'no-fallback') assert.equal(finish.failure?.code, 'AGY_PREFIX_TRIM')
          else assert.equal(finish.kind, 'stop')
          const records = session.snapshotEvents().filter(e => e.type === 'compaction/summary')
          assert.equal(delegated, Number(scenario === 'fallback'))
          assert.equal(records.length, delegated)
          if (records.length) {
            const { provider, model, shadowedSeqs } = records[0].data
            assert.deepEqual({ provider, model, shadowedSeqs }, { provider: 'fixture', model: 'verified', shadowedSeqs: nodes.slice(1, 5) })
          } else assert.deepEqual([...session.surface.nodes], nodes)
          const path = join(dir, 'receipts.jsonl')
          const http = !existsSync(path) ? [] : readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line))
          assert.ok(http.every(r => r.kind !== 'main' && r.kind !== 'summary'))
          const result = { scenario, delegated, agySummaryRequests: 0, selection: selection.map(logical).map(describe), summaries: records.length }
          write('verified.json', result)
          console.log(JSON.stringify({ scenario, delegated, summaries: records.length }))
          return
        }
        // Inject a missed forecast to exercise the final binary guard through
        // real ACP, including its unusual warning followed by end_turn.
        if (scenario === 'guard' || scenario === 'retry') agent._planAdmission = async () => {}
        if (scenario === 'retry') {
          const bind = agent._rebindCompactedSession.bind(agent)
          agent._rebindCompactedSession = async (...args) => {
            if (args[3]) await capture('rejected', agent.nativeId)
            return bind(...args)
          }
        }
        const tools = afterTool ? summaryTool({ ctx, agent, sample, marker, write }) :
          scenario === 'tools' && pressureTools({ ctx, agent, sample, marker, probeData, geminiDir: raw.acp.geminiDir })
        if (tools) inputs[inputs.length - 1] = tools.input
        write('inputs.json', { scenario, pressure, inputs, options, script: tools?.script })
        ctx.on('llm/stream', (o, next) => {
          if (o.purpose !== 'compaction') return next()
          const { sessionId, provider, model, messages } = o
          streams.push({ sessionId, provider, model, messages })
          write('summary-inputs.json', streams)
          const source = next()
          return (async function* () {
            let captured = false
            for await (const chunk of source) {
              if (!captured && chunk.type === 'text-delta') {
                captured = true
                await capture(`summary-${streams.length}`)
              }
              yield chunk
            }
          })()
        })
        let current = agent, seed
        for (const [index, input] of inputs.entries()) {
          const turn = index + 1
          if (scenario === 'branch') {
            if (turn === 2) seed = agent.session.snapshotEvents()
            if (turn === 3) {
              const child = await ctx.agents.create({ sessionId: 'fixture-child', seed, inheritedEventCount: seed.length,
                meta: { cwd, parentSession: agent.session.id, isSeeded: true, agentPreset: 'agy-native' },
                agentOptions: { provider: 'antigravity-acp', model: selectedModel } })
              cleanup.defer(() => child.dispose())
              current = child.agent
            }
            if (turn === 4) {
              const { createUserMessage } = await load('dsh-llm')
              const seq = current.session.surface.nodes[0]
              const edited = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'EDITED_FIXTURE_TURN_9_END' }] })
              current.session.append('user/message', edited, { sourceEventSeqs: [seq], surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq } })
              current.model.select({ provider: 'antigravity-acp', model: 'gemini-4-neon' })
            }
          }
          if (afterTool && turn === 2) tools.observe()
          write('turn.json', { turn, usage: pressure[index], script: turn === inputs.length ? tools?.script : undefined })
          current.send(input)
          await current.whenIdle()
          await ctx.sessions.flush(current.session)
          const events = current.session.snapshotEvents()
          const reason = events.findLast(e => e.type === 'turn/end')?.data.reason
          const { usedTokens, contextWindow } = current.nativeStatus ?? {}
          turns.push({ turn, reason: reason?.kind, code: reason?.error?.code, generation: current.generation,
            nativeId: current.nativeId, usedTokens, contextWindow, summaries: streams.length })
          if (!index) write('models.json', agent.configOptions.find(o => o.category === 'model')?.options.map(o => o.value) ?? [])
          write('turns.json', turns)
          await capture(`turn-${turn}`, current.nativeId)
          if (reason?.kind !== 'completed') break
        }
        assert.ok(snapshots.length, 'no SQLite snapshots')
        if (scenario === 'branch') {
          const main = readFileSync(join(dir, 'receipts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(r => r.kind === 'main')
          assert.equal(main.length, 4)
          assert.equal(streams.length, 0)
          assert.equal(new Set(turns.map(r => r.nativeId)).size, 3)
          assert.equal(main[3].model, 'gemini-4-neon')
          const verified = main.map((r, i) => {
            const bytes = readFileSync(join(dir, `body-${r.n}.json`))
            assert.equal(sha(bytes), r.sha256)
            const history = [[], [inputs[0]], [inputs[0]], ['EDITED_FIXTURE_TURN_9_END', inputs[2]]][i]
            return verifyWire(JSON.parse(bytes), [...history.flatMap(text => [{ role: 'user', text }, { role: 'assistant', text: 'PONG' }]),
              { role: 'user', text: inputs[i] }], `branch ${i}`)
          })
          write('verified.json', { verified })
          console.log(JSON.stringify({ scenario, verified: verified.length, snapshots: snapshots.length }))
          return
        }
        if (scenario === 'guard' || scenario === 'retry') assert.ok(snapshots.some(s => s.steps.some(row => row.step_type === 17)))
        const result = validate({ dir, inputs, turns, streams, session: agent.session, scenario, tools })
        write('verified.json', result)
        console.log(JSON.stringify({ scenario, turns: turns.length, verified: result.verified.length,
          summaries: result.mapped.length, snapshots: snapshots.length, blocked: turns.at(-1).code,
          toolCalls: result.toolCalls, mcpRuns: result.mcpRuns }))
      } finally { process.argv[1] = entry }
    },
  }
}
