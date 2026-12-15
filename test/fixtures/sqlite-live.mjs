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
import { AgyAcpAgent } from '../../src/dsh-plugin/acp-agent.mjs'
import { normalizeConfig } from '../../src/config.mjs'

const [binary, fixture, output] = process.argv.slice(2).map(p => resolve(p))
const root = mkdtempSync(join(output, 'bridge-'))
const cwd = join(root, 'workspace')
const geminiDir = join(root, '.gemini')
mkdirSync(cwd)
mkdirSync(join(geminiDir, 'antigravity-cli'), { recursive: true })
writeFileSync(join(geminiDir, 'antigravity-cli/settings.json'), '{"modelProvider":"gemini"}')
const server = spawn('/usr/bin/python3', [fileURLToPath(new URL('./agy-loopback-gemini.py', import.meta.url)),
  '--save-contents', root], { env: { HOME: root, PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'inherit'] })
const lines = createInterface({ input: server.stdout })
const hash = s => createHash('sha256').update(s).digest('hex')
const log = data => console.log(JSON.stringify(data))
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const read = n => JSON.parse(readFileSync(join(root, `contents-${n}.json`)))
const count = () => readdirSync(root).filter(name => name.startsWith('contents-')).length
const stateFile = join(root, 'state.json')
let stateStore = new AgyStateStore(stateFile)
const opts = { provider: 'antigravity-acp', model: 'gemini-4-neon', reasoningEffort: 'low', sessionId: 'fixture', system: 'SQLITE_BRIDGE_PERSONA' }
const { messages } = JSON.parse(readFileSync(fixture))
const check = { role: 'user', content: 'CHECK_SQLITE_PRODUCT' }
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
  stateStore.set = (key, value) => {
    const record = save(key, value)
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
  const rejected = await Array.fromAsync(host.stream({ ...opts, messages: [{ role: 'user', content: 'x'.repeat(300000) }, check] }, { cwd }))
  assert.equal(rejected.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(count(), 4)
  log({ consecutiveUsers: pair.map(m => Buffer.byteLength(m.content)), oversizedRejectedBeforeDispatch: true })
  await run([check])
  const agent = n => JSON.parse(readFileSync(join(root, `agent-${n}.json`)))
  const reference = Array.from({ length: count() - 4 }, (_, i) => agent(i + 5)).find(a => a.tools.length)
  for (const n of [1, 2, 3, 4]) {
    assert.deepEqual(agent(n).tools, reference.tools)
    assert.ok(!agent(n).tools.includes('run_command'))
    assert.ok(JSON.stringify(agent(n).system).includes(opts.system))
  }
  log({ bridge: true, initializedWithoutRequests: true, bridgeTools: reference.tools, persona: true, referenceRequests: count() - 4 })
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
} finally {
  await host?.dispose()
  server.kill()
}
