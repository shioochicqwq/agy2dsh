import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fixture, hello } from './fixtures/sqlite-seed.mjs'
import { BRIDGE_AGENT_NAME, startDefaultBridgeTransport } from '../src/acp/agy-bridge-host.mjs'
import { apply as applyRoot } from '../src/index.mjs'
import { AGY_PROVIDER_ID, normalizeConfig } from '../src/config.mjs'
import { createAgyLlmAdapter } from '../src/dsh-plugin/llm-provider.mjs'

const configOptions = [{
  id: 'model', type: 'select', category: 'model', currentValue: 'gemini-4-neon',
  options: [{ value: 'gemini-4-neon', name: 'Gemini' }],
}]
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const collect = async (stream) => {
  const out = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

test('bridge enables prefix guarding only for policies that require DSH takeover, never for keep-agy', async (t) => {
  const f = fixture(t)
  for (const [policy, expectedGuard] of [
    ['ask', true],
    ['dsh-recompact', true],
    ['keep-agy', false],
    ['invalid-policy', true],
  ]) {
    let captured
    const adapter = createAgyLlmAdapter(normalizeConfig({
      acp: { geminiDir: f.cwd, executable: '/unused/agy' },
      compactor: { nativeCheckpointPolicy: policy },
    }), {
      enableLiveProbe: false,
      startTransport: async (opts) => {
        captured = opts
        const exit = Promise.withResolvers()
        return {
          exited: exit.promise,
          close: () => exit.resolve(0),
          mcpChannelMode: 'unified',
          connection: {
            initialize: async () => ({
              ...hello,
              agentInfo: { name: 'Antigravity ACP Server', version: '1.6.0' },
            }),
            newSession: async () => ({ sessionId: f.seed(BRIDGE_AGENT_NAME), configOptions }),
            closeSession: async () => ({}),
            loadSession: async ({ sessionId }) => ({ sessionId, configOptions }),
            setSessionConfigOption: async () => ({ configOptions }),
            cancel: async () => {},
            prompt: async ({ sessionId }, onUpdate) => {
              opts.onUpdate({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } })
              return { stopReason: 'end_turn' }
            },
          },
        }
      },
    })
    try {
      const chunks = await collect(adapter.stream({
        sessionId: `sess-${policy}`,
        provider: AGY_PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: [user('hi')],
      }))
      assert.equal(chunks.at(-1).reason.kind, 'stop', JSON.stringify(chunks.at(-1)))
      assert.ok(captured, `transport options for ${policy}`)
      assert.equal(captured.guardPrefix, expectedGuard, `guardPrefix for ${policy}`)
      const normalized = normalizeConfig({ compactor: { nativeCheckpointPolicy: policy } }).compactor.nativeCheckpointPolicy
      assert.equal(captured.nativeCheckpointPolicy, normalized)
    } finally {
      await adapter.disposeAll()
    }
  }
})

test('startDefaultBridgeTransport maps nativeCheckpointPolicy/guardPrefix without forcing keep-agy', async (t) => {
  const f = fixture(t)
  const cases = [
    [{ nativeCheckpointPolicy: 'keep-agy' }, false],
    [{ nativeCheckpointPolicy: 'ask' }, true],
    [{ nativeCheckpointPolicy: 'dsh-recompact' }, true],
    [{}, false],
    [{ guardPrefix: true }, true],
    [{ guardPrefix: false, nativeCheckpointPolicy: 'ask' }, false],
  ]
  for (const [policyOptions, expectedGuard] of cases) {
    let captured
    const transport = await startDefaultBridgeTransport({
      geminiDir: f.cwd,
      mcpChannelMode: 'unified',
      prepareWorker: async () => ({ path: '/fake/agy' }),
      ...policyOptions,
      connect: (options) => {
        captured = options
        return {
          pid: 1234,
          finished: Promise.resolve(0),
          close() {},
          request: async () => ({}),
          notify() {},
          respond() {},
        }
      },
    })
    try {
      assert.equal(captured.guardPrefix, expectedGuard, JSON.stringify(policyOptions))
    } finally {
      transport.close()
    }
  }
})

function createFakeAgy(t, { delayMs = 0, failFirst = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agy2dsh-prepare-dedupe-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const geminiDir = join(root, '.gemini')
  const appDataDir = 'antigravity-cli'
  const tokenDir = join(geminiDir, appDataDir)
  mkdirSync(tokenDir, { recursive: true })
  writeFileSync(join(tokenDir, 'antigravity-oauth-token'), JSON.stringify({
    auth_method: 'oauth',
    token: { access_token: 'fixture-token', expiry: new Date(Date.now() + 60 * 60_000).toISOString() },
  }))
  const counterFile = join(root, 'agy-invocations.log')
  writeFileSync(counterFile, '')
  const controlFile = join(root, 'control.json')
  writeFileSync(controlFile, JSON.stringify({ delayMs, failFirst }))
  const ddlUrl = new URL('./fixtures/sqlite-seed.mjs', import.meta.url).href
  const protoUrl = new URL('../src/acp/protobuf.mjs', import.meta.url).href
  const executable = join(root, 'fake-agy.mjs')
  const script = `#!${process.execPath}
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
const args = process.argv.slice(2)
const counterFile = ${JSON.stringify(counterFile)}
const controlFile = ${JSON.stringify(controlFile)}
if (args[0] === '--version') {
  appendFileSync(counterFile, 'version\\n')
  process.stdout.write('1.5.28\\n')
  process.exit(0)
}
appendFileSync(counterFile, 'acp\\n')
const acpCount = readFileSync(counterFile, 'utf8').split('\\n').filter(line => line === 'acp').length
const { delayMs = 0, failFirst = false } = JSON.parse(readFileSync(controlFile, 'utf8'))
const flag = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : fallback
}
const geminiDir = flag('--gemini-dir')
const appDataDir = flag('--app-data-dir', 'antigravity-cli')
const cwd = process.cwd()
const { ddl } = await import(${JSON.stringify(ddlUrl)})
const { proto } = await import(${JSON.stringify(protoUrl)})
const createDatabase = (id, badSchema) => {
  const dir = join(geminiDir, appDataDir, 'conversations')
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, id + '.db'))
  try {
    if (badSchema) {
      db.exec('CREATE TABLE foo (x INTEGER); PRAGMA user_version = 99;')
      return
    }
    db.exec(ddl)
    const trajectoryId = randomUUID()
    const uri = pathToFileURL(cwd).href
    db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 17)').run(trajectoryId, id)
    db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', proto(
      [1, proto([1, uri])], [3, randomUUID()], [4, proto([1, 'agy2dsh-bridge'])], [6, id], [7, uri],
    ))
  } finally {
    db.close()
  }
}
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n')
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', async (chunk) => {
  buffer += chunk
  let newline
  while ((newline = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (!line) continue
    const message = JSON.parse(line)
    if (message.method === 'initialize') {
      if (delayMs) await sleep(delayMs)
      send({ id: message.id, result: {
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.28' },
        agentCapabilities: { loadSession: true },
      } })
    } else if (message.method === 'session/new') {
      if (delayMs) await sleep(delayMs)
      const id = randomUUID()
      createDatabase(id, failFirst && acpCount === 1)
      send({ id: message.id, result: { sessionId: id } })
    } else if (message.method === 'session/close') {
      send({ id: message.id, result: {} })
    } else if (message.id !== undefined) {
      send({ id: message.id, error: { code: -32601, message: 'unsupported' } })
    }
  }
})
process.stdin.resume()
`
  writeFileSync(executable, script, { mode: 0o755 })
  chmodSync(executable, 0o755)
  const acpInvocations = () => readFileSync(counterFile, 'utf8').split('\n').filter(line => line === 'acp').length
  const config = normalizeConfig({
    stateFile: join(root, 'state.json'),
    acp: { executable, geminiDir, appDataDir },
  })
  return { root, executable, geminiDir, appDataDir, counterFile, config, acpInvocations }
}

test('prepare() deduplicates concurrent callers, isolates caller aborts, and runs selfCheck only once', { timeout: 20_000 }, async (t) => {
  const { config, executable, acpInvocations } = createFakeAgy(t, { delayMs: 120 })
  const service = applyRoot({}, config)
  t.after(() => service.stateStore.close())

  const first = new AbortController()
  const second = new AbortController()
  const third = new AbortController()
  const p1 = service.prepareRuntime(first.signal)
  const p2 = service.prepareRuntime(second.signal)
  service.refreshModels()
  const p3 = service.prepareRuntime(third.signal)
  first.abort()
  await assert.rejects(p1, (error) => error?.name === 'AbortError')
  const [r2, r3] = await Promise.all([p2, p3])
  assert.equal(r2.path, executable)
  assert.equal(r2.version, '1.5.28')
  assert.equal(r3.path, executable)
  assert.equal(r3.sqlite.state, 'verified')
  assert.equal(service.status().sqlite.state, 'verified')
  assert.equal(service.stateStore.getVerifiedAgyVersion(), '1.5.28')
  assert.equal(acpInvocations(), 1, 'concurrent prepare/refreshModels/prepareWorker callers must share one self-check')
})

test('prepare() clears in-flight state after shared failure so a later call can retry', { timeout: 20_000 }, async (t) => {
  const { config, executable, acpInvocations } = createFakeAgy(t, { failFirst: true })
  const service = applyRoot({}, config)
  t.after(() => service.stateStore.close())

  const p1 = service.prepareRuntime()
  const p2 = service.prepareRuntime()
  await assert.rejects(p1, (error) => error?.code === 'AGY_SQLITE_SCHEMA_INCOMPATIBLE')
  await assert.rejects(p2, (error) => error?.code === 'AGY_SQLITE_SCHEMA_INCOMPATIBLE')
  assert.equal(service.status().sqlite.state, 'incompatible')
  assert.equal(service.status().sqlite.code, 'AGY_SQLITE_SCHEMA_INCOMPATIBLE')
  assert.equal(acpInvocations(), 1)
  assert.equal(service.stateStore.getVerifiedAgyVersion(), undefined)

  const retried = await service.prepareRuntime()
  assert.equal(retried.path, executable)
  assert.equal(retried.sqlite.state, 'verified')
  assert.equal(service.status().sqlite.state, 'verified')
  assert.equal(service.stateStore.getVerifiedAgyVersion(), '1.5.28')
  assert.equal(acpInvocations(), 2)
})
