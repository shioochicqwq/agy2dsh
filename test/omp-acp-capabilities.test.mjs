/**
 * Comprehensive verification of OMP-aligned AGY ACP capabilities in agy2dsh:
 *   1. AGY binary detection, existing-install respect, manifest & SHA-512 integrity check
 *   2. Native Google auth read-only inspection (never copies plaintext tokens) & guidance
 *   3. Loopback TCP NDJSON McpBridge (`--ide-mcp-port`)
 *   4. WAL-safe `node:sqlite` conversation checkpoints & `VACUUM INTO` copy-on-rewind forks
 *   5. DSH transcript reconciliation (digest, planTurn, replay budget, >10 KiB & image split, late tool result)
 *   6. Stateful AgyBridgeHost lifecycle (streaming, tool parking, sibling queue, 165s hold detach,
 *      model + thought_level + effort-suffixed switching, SQLite rewind restore, compaction reseed,
 *      quota 429 & auth failure classification, cancel, and auxiliary one-shot isolation).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { ddl as AGY_DDL, fixture, hello } from './fixtures/sqlite-seed.mjs'
import { one, proto } from '../src/acp/protobuf.mjs'

import {
  AGY_MANIFEST_BASE_URL,
  agyPlatformKey,
  inspectAgyBinary,
  resolveAgyBinary,
  updateAgyBinary,
} from '../src/acp/agy-binary.mjs'
import {
  formatLoginGuidance,
  inspectAgyAuth,
  nativeTokenPath,
} from '../src/acp/agy-auth.mjs'
import { McpBridge, mcpSchemaResourceUri } from '../src/acp/mcp-bridge.mjs'
import {
  conversationStorePath,
  deleteConversation,
  forkConversation,
  readConversationCheckpoint,
  readStoreSnapshot,
} from '../src/acp/conversation-store.mjs'
import {
  REPLAY_TEXT_LIMIT,
  describeToolArguments,
  lateToolResultPrompt,
  ledgerEntries,
  planTurn,
  planCompactionHandoff,
  replayPrompt,
  toolResultDelivery,
  transcriptDigest,
  validateToolArgs,
} from '../src/acp/reconcile.mjs'
import {
  AgyBridgeHost,
  BRIDGE_AGENT_NAME,
  classifyDshFailure,
  formatDeferredMcpPromptSection,
  LAZY_MCP_SERVER_NAME,
  partitionMcpTools,
  resolveAgyModelValue,
} from '../src/acp/agy-bridge-host.mjs'

function createFakeAgySqliteDb(geminiDir, id, { steps = 3, generations = 2, executions = 1 } = {}) {
  const storePath = conversationStorePath(geminiDir, id)
  mkdirSync(join(geminiDir, 'antigravity-cli', 'conversations'), { recursive: true })
  const db = new DatabaseSync(storePath)
  try {
    db.exec(AGY_DDL)
    const trajectoryId = randomUUID()
    const uri = pathToFileURL(geminiDir).href
    db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 17)').run(trajectoryId, id)
    db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)')
      .run('main', proto([1, proto([1, uri])], [3, randomUUID()], [4, proto([1, ''])], [6, id], [7, uri]))
    for (let i = 0; i < steps; i++) {
      const metadata = proto([20, proto([1, trajectoryId], [2, i], [4, id])])
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, 14, 3, ?, ?)')
        .run(i, metadata, proto([5, metadata]))
      db.prepare('INSERT INTO parent_references (idx, data) VALUES (?, ?)').run(i, Buffer.from([i]))
    }
    for (let i = 0; i < generations; i++) {
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(i, proto([1, Buffer.alloc(0)]), 0)
    }
    for (let i = 0; i < executions; i++) {
      db.prepare('INSERT INTO executor_metadata (idx, data) VALUES (?, ?)').run(i, Buffer.from(`exec-${i}`))
    }
  } finally {
    db.close()
  }
  return storePath
}

test('agy-binary respects pre-installed binaries, verifies SHA-512, and rejects untrusted release URLs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-bin-'))
  try {
    assert.equal(await agyPlatformKey('linux', 'x64', { fileExists: () => false }), 'linux_amd64')
    assert.equal(await agyPlatformKey('linux', 'arm64', { fileExists: () => true }), 'linux_arm64_musl')
    assert.equal(await agyPlatformKey('darwin', 'arm64'), 'darwin_arm64')
    assert.equal(await agyPlatformKey('win32', 'x64'), 'windows_amd64')
    assert.equal(await agyPlatformKey('android', 'arm64'), 'android_arm64')

    // Missing binary fails with clear guidance when autoInstall is false
    await assert.rejects(
      () =>
        resolveAgyBinary({
          executable: join(dir, 'nonexistent'),
          managedDir: join(dir, 'managed'),
          autoInstall: false,
          env: { PATH: '' },
          homeDir: dir,
        }),
      /agy2dsh install-agy/,
    )

    // Pre-installed executable via explicit config is respected without touching managed dir
    const localFake = process.execPath
    const inspected = await inspectAgyBinary({
      executable: localFake,
      managedDir: join(dir, 'managed'),
      env: { PATH: '' },
    })
    assert.equal(inspected.found, true)
    assert.equal(inspected.source, 'config')
    assert.equal(inspected.path, localFake)
    assert.equal(inspected.version, process.version)

    // Official Windows installer default, used only when PATH did not resolve agy.
    const localAppData = join(dir, 'LocalAppData')
    const officialWindows = join(localAppData, 'agy', 'bin', 'agy.exe')
    mkdirSync(join(localAppData, 'agy', 'bin'), { recursive: true })
    writeFileSync(officialWindows, 'fixture', { mode: 0o755 })
    const windows = await inspectAgyBinary({
      managedDir: join(dir, 'managed-windows'),
      env: { PATH: '', LOCALAPPDATA: localAppData },
      homeDir: join(dir, 'windows-home'),
      platform: 'win32',
      readVersion: false,
    })
    assert.deepEqual([windows.found, windows.source, windows.path], [true, 'user-local', officialWindows])

    // SHA-512 verified managed install from official Google manifest
    const binaryBytes = Buffer.from('#!/bin/sh\necho 1.5.99\n', 'utf8')
    const validSha512 = createHash('sha512').update(binaryBytes).digest('hex')
    const makeFetch = ({ url, sha512 }) => async (reqUrl) => {
      if (String(reqUrl).startsWith(AGY_MANIFEST_BASE_URL)) {
        return new Response(JSON.stringify({ version: '1.5.99', url, sha512 }), { status: 200 })
      }
      return new Response(binaryBytes, {
        status: 200,
        headers: { 'content-length': String(binaryBytes.length) },
      })
    }

    // Reject untrusted non-storage.googleapis.com URL
    await assert.rejects(
      () =>
        updateAgyBinary(join(dir, 'managed-bad-host'), {
          fetchImpl: makeFetch({ url: 'https://evil.example.com/agy', sha512: validSha512 }),
        }),
      /untrusted Antigravity CLI release URL/i,
    )

    // Reject tampered SHA-512
    await assert.rejects(
      () =>
        updateAgyBinary(join(dir, 'managed-bad-sha'), {
          fetchImpl: makeFetch({
            url: 'https://storage.googleapis.com/antigravity/agy',
            sha512: '0'.repeat(128),
          }),
        }),
      /SHA-512 verification/i,
    )

    // Succeed on valid trusted URL + SHA-512
    const managedDir = join(dir, 'managed-ok')
    const res = await updateAgyBinary(managedDir, {
      fetchImpl: makeFetch({
        url: 'https://storage.googleapis.com/antigravity/agy',
        sha512: validSha512,
      }),
    })
    assert.equal(res.installed, true)
    assert.equal(res.version, '1.5.99')
    assert.ok(existsSync(res.path))
    assert.equal(readFileSync(res.path, 'utf8'), binaryBytes.toString('utf8'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('agy-auth inspects native OAuth metadata read-only without exposing or copying tokens', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-auth-'))
  try {
    const unauth = await inspectAgyAuth({ geminiDir: dir })
    assert.equal(unauth.status, 'unauthenticated')
    assert.match(unauth.guidance, /agy acp --login/)

    const tokenFile = nativeTokenPath({ geminiDir: dir })
    mkdirSync(join(dir, 'antigravity-cli'), { recursive: true })
    const jwtPayload = Buffer.from(JSON.stringify({ email: 'dev@example.com', sub: 'sub-123' })).toString('base64url')
    const futureIso = new Date(Date.now() + 3600_000).toISOString()
    writeFileSync(
      tokenFile,
      JSON.stringify({
        auth_method: 'consumer',
        id_token: `hdr.${jwtPayload}.sig`,
        token: {
          access_token: 'SECRET_ACCESS_TOKEN_MUST_NOT_LEAK',
          refresh_token: 'SECRET_REFRESH_TOKEN_MUST_NOT_LEAK',
          expiry: futureIso,
        },
      }),
      { mode: 0o600 },
    )

    const auth = await inspectAgyAuth({ geminiDir: dir })
    assert.equal(auth.status, 'authenticated')
    assert.equal(auth.email, 'dev@example.com')
    assert.equal(auth.accountId, 'sub-123')
    assert.equal(auth.refreshable, true)
    assert.equal(auth.accessTokenExpired, false)
    // Verify secrets are NEVER present in serialized inspection result
    const serialized = JSON.stringify(auth)
    assert.ok(!serialized.includes('SECRET_ACCESS_TOKEN'))
    assert.ok(!serialized.includes('SECRET_REFRESH_TOKEN'))
    assert.match(formatLoginGuidance({ geminiDir: dir }), /agy acp --login/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('McpBridge serves loopback TCP NDJSON initialize, tools/list, and parked tools/call', async () => {
  let resolveParked
  const parkedCalls = []
  const bridge = new McpBridge(
    [
      {
        name: 'custom_echo',
        description: 'Echoes text',
        inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } },
      },
    ],
    (name, args, conversationId) => {
      parkedCalls.push({ name, args, conversationId })
      return new Promise((res) => {
        resolveParked = res
      })
    },
  )
  await bridge.listen()
  assert.ok(bridge.port > 0)

  const socket = net.createConnection({ host: '127.0.0.1', port: bridge.port })
  const responses = new Map()
  const waiters = new Map()
  let buf = ''
  socket.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      const msg = JSON.parse(buf.slice(0, nl))
      buf = buf.slice(nl + 1)
      responses.set(msg.id, msg)
      waiters.get(msg.id)?.(msg)
      waiters.delete(msg.id)
    }
  })
  const rpc = (id, method, params = {}) => {
    socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return new Promise((resolve) => {
      if (responses.has(id)) return resolve(responses.get(id))
      waiters.set(id, resolve)
    })
  }

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-06-18' })
    assert.equal(init.result.protocolVersion, '2025-06-18')

    const listed = await rpc(2, 'tools/list')
    assert.deepEqual(listed.result.tools.map((t) => t.name), ['custom_echo'])

    const unknown = await rpc(3, 'tools/call', { name: 'missing_tool', arguments: {} })
    assert.equal(unknown.error.code, -32602)

    const callPromise = rpc(4, 'tools/call', {
      name: 'custom_echo',
      arguments: { text: 'hello' },
      _meta: { 'antigravity.google/conversation_id': 'conv-42' },
    })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(parkedCalls.length, 1)
    assert.deepEqual(parkedCalls[0], { name: 'custom_echo', args: { text: 'hello' }, conversationId: 'conv-42' })
    resolveParked({ content: [{ type: 'text', text: 'echo:hello' }] })
    const callRes = await callPromise
    assert.deepEqual(callRes.result, { content: [{ type: 'text', text: 'echo:hello' }] })
  } finally {
    socket.destroy()
    bridge.close()
  }
})

test('McpBridge supports resources/list, resources/read, and live notifications/tools/list_changed refresh', async () => {
  const bridge = new McpBridge(
    [
      {
        name: 'lazy_search',
        description: 'Deferred search tool\nSecond line details',
        inputSchema: { type: 'object', required: ['q'], properties: { q: { type: 'string' } } },
      },
    ],
    async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    undefined,
    { serverName: LAZY_MCP_SERVER_NAME, exposeResources: true, allowMultipleConnections: true },
  )
  await bridge.listen()

  const socket = net.createConnection({ host: '127.0.0.1', port: bridge.port })
  const notifications = []
  const waiters = new Map()
  let nextId = 1
  let buf = ''
  const rpc = (method, params = {}) => {
    const id = nextId++
    socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return new Promise((resolve) => waiters.set(id, resolve))
  }
  socket.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      const msg = JSON.parse(buf.slice(0, nl))
      buf = buf.slice(nl + 1)
      if (msg.id === undefined) {
        notifications.push(msg.method)
        if (msg.method === 'notifications/tools/list_changed') {
          void rpc('tools/list')
        }
      } else {
        waiters.get(msg.id)?.(msg)
        waiters.delete(msg.id)
      }
    }
  })

  try {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18' })
    assert.equal(init.result.capabilities.tools.listChanged, true)
    assert.equal(init.result.capabilities.resources.listChanged, true)

    const resList = await rpc('resources/list')
    assert.equal(resList.result.resources.length, 1)
    const uri = mcpSchemaResourceUri(LAZY_MCP_SERVER_NAME, 'lazy_search')
    assert.equal(resList.result.resources[0].uri, uri)

    const resRead = await rpc('resources/read', { uri })
    const parsedSchema = JSON.parse(resRead.result.contents[0].text)
    assert.equal(parsedSchema.name, 'lazy_search')
    assert.deepEqual(parsedSchema.parameters.required, ['q'])

    const refresh = await bridge.updateTools([
      {
        name: 'lazy_search',
        description: 'Updated search tool',
        inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string' } } },
      },
      {
        name: 'lazy_extra',
        description: 'Newly added deferred tool',
        inputSchema: { type: 'object', properties: {} },
      },
    ])
    assert.equal(refresh.refreshed, true)
    assert.ok(notifications.includes('notifications/tools/list_changed'))
    assert.ok(notifications.includes('notifications/resources/list_changed'))

    const updatedSchema = JSON.parse((await rpc('resources/read', { uri })).result.contents[0].text)
    assert.deepEqual(updatedSchema.parameters.required, ['query'])
  } finally {
    socket.destroy()
    bridge.close()
  }
})

test('AgyBridgeHost native eager/lazy split, call_mcp_tool parking, same-PID list_changed refresh, and restart fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-native-lazy-'))
  try {
    const { eagerTools, lazyTools } = partitionMcpTools([
      { name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } },
      { name: 'web_search', description: 'Search web', parameters: { type: 'object', properties: { q: { type: 'string' } } }, deferLoading: true },
    ])
    assert.deepEqual(eagerTools.map((t) => t.name), ['read'])
    assert.deepEqual(lazyTools.map((t) => t.name), ['web_search'])
    const promptSection = formatDeferredMcpPromptSection(lazyTools)
    assert.match(promptSection, /<mcp_servers>/)
    assert.match(promptSection, /# dsh-deferred/)
    assert.match(promptSection, /web_search/)

    let transportStarts = 0
    let updateCalls = 0
    let failNextUpdate = false
    let latestTools = { eager: [], lazy: [] }
    let lastMcpReply

    const startTransport = async (opts) => {
      transportStarts += 1
      const pid = 50000 + transportStarts
      latestTools = {
        eager: opts.eagerTools.map((t) => t.name),
        lazy: opts.lazyTools.map((t) => t.name),
      }
      let currentSid = null
      let currentPromptResolve = null
      let resolveExited
      const exited = new Promise((r) => { resolveExited = r })

      const connection = {
        async initialize() {
          return { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' } }
        },
        async newSession() {
          currentSid = randomUUID()
          return {
            sessionId: currentSid,
            configOptions: [
              { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
              { id: 'thought_level', currentValue: 'high', options: [{ value: 'high' }] },
            ],
          }
        },
        async loadSession(p) {
          currentSid = p.sessionId
          return { configOptions: [] }
        },
        async closeSession() { return {} },
        async setSessionConfigOption() { return { configOptions: [] } },
        async cancel() {
          if (currentPromptResolve) {
            const r = currentPromptResolve
            currentPromptResolve = null
            r({ stopReason: 'cancelled' })
          }
        },
        prompt(params) {
          const text = params.prompt.map((b) => b.text || '').join('\n')
          return new Promise((resolve) => {
            currentPromptResolve = resolve
            queueMicrotask(async () => {
              if (text.includes('CALL_LAZY_WEB') && !text.includes('CHECK_FALLBACK')) {
                opts.onUpdate({
                  sessionId: currentSid,
                  update: {
                    sessionUpdate: 'tool_call',
                    title: 'MCP Tool web_search',
                    rawInput: { ServerName: LAZY_MCP_SERVER_NAME, ToolName: 'web_search', Arguments: { q: 'acp' } },
                  },
                })
                lastMcpReply = await opts.onCall('web_search', { q: 'acp' }, currentSid)
                if (currentPromptResolve === resolve) {
                  opts.onUpdate({
                    sessionId: currentSid,
                    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `LAZY_GOT=${lastMcpReply.content[0].text}` } },
                  })
                  currentPromptResolve = null
                  resolve({ stopReason: 'end_turn', usage: { inputTokens: 60, outputTokens: 15 } })
                }
                return
              }
              opts.onUpdate({
                sessionId: currentSid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: `TOOLS=${latestTools.eager.join(',')}|${latestTools.lazy.join(',')}` },
                },
              })
              currentPromptResolve = null
              resolve({ stopReason: 'end_turn', usage: { inputTokens: 50, outputTokens: 10 } })
            })
          })
        },
      }
      return {
        connection,
        exited,
        pid,
        sessionMcpServers: [{ name: LAZY_MCP_SERVER_NAME, command: process.execPath, args: ['relay', '1'], env: [] }],
        hasEagerBridge: true,
        hasLazyBridge: true,
        async updateTools({ eagerTools: nextEager, lazyTools: nextLazy }) {
          updateCalls += 1
          if (failNextUpdate) {
            failNextUpdate = false
            return { refreshed: false }
          }
          latestTools = {
            eager: nextEager.map((t) => t.name),
            lazy: nextLazy.map((t) => t.name),
          }
          return { refreshed: true }
        },
        close() { resolveExited(0) },
      }
    }

    const host = new AgyBridgeHost({ geminiDir: dir, startTransport })
    const collect = async (s) => {
      const out = []
      for await (const c of s) out.push(c)
      return out
    }

    const baseTools = [
      { name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } },
      { name: 'web_search', description: 'Search web', parameters: { type: 'object', required: ['q'], properties: { q: { type: 'string' } } }, deferLoading: true },
    ]

    const u1 = { role: 'user', content: [{ type: 'text', text: 'CALL_LAZY_WEB' }] }
    const s1 = await collect(host.stream({ provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1], tools: baseTools }))
    const tc = s1.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')?.block
    assert.equal(tc?.name, 'web_search')
    const pid1 = host.processPid

    const a1 = { role: 'assistant', content: [tc], source: { kind: 'model', provider: 'antigravity-acp', model: 'gemini-4-neon', replayState: s1.at(-1).replayState } }
    const tr1 = { role: 'tool', toolCallId: tc.id, isError: false, content: [{ type: 'text', text: 'acp-results' }] }
    const s2 = await collect(host.stream({ provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1, a1, tr1], tools: baseTools }))
    const text2 = s2.find((c) => c.type === 'block-end' && c.block.type === 'text')?.block?.text
    assert.equal(text2, 'LAZY_GOT=acp-results')
    assert.equal(host.processStarts, 1, 'native lazy tool call must not restart ACP')
    assert.equal(host.processPid, pid1)

    const a2 = { role: 'assistant', content: [{ type: 'text', text: text2 }], source: { kind: 'model', provider: 'antigravity-acp', model: 'gemini-4-neon', replayState: s2.at(-1).replayState } }
    const u2 = { role: 'user', content: [{ type: 'text', text: 'CHECK_TOOLS' }] }
    const expandedTools = [
      ...baseTools,
      { name: 'acme_added', description: 'Dynamic tool', parameters: { type: 'object', properties: {} } },
    ]
    const s3 = await collect(host.stream({ provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1, a1, tr1, a2, u2], tools: expandedTools }))
    assert.equal(s3.find((c) => c.type === 'block-end' && c.block.type === 'text')?.block?.text, 'TOOLS=acme_added,read|web_search')
    assert.equal(host.processStarts, 1, 'same-PID list_changed refresh must keep processStarts === 1')
    assert.equal(host.processPid, pid1)
    assert.equal(host.listChangedRefreshes, 1)
    assert.equal(updateCalls, 1)

    failNextUpdate = true
    const a3 = { role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { kind: 'model', provider: 'antigravity-acp', model: 'gemini-4-neon', replayState: s3.at(-1).replayState } }
    const u3 = { role: 'user', content: [{ type: 'text', text: 'CHECK_FALLBACK' }] }
    const s4 = await collect(host.stream({ provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1, a1, tr1, a2, u2, a3, u3], tools: baseTools }))
    assert.equal(s4.at(-1).reason.kind, 'stop')
    assert.equal(host.processStarts, 2, 'failed list_changed must cleanly fall back to process restart')
    assert.notEqual(host.processPid, pid1)

    await host.dispose({ deleteOwned: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('conversation-store reads WAL-safe node:sqlite checkpoints, forks with VACUUM INTO, and detects tampering', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-sqlite-'))
  try {
    const sourceId = randomUUID()
    const storePath = createFakeAgySqliteDb(dir, sourceId, { steps: 2, generations: 1, executions: 1 })
    const digest = createHash('sha256').update('turn-1-digest').digest('hex')

    const cp = readConversationCheckpoint(dir, sourceId, digest)
    assert.deepEqual(cp, { steps: 2, generations: 1, executions: 1 })

    // Append more rows simulating turn 2
    const db = new DatabaseSync(storePath)
    try {
      const meta = proto([20, proto([1, randomUUID()], [2, 2], [4, sourceId])])
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, 14, 3, ?, ?)')
        .run(2, meta, proto([5, meta]))
      db.prepare('INSERT INTO parent_references (idx, data) VALUES (?, ?)').run(2, Buffer.from([2]))
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, proto([1, Buffer.alloc(0)]), 0)
      db.prepare('INSERT INTO executor_metadata (idx, data) VALUES (?, ?)').run(1, Buffer.from('exec-1'))
    } finally {
      db.close()
    }

    // Fork back to turn 1 checkpoint -> truncated copy with new UUID, source stays intact!
    const forkId = forkConversation(dir, sourceId, cp, digest)
    assert.notEqual(forkId, sourceId)
    const forkDb = new DatabaseSync(conversationStorePath(dir, forkId), { readOnly: true })
    try {
      assert.equal(forkDb.prepare('SELECT count(*) AS c FROM steps').get().c, 2)
      assert.equal(forkDb.prepare('SELECT count(*) AS c FROM gen_metadata').get().c, 1)
      assert.equal(forkDb.prepare('SELECT cascade_id FROM trajectory_meta').get().cascade_id, forkId)
    } finally {
      forkDb.close()
    }
    const sourceCheck = new DatabaseSync(storePath, { readOnly: true })
    try {
      assert.equal(sourceCheck.prepare('SELECT count(*) AS c FROM steps').get().c, 3)
    } finally {
      sourceCheck.close()
    }

    // Tamper with prefix row -> fork must reject with fingerprint mismatch!
    const tamper = new DatabaseSync(storePath)
    try {
      tamper.prepare('UPDATE steps SET step_payload = ? WHERE idx = 0').run(Buffer.from('tampered'))
    } finally {
      tamper.close()
    }
    assert.throws(() => forkConversation(dir, sourceId, cp, digest), /no longer matches/i)

    await deleteConversation(dir, forkId)
    assert.equal(existsSync(conversationStorePath(dir, forkId)), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('conversation-store retries an unopenable store on a private snapshot and names a sidecar failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-snapshot-'))
  try {
    const sourceId = randomUUID()
    const storePath = createFakeAgySqliteDb(dir, sourceId, { steps: 2, generations: 1, executions: 1 })
    const conversations = dirname(storePath)

    // The live store refuses the connection; the snapshot of the same bytes reads.
    const seen = []
    const rows = readStoreSnapshot(storePath, (file) => {
      seen.push(file)
      if (file === storePath) {
        throw Object.assign(new Error('unable to open database file'), { errcode: 14 })
      }
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        return db.prepare('SELECT count(*) AS c FROM steps').get().c
      } finally {
        db.close()
      }
    })
    assert.equal(rows, 2, 'snapshot must expose the same rows')
    assert.equal(seen.length, 2)
    assert.notEqual(seen[1], storePath)
    assert.equal(existsSync(seen[1]), false, 'snapshot is removed after the read')
    assert.equal(existsSync(storePath), true, 'the live store is never moved or rewritten')

    // A real non-openable connection is not retried into a wrong answer.
    assert.throws(
      () => readStoreSnapshot(storePath, () => {
        throw new Error('Antigravity CLI conversation identity mismatch')
      }),
      /identity mismatch/,
      'a non-open failure must surface unchanged',
    )

    // Refusing to record the digest->fingerprint sidecar is reported by name,
    // because a later restore cannot verify a fork without it.
    chmodSync(conversations, 0o500)
    try {
      assert.throws(
        () => readConversationCheckpoint(dir, sourceId, createHash('sha256').update('sidecar').digest('hex')),
        /checkpoint sidecar is not writable/,
      )
    } finally {
      chmodSync(conversations, 0o700)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a parked tool call records a checkpoint so a host lost mid-turn restores instead of replaying', () => checkParkedRestore(false))
test('an AGY 404 after a tool result fails the step and resumes from the parked checkpoint', () => checkParkedRestore(true))

async function checkParkedRestore(failAfterTool) {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-park-cp-'))
  try {
    const prompts = []
    const loadedIds = []
    const startTransport = async (opts) => {
      let currentSid = null
      let resolveExited
      const exited = new Promise((r) => { resolveExited = r })
      const connection = {
        async initialize() {
          return { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' } }
        },
        async newSession() {
          currentSid = randomUUID()
          createFakeAgySqliteDb(dir, currentSid, { steps: 2, generations: 1, executions: 1 })
          return {
            sessionId: currentSid,
            configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }],
          }
        },
        async loadSession(params) {
          loadedIds.push(params.sessionId)
          currentSid = params.sessionId
          return {
            configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }],
          }
        },
        async closeSession() { return {} },
        async setSessionConfigOption() { return { configOptions: [] } },
        async cancel() {},
        prompt(params) {
          const text = params.prompt.map((b) => b.text || '').join('\n')
          prompts.push(text)
          return new Promise((resolve) => {
            queueMicrotask(async () => {
              if (text.includes('USE_TOOL')) {
                opts.onUpdate({
                  sessionId: currentSid,
                  update: { sessionUpdate: 'tool_call', title: 'mcp_ide-tools_acme_calc' },
                })
                const reply = await opts
                  .onCall('acme_calc', { a: 1, b: 2 }, currentSid)
                  .catch(() => ({ content: [{ text: 'dropped' }] }))
                opts.onUpdate({
                  sessionId: currentSid,
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: failAfterTool
                    ? '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n' : `RESULT=${reply.content[0].text}` } },
                })
              } else {
                opts.onUpdate({
                  sessionId: currentSid,
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RESUMED' } },
                })
              }
              resolve({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } })
            })
          })
        },
      }
      return { connection, exited, close() { resolveExited(0) } }
    }
    const tools = [
      { name: 'acme_calc', description: 'Add two numbers', parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } } },
    ]
    const collect = async (stream) => {
      const out = []
      for await (const c of stream) out.push(c)
      return out
    }

    const hostA = new AgyBridgeHost({ geminiDir: dir, startTransport })
    const u1 = { role: 'user', content: [{ type: 'text', text: 'USE_TOOL' }] }
    const s1 = await collect(hostA.stream({ provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1], tools }))
    const finish1 = s1.at(-1)
    assert.equal(finish1.reason.kind, 'tool-calls')
    // The parked message is the last one DSH commits, so it must carry the
    // checkpoint: a turn that dies afterwards has no end_turn message to anchor on.
    assert.deepEqual(finish1.replayState?.response?.checkpoint, { steps: 2, generations: 1, executions: 1 })
    const conversationId = finish1.replayState.response.conversationId

    const tc = s1.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')?.block
    const a1 = {
      role: 'assistant',
      // Exactly the blocks the bridge emitted: the digest binds DSH's transcript
      // to the checkpoint, so an invented extra block would break the match.
      content: [tc],
      source: { kind: 'model', provider: 'antigravity-acp', model: 'gemini-4-neon', replayState: finish1.replayState },
    }
    const tr1 = { role: 'tool', toolCallId: tc.id, isError: false, content: [{ type: 'text', text: '3' }] }
    const u2 = { role: 'user', content: [{ type: 'text', text: 'continue after the host died' }] }

    if (failAfterTool) {
      const failed = await collect(hostA.stream({ provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1, a1, tr1], tools }))
      assert.equal(failed.at(-1).reason.kind, 'error')
      assert.equal(failed.at(-1).reason.failure.code, 'HTTP_404')
      assert.equal(failed.at(-1).reason.failure.status, 404)
      assert.match(failed.at(-1).reason.failure.message, /NOT_FOUND .*Requested entity was not found/)
      assert.equal(failed.at(-1).replayState, undefined)
      assert.ok(!failed.some(c => c.type === 'text-delta' && c.text.trim()))
      // The prompt ended after the tool. Its 15-token aggregate cannot be
      // assigned to the failed step when no generation counters are available.
      assert.equal(failed.find(c => c.type === 'usage'), undefined)
    }
    await hostA.dispose({ deleteOwned: false })

    const hostB = new AgyBridgeHost({ geminiDir: dir, startTransport })
    const s2 = await collect(
      hostB.stream({ provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1, a1, tr1, u2], tools }),
    )
    assert.equal(s2.at(-1).reason.kind, 'stop')
    assert.equal(s2.find(c => c.type === 'usage')?.usage.totalTokens, 15, 'the restored single-step prompt has its own usage')
    assert.equal(loadedIds.length, 1, 'the parked checkpoint must be forked, not reopened as a new session')
    assert.notEqual(loadedIds[0], conversationId, 'a fork is a new conversation UUID')
    const resumed = prompts.at(-1)
    // The fork carries the history; only the tools result and the new input go
    // over the wire, so the 150 KB replay budget is never reached.
    assert.ok(!resumed.includes('USE_TOOL'), 'the forked checkpoint already holds the earlier history')
    assert.ok(resumed.length < 1000, `replayed suffix stays tiny, got ${resumed.length} bytes`)
    assert.ok(resumed.includes('continue after the host died'), 'only the new input is sent')
    await hostB.dispose({ deleteOwned: false })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('reconcile handles digest, planTurn, replay budget, >10KiB/image toolResultDelivery, and schema validation', async () => {
  const m1 = { role: 'user', content: [{ type: 'text', text: 'hi' }] }
  const a1Base = { role: 'assistant', content: [{ type: 'text', text: 'hello' }], source: { kind: 'model', provider: 'antigravity-acp', model: 'gemini-4-neon' } }
  const digest1 = transcriptDigest([m1, a1Base])
  const a1 = {
    ...a1Base,
    source: {
      ...a1Base.source,
      replayState: { response: { type: 'antigravityCli', conversationId: 'conv-1', digest: digest1, checkpoint: { steps: 2, generations: 1, executions: 1 } } },
    },
  }
  const m2 = { role: 'user', content: [{ type: 'text', text: 'next' }] }

  // Live resume when ledger matches
  const ledger = { entries: ledgerEntries([m1, a1]) }
  assert.equal(planTurn([m1, a1, m2], ledger).kind, 'resume')
  const originalTool = { role: 'tool', toolCallId: 'stable', content: [{ type: 'text', text: 'before pruning' }] }
  const toolLedger = { entries: ledgerEntries([m1, originalTool]) }
  assert.equal(planTurn([m1, originalTool, m2], toolLedger).kind, 'resume')
  assert.equal(planTurn([m1, { ...originalTool, content: [{ type: 'text', text: 'after pruning' }] }, m2], toolLedger).kind, 'fresh')

  // Checkpoint restore when no live ledger (e.g. after restart/fork/rewind)
  const restored = planTurn([m1, a1, m2], undefined)
  assert.equal(restored.kind, 'restore')
  assert.equal(restored.conversationId, 'conv-1')
  assert.equal(restored.replay.length, 1)

  // Fresh when compacted (summary replaces history)
  const compacted = [{ role: 'user', content: [{ type: 'text', text: '<compacted-summary>summary</compacted-summary>' }] }]
  assert.equal(planTurn(compacted, ledger).kind, 'fresh')

  // Replay limit guard (>150KB rejected cleanly)
  await assert.rejects(
    () => replayPrompt([{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(REPLAY_TEXT_LIMIT + 100) }] }]),
    /above the 150000-byte limit/,
  )

  // >10 KiB text & multimodal image splitting for MCP toolResultDelivery
  const exactInline = await toolResultDelivery({
    role: 'tool',
    toolCallId: 'call_exact',
    isError: false,
    content: [{ type: 'text', text: 'B'.repeat(10 * 1024) }],
  })
  assert.equal(exactInline.mcp.content.length, 1)
  assert.equal(exactInline.mcp.content[0].text.length, 10 * 1024)
  assert.equal(exactInline.prompt.length, 0)

  const bigToolRes = {
    role: 'tool',
    toolCallId: 'call_1',
    isError: false,
    content: [
      { type: 'text', text: 'A'.repeat(11000) },
      { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
    ],
  }
  const split = await toolResultDelivery(bigToolRes, {
    allMessages: [{ role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'acme_chart', arguments: '{}' }] }],
  })
  assert.equal(split.mcp.content.length, 1)
  assert.match(split.mcp.content[0].text, /Full output.*acme_chart/)
  assert.ok(split.prompt.some((b) => b.type === 'image' && b.data === 'iVBORw0KGgo='))

  // Late tool result prompt
  const late = await lateToolResultPrompt(bigToolRes, {
    allMessages: [{ role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'acme_chart', arguments: '{}' }] }],
  })
  assert.match(late[0].text, /previous turn was cancelled before the tool transport deadline/)

  // Schema validation & diagnostic formatting
  const toolDef = {
    name: 'calc',
    inputSchema: { type: 'object', required: ['a'], additionalProperties: false, properties: { a: { type: 'number' } } },
  }
  const invalid = validateToolArgs(toolDef.inputSchema, { a: 'bad', extra: 1 })
  assert.equal(invalid.success, false)
  assert.match(describeToolArguments(toolDef, { a: 'bad', extra: 1 }, invalid), /Invalid arguments for tool calc/)
})

test('AgyBridgeHost covers streaming, tool parking, hold-limit detach, model/effort switch, rewind restore, compaction reseed, errors, and abort', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-bridge-host-'))
  try {
    let promptCalls = 0
    let rejectCandidate = false
    const configSets = []
    const loadedIds = []
    const newSessionMetas = []
    let transportCount = 0
    let activeHandlers = null
    let lastMcpReply = null
    const timers = []

    const fakeSchedule = (ms, cb) => {
      const entry = { ms, cb, cancelled: false }
      timers.push(entry)
      return {
        cancel() {
          entry.cancelled = true
        },
      }
    }

    const startTransport = async (opts) => {
      transportCount++
      activeHandlers = opts
      let currentSid = null
      let currentPromptResolve = null
      let resolveExited
      const exited = new Promise((r) => { resolveExited = r })
      const connection = {
        async initialize() {
          return { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' } }
        },
        async newSession(params) {
          newSessionMetas.push(params._meta)
          if (rejectCandidate) throw new Error('fixture candidate creation failed')
          currentSid = randomUUID()
          createFakeAgySqliteDb(dir, currentSid, { steps: 2, generations: 1, executions: 1 })
          return {
            sessionId: currentSid,
            configOptions: [
              { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-hydrogen-high' }] },
              { id: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }] },
            ],
          }
        },
        async loadSession(params) {
          loadedIds.push(params.sessionId)
          currentSid = params.sessionId
          return {
            configOptions: [
              { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-hydrogen-high' }] },
              { id: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }] },
            ],
          }
        },
        async closeSession() {
          return {}
        },
        async setSessionConfigOption(params) {
          configSets.push(params)
          return { configOptions: [] }
        },
        async cancel() {
          if (currentPromptResolve) {
            const res = currentPromptResolve
            currentPromptResolve = null
            res({ stopReason: 'cancelled' })
          }
        },
        prompt(params) {
          promptCalls++
          const text = params.prompt.map((b) => b.text || '').join('\n')
          return new Promise((resolve) => {
            currentPromptResolve = resolve
            queueMicrotask(async () => {
              if (text.includes('TRIGGER_RATE_LIMIT')) {
                opts.onUpdate({
                  sessionId: currentSid,
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429): quota\n' } },
                })
                return
              }
              if (text.includes('USE_TOOL')) {
                opts.onUpdate({
                  sessionId: currentSid,
                  update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'planning tool' } },
                })
                opts.onUpdate({
                  sessionId: currentSid,
                  update: { sessionUpdate: 'tool_call', title: 'mcp_ide-tools_acme_calc' },
                })
                lastMcpReply = await opts.onCall('acme_calc', { a: 2, b: 3 }, currentSid)
                if (currentPromptResolve === resolve) {
                  opts.onUpdate({
                    sessionId: currentSid,
                    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Tool returned: ${lastMcpReply.content[0].text}` } },
                  })
                  currentPromptResolve = null
                  resolve({ stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 30 } })
                }
                return
              }
              opts.onUpdate({
                sessionId: currentSid,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Reply #${promptCalls}` } },
              })
              currentPromptResolve = null
              resolve({ stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 15 } })
            })
          })
        },
      }
      return { connection, exited, close() { resolveExited(0) } }
    }

    const host = new AgyBridgeHost({
      geminiDir: dir,
      startTransport,
      schedule: fakeSchedule,
    })

    const tools = [
      {
        name: 'acme_calc',
        description: 'Add two numbers',
        parameters: { type: 'object', required: ['a', 'b'], properties: { a: { type: 'number' }, b: { type: 'number' } } },
      },
    ]

    const collect = async (stream) => {
      const chunks = []
      for await (const c of stream) chunks.push(c)
      return chunks
    }

    // 1. Step 1: parks at tool call
    const u1 = { role: 'user', content: [{ type: 'text', text: 'USE_TOOL' }] }
    const s1 = await collect(
      host.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: 'xhigh',
        system: 'Custom DSH system prompt',
        messages: [u1],
        tools,
      }),
    )
    assert.equal(newSessionMetas[0]?.antigravity?.systemPrompt?.append, 'Custom DSH system prompt')
    const tcBlock = s1.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')?.block
    assert.ok(tcBlock && tcBlock.name === 'acme_calc')
    const finish1 = s1.at(-1)
    assert.equal(finish1.reason.kind, 'tool-calls')
    assert.ok(finish1.replayState?.response?.conversationId)

    // 2. Step 2: supply tool result -> resumes parked MCP call and finishes turn with SQLite checkpoint!
    const a1 = {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'planning tool' },
        tcBlock,
      ],
      source: { kind: 'model', provider: 'antigravity-acp', model: 'gemini-4-neon', replayState: finish1.replayState },
    }
    const tr1 = {
      role: 'tool',
      toolCallId: tcBlock.id,
      isError: false,
      content: [{ type: 'text', text: '5' }],
    }
    const s2 = await collect(
      host.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: 'xhigh',
        system: 'Custom DSH system prompt',
        messages: [u1, a1, tr1],
        tools,
      }),
    )
    assert.equal(lastMcpReply.content[0].text, '5')
    const text2 = s2.find((c) => c.type === 'block-end' && c.block.type === 'text')?.block?.text
    assert.equal(text2, 'Tool returned: 5')
    const finish2 = s2.at(-1)
    assert.equal(finish2.reason.kind, 'stop')
    assert.ok(finish2.replayState?.response?.checkpoint, 'end_turn should record real node:sqlite checkpoint')

    // 3. Effort-suffixed model switch (gemini-4-hydrogen + high -> gemini-4-hydrogen-high) on live conversation!
    assert.equal(
      resolveAgyModelValue('gemini-4-hydrogen', 'high', ['gemini-4-neon', 'gemini-4-hydrogen-high'], 'high'),
      'gemini-4-hydrogen-high',
    )
    const a2 = {
      role: 'assistant',
      content: [{ type: 'text', text: text2 }],
      source: { kind: 'model', provider: 'antigravity-acp', model: 'gemini-4-neon', replayState: finish2.replayState },
    }
    const u2 = { role: 'user', content: [{ type: 'text', text: 'follow up after model switch' }] }
    const s3 = await collect(
      host.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        reasoningEffort: 'high',
        system: 'Custom DSH system prompt',
        messages: [u1, a1, tr1, a2, u2],
        tools,
      }),
    )
    assert.equal(s3.at(-1).reason.kind, 'stop')
    assert.ok(configSets.some((c) => c.configId === 'model' && c.value === 'gemini-4-hydrogen-high'))

    // 4. Rewind/fork to checkpoint `a2` in a brand-new host (simulating process restart or DSH session fork!)
    const hostAfterFork = new AgyBridgeHost({
      geminiDir: dir,
      startTransport,
      schedule: fakeSchedule,
    })
    const uFork = { role: 'user', content: [{ type: 'text', text: 'branched message' }] }
    const sFork = await collect(
      hostAfterFork.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        system: 'Custom DSH system prompt',
        messages: [u1, a1, tr1, a2, uFork],
        tools,
      }),
    )
    assert.equal(sFork.at(-1).reason.kind, 'stop')
    assert.equal(loadedIds.length, 1, 'should fork SQLite checkpoint and call loadSession')
    assert.notEqual(loadedIds[0], finish2.replayState.response.conversationId, 'forked store must have new UUID')

    // 5. Compaction surface rewrite -> triggers clean fresh session reseed (not loadSession)
    const prevLoads = loadedIds.length
    const sCompact = await collect(
      hostAfterFork.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        system: 'Custom DSH system prompt',
        messages: [{ role: 'user', content: [{ type: 'text', text: '<compacted-summary>short</compacted-summary>' }] }],
        tools,
      }),
    )
    assert.equal(sCompact.at(-1).reason.kind, 'stop')
    assert.equal(loadedIds.length, prevLoads, 'compaction should open a fresh ACP conversation')

    // 6. Rate-limit streaming notice -> mapped to DSH RATE_LIMIT failure
    const s429 = await collect(
      hostAfterFork.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        system: 'Custom DSH system prompt',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'TRIGGER_RATE_LIMIT' }] }],
        tools,
      }),
    )
    assert.equal(s429.at(-1).reason.kind, 'error')
    assert.equal(s429.at(-1).reason.failure.code, 'RATE_LIMIT')
    assert.equal(s429.at(-1).reason.failure.status, 429)

    // 7. Auth failure classification points to `agy acp --login`
    const authFail = classifyDshFailure(new Error('Authentication required'), { geminiDir: dir })
    assert.equal(authFail.code, 'AUTH')
    assert.match(authFail.message, /agy acp --login/)

    // Cancel a live continuation while the attachment service still owns the
    // image read. A late resolution must never produce another ACP prompt.
    const reading = Promise.withResolvers()
    const image = Promise.withResolvers()
    const abort = new AbortController()
    const beforeCancel = promptCalls
    const pending = collect(host.stream({
      provider: 'antigravity-acp', model: 'gemini-4-hydrogen', reasoningEffort: 'high',
      system: 'Custom DSH system prompt', tools, signal: abort.signal,
      messages: [u1, a1, tr1, a2, u2, { role: 'assistant', content: [s3.find(c => c.type === 'block-end').block] },
        { role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'fixture' } }] }],
    }, { resolveImage() { reading.resolve(); return image.promise } }))
    await reading.promise
    abort.abort()
    await new Promise(resolve => setImmediate(resolve))
    const busy = host.hasPendingTurn
    image.resolve({ data: 'AQIDBA==', mimeType: 'image/png' })
    assert.equal((await pending).at(-1).reason.kind, 'aborted')
    assert.equal(busy, false, 'aborting a live resume must release the DSH step before the image read settles')
    assert.equal(promptCalls, beforeCancel)

    // After a tool step the DSH surface is authoritative even when creating
    // the replacement fails. Repeating the same history must only replay data.
    const base = { provider: 'antigravity-acp', model: 'gemini-4-neon', tools }
    const parked = await collect(host.stream({ ...base, messages: [u1] }))
    const call = parked.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block
    const compressed = { ...base, messages: [
      { role: 'user', content: [{ type: 'text', text: 'DSH summary' }] },
      { role: 'assistant', content: [call] }, { ...tr1, toolCallId: call.id },
    ] }
    const beforeFailure = promptCalls
    rejectCandidate = true
    assert.equal((await collect(host.stream(compressed))).at(-1).reason.kind, 'error')
    assert.equal(promptCalls, beforeFailure)
    rejectCandidate = false
    assert.equal((await collect(host.stream(compressed))).at(-1).reason.kind, 'stop')
    assert.equal(promptCalls, beforeFailure + 1)

    assert.ok(transportCount >= 2)
    await host.dispose({ deleteOwned: true })
    await hostAfterFork.dispose({ deleteOwned: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DSH ACP bridge aborts before inference when the acknowledged model differs', { timeout: 3000 }, async () => {
  let prompts = 0
  let sets = 0
  const { promise: exited, resolve: exit } = Promise.withResolvers()
  const requestedModel = 'claude-sonnet-5-5'
  const advertised = [{
    id: 'model', category: 'model', currentValue: 'gemini-4-neon',
    options: [{ value: 'gemini-4-neon' }, { value: requestedModel }],
  }]
  const host = new AgyBridgeHost({
    startTransport: async () => ({
      pid: 77445,
      exited,
      close() { exit(0) },
      sessionMcpServers: [],
      hasEagerBridge: false,
      hasLazyBridge: false,
      connection: {
        initialize: async () => ({ protocolVersion: 1 }),
        newSession: async () => ({ sessionId: randomUUID(), configOptions: advertised }),
        setSessionConfigOption: async () => { sets++; return { configOptions: advertised } },
        prompt: async () => { prompts++; return { stopReason: 'end_turn' } },
      },
    }),
  })
  try {
    const chunks = []
    for await (const chunk of host.stream({
      provider: 'antigravity-acp', model: requestedModel,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'bounded fixture input' }] }],
    })) chunks.push(chunk)
    assert.equal(sets, 1)
    assert.equal(prompts, 0)
    assert.equal(chunks.findLast((chunk) => chunk.type === 'finish')?.reason?.kind, 'error')
  } finally {
    await host.dispose()
  }
})

test('compaction imports exactly the selected range despite matching old checkpoints and a longer live tail', async (t) => {
  const { cwd: dir, seed, withDb } = fixture(t)
  const id = randomUUID()
  const original = createFakeAgySqliteDb(dir, id)
  const prefix = { role: 'user', content: [{ type: 'text', text: 'X'.repeat(200000) }] }
  const tail = { role: 'assistant', content: [{ type: 'text', text: 'latest state' }] }
  const live = [prefix, tail]
  const digest = transcriptDigest(live)
  const checkpoint = readConversationCheckpoint(dir, id, digest)
  tail.source = { replayState: { response: { type: 'antigravityCli', conversationId: id, digest, checkpoint } } }
  const instruction = { role: 'user', content: [{ type: 'text', text: 'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a checkpoint.' }] }
  const options = { provider: 'antigravity-acp', model: 'gemini-4-neon', purpose: 'compaction', messages: [prefix, instruction] }
  const session = { deriveMessages: () => live }
  const handoff = planCompactionHandoff(options, session)
  assert.equal(handoff.kind, 'selected')
  assert.deepEqual(handoff.plan, { kind: 'fresh', replay: [prefix, instruction] })
  const unknown = { ...options, messages: [tail, { role: 'user', content: [{ type: 'text', text: 'Custom summarizer' }] }] }
  const custom = planCompactionHandoff(unknown, session)
  assert.equal(custom.plan.kind, 'fresh')
  assert.deepEqual(custom.plan.replay.map(m => m.content), unknown.messages.map(m => m.content))
  assert.equal(custom.plan.replay[0].source.replayState, undefined)
  assert.equal(planCompactionHandoff({ ...options, messages: [...live, instruction] }, session).plan.kind, 'fresh')
  const nativeLive = [prefix, { ...tail, source: undefined }]
  const nativeState = { nativeId: id, nativeCheckpoint: { conversationId: id, digest, checkpoint } }
  assert.deepEqual(planCompactionHandoff(options, { deriveMessages: () => nativeLive }, nativeState).plan, handoff.plan)
  assert.equal(planCompactionHandoff({ ...options, purpose: 'title' }, session), undefined)
  let loadedId
  let sent
  let imported
  let forks = 0
  const configOptions = [{ id: 'model', type: 'select', currentValue: options.model, options: [{ value: options.model }] }]
  const before = readFileSync(original)
  const host = new AgyBridgeHost({
    geminiDir: dir,
    forkStore() { forks++; return id },
    startTransport: async (opts) => {
      let exit
      return {
        exited: new Promise(r => { exit = r }),
        close() { exit(0) },
        connection: {
          async initialize() { return hello },
          async loadSession(params) {
            loadedId = params.sessionId
            assert.notEqual(loadedId, id)
            assert.ok(existsSync(conversationStorePath(dir, loadedId)))
            imported = withDb(loadedId, db => {
              assert.equal(db.prepare('SELECT count(*) n FROM gen_metadata').get().n, 0)
              return db.prepare('SELECT step_type, step_payload FROM steps ORDER BY idx').all()
            })
            return { sessionId: loadedId, configOptions }
          },
          async newSession() { return { sessionId: seed(BRIDGE_AGENT_NAME) } },
          async setSessionConfigOption({ value }) { assert.equal(value, options.model); return { configOptions } },
          async closeSession() {},
          async cancel() {},
          async prompt(params) {
            sent = params.prompt
            opts.onUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'handoff summary' } } })
            return { stopReason: 'end_turn', usage: { inputTokens: 100000, outputTokens: 10 } }
          },
        },
      }
    },
  })
  try {
    const chunks = []
    for await (const chunk of host.stream(options, { handoff, cwd: dir })) chunks.push(chunk)
    assert.equal(chunks.at(-1).reason.kind, 'stop', chunks.at(-1).reason.failure?.message)
    assert.equal(forks, 0)
    assert.deepEqual(imported.map(r => r.step_type), [14, 14])
    const body = imported.map(r => one(one(r.step_payload, 19), 2).toString().replace(/^\[agy2dsh:[^\n]+\]\n/, '')).join('')
    assert.equal(body, prefix.content[0].text)
    assert.deepEqual(sent, instruction.content)
    // Even an exact replayState match may have an old start_step_index.
    // The adapter-independent Bridge entry must ignore it as well.
    const first = loadedId
    const exact = await Array.fromAsync(host.stream({ ...options, messages: [...live, instruction] }, { cwd: dir }))
    assert.equal(exact.at(-1).reason.kind, 'stop', exact.at(-1).reason.failure?.message)
    assert.equal(forks, 0)
    assert.notEqual(loadedId, first)
    assert.deepEqual(imported.map(r => r.step_type), [14, 14, 15])
    assert.equal(one(one(imported[2].step_payload, 20), 1).toString(), 'latest state')
    assert.deepEqual(sent, instruction.content)
  } finally {
    await host.dispose({ deleteOwned: true })
  }
  assert.ok(loadedId)
  assert.equal(existsSync(conversationStorePath(dir, loadedId)), false)
  assert.deepEqual(readFileSync(original), before)
})
