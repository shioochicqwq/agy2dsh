// Opt-in, original AGY binary + local Gemini capture. Supply only synthetic input.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { AgyBridgeHost } from '../../src/acp/agy-bridge-host.mjs'
import { openAgyAcp } from '../../src/acp/agy-acp.mjs'
import { conversationStorePath } from '../../src/acp/conversation-store.mjs'
import { AgyStateStore } from '../../src/acp/state-store.mjs'
import { planTurn, transcriptDigest } from '../../src/acp/reconcile.mjs'
import { stepMarker } from '../../src/acp/step-chunks.mjs'
import { AgyAcpAgent } from '../../src/dsh-plugin/acp-agent.mjs'
import { normalizeConfig } from '../../src/config.mjs'

const [binary, fixture, output] = process.argv.slice(2).map(p => p === '-' ? p : resolve(p))
const root = mkdtempSync(join(output, 'bridge-'))
const cwd = join(root, 'workspace')
const geminiDir = join(root, '.gemini')
mkdirSync(cwd)
mkdirSync(join(geminiDir, 'antigravity-cli'), { recursive: true })
writeFileSync(join(geminiDir, 'antigravity-cli/settings.json'), '{"modelProvider":"gemini"}')
const server = spawn('/usr/bin/python3', [fileURLToPath(new URL('./agy-loopback-gemini.py', import.meta.url)),
  '--save-contents', root, '--max-requests', '24'], { env: { HOME: root, PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'inherit'] })
const lines = createInterface({ input: server.stdout })
const hash = s => createHash('sha256').update(s).digest('hex')
const log = data => console.log(JSON.stringify(data))
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const read = n => JSON.parse(readFileSync(join(root, `contents-${n}.json`)))
const count = () => readdirSync(root).filter(name => name.startsWith('contents-')).length
const stateFile = join(root, 'state.json')
let stateStore = new AgyStateStore(stateFile)
const opts = { provider: 'antigravity-acp', model: 'gemini-4-neon', reasoningEffort: 'low', sessionId: 'fixture', system: 'SQLITE_BRIDGE_PERSONA' }
// Pass '-' for a self-contained synthetic run independent of research archives.
const messages = fixture === '-' ? Array.from({ length: 8 }, (_, i) => ({
  role: i % 2 ? 'assistant' : 'user',
  content: `<<<IMPORT_${i}_HEAD>>>` + '汉a'.repeat(6200) + `<<<IMPORT_${i}_MID>>>` + 'b'.repeat(26000) + `<<<IMPORT_${i}_END>>>`,
})) : JSON.parse(readFileSync(fixture)).messages
const check = { role: 'user', content: 'CHECK_SQLITE_PRODUCT' }

function assertWire(n, id, bodies, input) {
  const store = conversationStorePath(geminiDir, id)
  const receipt = JSON.parse(readFileSync(`${store}.checkpoints`, 'utf8').split('\n')[0])
  const contents = read(n)
  const records = contents.flatMap(({ role, parts }) => parts.map(part => ({ role, part,
    text: part.text ?? part.functionResponse?.response?.output ?? part.functionResponse?.response?.error ?? '' })))
  assert.ok(!records.some(r => r.text.includes('<truncated ')))
  assert.equal(receipt.projection.version, 1)
  assert.equal(receipt.projection.groups.length, bodies.length)
  for (const [i, group] of receipt.projection.groups.entries()) {
    if (input) {
      assert.equal(group.role, input[group.messageIndex].role)
      assert.equal(Boolean(group.parts.at(-1).dispatch), group.messageIndex === input.length - 1)
    }
    const buffers = []
    let previous = -1
    for (const { partIndex, sha256, bytes, stepSha256 } of group.parts) {
      const marker = stepMarker({ ...group, partIndex })
      const pos = records.findIndex(r => r.text.includes(marker))
      assert.ok(pos > previous && pos === records.findLastIndex(r => r.text.includes(marker)), `missing or duplicate part ${partIndex}`)
      previous = pos
      const { part, text, role } = records[pos]
      if (group.role === 'tool' && !partIndex) {
        assert.equal(part.functionResponse.id, group.callId)
        assert.ok(group.isError ? part.functionResponse.response.error : part.functionResponse.response.output)
      } else {
        assert.ok(part.text && !part.functionCall && !part.functionResponse)
        assert.equal(role, ['assistant', 'tool'].includes(group.role) ? 'model' : 'user')
      }
      const payload = role === 'user' ? text.slice('<USER_REQUEST>\n'.length, text.indexOf('\n</USER_REQUEST>'))
        : text.slice(text.indexOf(marker))
      assert.equal(hash(payload), stepSha256)
      const body = Buffer.from(payload.slice(payload.indexOf(marker) + marker.length)).subarray(0, bytes)
      assert.equal(hash(body), sha256)
      buffers.push(body)
    }
    assert.equal(hash(Buffer.concat(buffers)), hash(bodies[i]))
    assert.equal(hash(bodies[i]), group.sha256)
  }
  log({ verifiedWire: n, groups: receipt.projection.groups.map(g => ({ role: g.role, bytes: g.bytes,
    parts: g.partCount, dispatch: Boolean(g.parts.at(-1).dispatch), sha256: g.sha256 })) })
}
let host
try {
  const endpoint = await new Promise(resolve => lines.once('line', resolve))
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/)
  const executable = join(root, 'agy')
  const quote = s => "'" + s.replaceAll("'", "'\\''") + "'"
  writeFileSync(executable, `#!/bin/sh\nexec env -i HOME=${quote(root)} PATH=/usr/bin:/bin HTTPS_PROXY=http://127.0.0.1:9 NO_PROXY=127.0.0.1 AGY_CLI_DISABLE_AUTO_UPDATE=1 GEMINI_API_KEY=fixture GOOGLE_GEMINI_BASE_URL=${endpoint} ${quote(binary)} "$@"\n`, { mode: 0o700 })
  const start = () => new AgyBridgeHost({ geminiDir, executable, stateStore, turnTimeoutMs: 30_000,
    resolveImage: async ref => { assert.equal(ref.attachmentId, 'png'); return { data: png, mimeType: 'image/png' } } })
  const run = async input => {
    const chunks = await Array.fromAsync(host.stream({ ...opts, messages: input }, { cwd }))
    const finish = chunks.at(-1)
    log({ finish, id: host.conversationId, requests: count() })
    assert.equal(finish.reason.kind, 'stop')
    assert.ok(finish.replayState.response.checkpoint)
    return { role: 'assistant', content: chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''),
      source: { replayState: finish.replayState } }
  }
  const assertText = n => {
    const contents = read(n)
    const flat = JSON.stringify(contents)
    assert.ok(!/<truncated |OLD_TEMPLATE|PONG|conversation-checkpoint/.test(flat))
    const checks = messages.map(({ role, content }, i) => {
      assert.equal(contents[i].role, role === 'user' ? 'user' : 'model')
      const text = contents[i].parts.map(p => p.text).join('')
      const at = text.indexOf(content)
      assert.ok(at >= 0 && flat.split(JSON.stringify(content).slice(1, -1)).length === 2, `body ${i}`)
      const actual = text.slice(at, at + content.length)
      assert.equal(hash(actual), hash(content))
      const markers = actual.match(/<<<IMPORT_[^>]+>>>/g)
      assert.equal(markers?.length, 3)
      return { i, role, bytes: Buffer.byteLength(actual), sha256: hash(actual), markers }
    })
    log({ request: n, checks })
  }
  log({ root })
  // Stop after a fully configured session/load, before any session/prompt.
  const cancel = new AbortController()
  const save = stateStore.set.bind(stateStore)
  stateStore.set = (key, value, options) => {
    const record = save(key, value, options)
    if (value.bridgeImport) cancel.abort()
    return record
  }
  host = start()
  const stopped = await Array.fromAsync(host.stream({ ...opts, messages: [...messages, check], signal: cancel.signal }, { cwd }))
  await host.dispose()
  assert.ok(cancel.signal.aborted && count() === 0)
  stateStore = new AgyStateStore(stateFile)
  const before = stateStore.get(opts.sessionId).bridgeImport
  log({ interrupted: stopped.at(-1).reason.kind, requests: count(), before: before.checkpoint, id: before.conversationId })
  host = start()
  const first = await run([...messages, check])
  assert.equal(count(), 1)
  assertText(1)
  const initial = host.conversationId
  assert.equal(initial, before.conversationId)
  assert.equal(stateStore.get(opts.sessionId).bridgeImport, null)
  const store = conversationStorePath(geminiDir, initial)
  const receipt = JSON.parse(readFileSync(`${store}.checkpoints`, 'utf8').split('\n')[0])
  assert.equal(receipt.digest, transcriptDigest(messages))
  assert.deepEqual(receipt.checkpoint, { steps: 8, generations: 0, executions: 0 })
  await host.dispose()
  host = start()
  const next = [...messages, check, first, { role: 'user', content: 'CHECK_FORK' }]
  assert.equal(planTurn(next).kind, 'restore')
  await run(next)
  assert.notEqual(host.conversationId, initial)
  assert.equal(count(), 2)
  assertText(2)
  const fork = conversationStorePath(geminiDir, host.conversationId)
  const firstRecord = JSON.parse(readFileSync(`${fork}.checkpoints`, 'utf8').split('\n')[0])
  assert.equal(firstRecord.digest, first.source.replayState.response.digest)
  assert.ok(/CHECK_SQLITE_PRODUCT.*MOCK_AGY_BYOK_OK.*CHECK_FORK/.test(JSON.stringify(read(2))))
  const image = { type: 'image', attachment: { attachmentId: 'png', mediaType: 'image/png' } }
  const call = (id, name, args) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
  const result = (id, text, isError = false) => ({ role: 'tool', toolCallId: id, isError,
    content: [{ type: 'text', text }, ...(id === 'b' ? [image] : [])] })
  const args = { Path: '/old/ws-prefix', flags: [1, true], extra: { size: 2 } }
  const long = '/old/ws /old/ws-prefix ' + '汉'.repeat(20_000)
  await run([{ role: 'user', content: [{ type: 'text', text: '/old/ws /old/ws-prefix' }, image] },
    { role: 'assistant', content: [call('a', 'read_file', args)] },
    { role: 'assistant', content: [call('b', 'other', { two: 2 })] },
    result('a', 'Result /old/ws'), result('b', 'Image result'),
    { role: 'assistant', content: [call('c', 'search_files', {})] }, result('c', 'Test error', true),
    { role: 'assistant', content: long }, check])
  assert.equal(count(), 3)
  const parts = read(3).flatMap(c => c.parts)
  const calls = parts.flatMap(p => p.functionCall ?? [])
  const results = parts.flatMap(p => p.functionResponse ?? [])
  assert.deepEqual(calls.map(c => c.id), ['a', 'b', 'c'])
  assert.deepEqual(calls[0].args, args)
  assert.deepEqual(calls.map(c => c.name), ['read_file', 'other', 'search_files'])
  assert.deepEqual(calls.map(c => [c.id, c.name]), results.map(c => [c.id, c.name]))
  assert.equal(results[0].response.output, 'Result /old/ws')
  assert.equal(results[1].response.output, 'Image result')
  assert.equal(results[1].parts[0].inlineData.data, png)
  assert.equal(parts.find(p => p.inlineData).inlineData.data, png)
  assert.ok(results[2].response.error.includes('Test error'))
  assert.ok(parts.some(p => p.text === long))
  const db = new DatabaseSync(conversationStorePath(geminiDir, host.conversationId), { readOnly: true })
  try { assert.equal(db.prepare('SELECT count(*) n FROM steps WHERE step_type=132').get().n, 3) } finally { db.close() }
  log({ requests: count(), calls: calls.length, results: results.length, images: 2, longAssistantBytes: Buffer.byteLength(long),
    longAssistantHash: hash(long), toolStatus: ['success', 'success', 'error'] })
  const pair = ['a', 'b'].map(key => ({ role: 'user', content: key.repeat(124990) + `END_${key}` }))
  await run([...pair, check])
  assert.equal(count(), 4)
  for (const [i, m] of pair.entries()) {
    assert.equal(read(4)[i].role, 'user')
    assert.ok(read(4)[i].parts.some(p => p.text?.includes(m.content)))
  }
  const rejected = await Array.fromAsync(host.stream({ ...opts, messages: [{ role: 'assistant',
    content: [call('oversize', 'read_file', { path: 'x'.repeat(190001) })] }, result('oversize', 'done'), check] }, { cwd }))
  assert.equal(rejected.at(-1).reason.failure.code, 'AGY_STEP_TOO_LARGE')
  assert.equal(count(), 4)
  log({ consecutiveUsers: pair.map(m => Buffer.byteLength(m.content)), oversizedArgumentsRejectedBeforeDispatch: true })
  await run([check])
  const agent = n => JSON.parse(readFileSync(join(root, `agent-${n}.json`)))
  const reference = Array.from({ length: count() - 4 }, (_, i) => agent(i + 5)).find(a => a.tools.length)
  for (const n of [1, 2, 3, 4]) {
    assert.deepEqual(agent(n).tools, reference.tools)
    assert.ok(!agent(n).tools.includes('run_command'))
    assert.ok(JSON.stringify(agent(n).system).includes(opts.system))
  }
  log({ bridge: true, initializedWithoutRequests: true, bridgeTools: reference.tools, persona: true, referenceRequests: count() - 4 })
  const fresh = '汉😀abc'.repeat(30000)
  assert.equal(Buffer.byteLength(fresh), 300000)
  const many = '😀漢xyz'.repeat(52500)
  const nearLimit = '  先'.repeat(75900) + ' \r\n'
  const update = ' update 😀\n'.repeat(17200)
  const reply = 'toolA:😀漢'.repeat(10600)
  const failed = 'toolB:失败'.repeat(10600)
  const assistant = '答复😀123'.repeat(17000)
  const bigArgs = { ...args, data: 'λ'.repeat(33000) }
  for (const [input, bodies] of [
    [[{ role: 'user', content: fresh }], [fresh]],
    [[{ role: 'user', content: many }, check], [many]],
    [[{ role: 'user', content: nearLimit }], [nearLimit]],
    [[{ role: 'user', content: 'history' }, { role: 'system', content: update },
      { role: 'developer', content: update }, check], [update, update]],
    [[{ role: 'user', content: 'history' }, { role: 'system', content: update }], [update]],
    [[{ role: 'user', content: 'history' }, { role: 'developer', content: update }], [update]],
    [[{ role: 'user', content: 'read-history' }, { role: 'assistant', content: [{ type: 'text', text: assistant },
      call('b', 'read_file', bigArgs), call('c', 'search_files', {})] }, result('b', reply), result('c', failed, true), check],
    [assistant, reply, failed]],
  ]) {
    const before = count()
    await run(input)
    assert.equal(count(), before + 1)
    assertWire(count(), host.conversationId, bodies, input)
  }
  const wire = read(count()).flatMap(c => c.parts)
  const historical = wire.flatMap(p => p.functionCall ?? [])
  assert.deepEqual(historical.map(c => c.id), ['b', 'c'])
  assert.deepEqual(historical[0].args, bigArgs)
  assert.deepEqual(wire.flatMap(p => p.functionResponse?.id ?? []), ['b', 'c'])
  assert.equal(wire.find(p => p.functionResponse?.id === 'b').functionResponse.parts[0].inlineData.data, png)
  await host.dispose()
  // Use the same source bytes through the other production ACP entry. Stop the
  // worker between compaction rebind and the first new user input.
  const events = []
  const session = { id: 'native', header: { cwd }, snapshotEvents: () => [...events],
    append(type, data) { events.push({ type, data }) },
    deriveMessages: () => [...messages, ...events.flatMap(e => e.type === 'user/message' ? [e.data]
      : e.type === 'assistant/message' ? [e.data.message] : [])] }
  const native = () => new AgyAcpAgent({ ctx: {}, session, stateStore: new AgyStateStore(stateFile), presetId: 'agy-native',
    // This reference test deliberately wraps the stock CLI in a network-isolated shell.
    connect: options => openAgyAcp({ ...options, executable }),
    options: { model: opts.model, reasoningEffort: 'low' }, config: normalizeConfig({ acp: { executable, geminiDir } }) })
  const previous = count()
  host = native()
  const conn = await host._ensureConnected()
  host.nativeContextDirty = true
  await host._rebindCompactedSession(conn, AbortSignal.timeout(30_000))
  const candidate = host.nativeId
  assert.equal(host.nativeImport.digest, transcriptDigest(messages))
  await host.dispose()
  assert.equal(count(), previous)
  host = native()
  host.send(check.content)
  await host.whenIdle()
  assert.equal(events.findLast(e => e.type === 'turn/end').data.reason.kind, 'completed')
  assert.equal(host.nativeId, candidate)
  assert.equal(count(), previous + 1)
  assertText(count())
  assert.ok(agent(count()).tools.includes('run_command'))
  assert.ok(host.nativeCheckpoint?.checkpoint.generations === 1)
  log({ ok: true, native: true, beforePrompt: candidate, afterReload: host.nativeId, requests: count() - previous,
    nativeTools: agent(count()).tools.length, checkpoint: host.nativeCheckpoint.checkpoint })
  const nativeBefore = count()
  host.send(fresh)
  await host.whenIdle()
  assert.equal(events.findLast(e => e.type === 'turn/end').data.reason.kind, 'completed')
  assert.deepEqual(events.filter(e => e.type === 'user/message').map(e => hash(e.data.content[0].text)),
    [hash(check.content), hash(fresh)])
  assert.equal(count(), nativeBefore + 1)
  assertWire(count(), host.nativeId, [fresh])
} finally {
  await host?.dispose()
  server.kill()
}
