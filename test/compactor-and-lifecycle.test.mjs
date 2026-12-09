import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgyStateStore } from '../src/acp/state-store.mjs'
import { AgyAcpAgent } from '../src/dsh-plugin/acp-agent.mjs'
import { normalizeConfig } from '../src/config.mjs'

function makeFakeSession(id, cwd) {
  const events = []
  return {
    id,
    header: { id, cwd, agentPreset: 'agy-native' },
    events,
    append(type, data, opts) {
      const ev = { seq: events.length, time: Date.now(), type, data, ...(opts ?? {}) }
      events.push(ev)
      return ev
    },
    snapshotEvents() { return [...events] },
  }
}

function writeFakeTranscript(geminiDir, nativeId, inputTokens, cacheReadTokens = 0) {
  const logsDir = join(geminiDir, 'antigravity-cli', 'brain', nativeId, '.system_generated', 'logs')
  mkdirSync(logsDir, { recursive: true })
  const lines = [
    JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>Keep secret token AX-7319 safe.</USER_REQUEST>' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      content: 'Recorded AX-7319 and inspected project.',
      input_tokens: inputTokens,
      cache_read_tokens: cacheReadTokens,
      output_tokens: 120,
      model: 'gemini-4-neon',
    }),
  ]
  writeFileSync(join(logsDir, 'transcript_full.jsonl'), lines.join('\n') + '\n', 'utf8')
}

const VALID_SUMMARY = [
  '## Primary Request and Intent',
  '- Preserve codeword AX-7319 across session rotation.',
  '## Key Technical Concepts',
  '- External turn-boundary compaction with DSH checkpoint format.',
  '## Files and Code',
  '- (none)',
  '## Errors and Fixes',
  '- (none)',
  '## Pending Jobs',
  '- (none)',
  '## Current Work',
  '- Continuing conversation.',
  '## Next Step',
  '- Wait for user.',
  '## Critical Context',
  '- Codeword is AX-7319.',
].join('\n')

test('external compactor is inert when compactor.mode="native" and rotates cleanly when mode="external"', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-compact-'))
  const geminiDir = join(dir, 'gemini')
  mkdirSync(geminiDir, { recursive: true })
  try {
    const storePath = join(dir, 'sessions.json')
    const store = new AgyStateStore(storePath)
    let seq = 0
    const seenPrompts = []
    const launches = []

    const connect = (opts) => {
      const idx = ++seq
      const launch = { idx, opts, requests: [] }
      launches.push(launch)
      return {
        async request(method, params) {
          launch.requests.push({ method, params })
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' },
              agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
            }
          }
          if (method === 'session/new') {
            const id = `native-gen-${idx}`
            return { sessionId: id, configOptions: [] }
          }
          if (method === 'session/resume') {
            return { sessionId: params.sessionId, configOptions: [] }
          }
          if (method === 'session/prompt') {
            const text = params.prompt?.[0]?.text ?? ''
            seenPrompts.push({ sessionId: params.sessionId, text })
            if (text.includes('exported transcript digest')) {
              // Verify summarizer denies tool permission attempts!
              let denied = false
              opts.onRequest?.({
                jsonrpc: '2.0',
                id: 7,
                method: 'session/request_permission',
                params: { options: [{ optionId: 'rej', kind: 'reject_once' }] },
              })
              opts.onUpdate?.({
                sessionId: params.sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: VALID_SUMMARY } },
              })
              return { stopReason: 'end_turn', denied }
            }
            if (text.includes('<compacted-summary>')) {
              opts.onUpdate?.({
                sessionId: params.sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Ready to continue.' } },
              })
              return { stopReason: 'end_turn' }
            }
            // Main turn: write high-token transcript so threshold triggers
            writeFakeTranscript(geminiDir, params.sessionId, 42_000, 12_000)
            opts.onUpdate?.({
              sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Noted AX-7319.' } },
            })
            return { stopReason: 'end_turn' }
          }
          return {}
        },
        notify() {},
        respond() {},
        close() {},
        async shutdown() {},
      }
    }

    // 1. Native mode: does NOT trigger external compactor even above threshold
    const nativeAgent = new AgyAcpAgent({
      ctx: { get: () => undefined },
      agentCtx: {},
      session: makeFakeSession('sess-native', dir),
      config: normalizeConfig({
        stateFile: storePath,
        acp: { geminiDir },
        compactor: { mode: 'native', thresholdTokens: 50_000 },
      }),
      stateStore: store,
      presetId: 'agy-native',
      connect,
    })
    nativeAgent.followup({ id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    await nativeAgent.whenIdle()
    assert.equal(nativeAgent.generation, 1)
    assert.equal(nativeAgent.compactions.length, 0)
    await nativeAgent.dispose()

    // 2. External mode: triggers rotation at completed end_turn, updates nativeId, keeps DSH sessionId stable
    const extAgent = new AgyAcpAgent({
      ctx: { get: () => undefined },
      agentCtx: {},
      session: makeFakeSession('sess-ext', dir),
      config: normalizeConfig({
        stateFile: storePath,
        acp: { geminiDir },
        compactor: { mode: 'external', thresholdTokens: 50_000 },
      }),
      stateStore: store,
      presetId: 'agy-native',
      connect,
    })
    extAgent.followup({ id: 'm2', role: 'user', content: [{ type: 'text', text: 'remember AX-7319' }], source: { kind: 'user' } })
    await extAgent.whenIdle()

    assert.equal(extAgent.generation, 2)
    assert.equal(extAgent.compactions.length, 1)
    assert.equal(extAgent.previousNativeIds.length, 1)
    const rotatedNativeId = extAgent.nativeId
    assert.notEqual(rotatedNativeId, extAgent.previousNativeIds[0].nativeId)
    assert.ok(seenPrompts.some((p) => p.text.includes('<compacted-summary>') && p.text.includes('AX-7319')))
    await extAgent.dispose()

    // 3. Restart / resume loads rotated nativeId from persistent state store
    const reloadedStore = new AgyStateStore(storePath)
    const resumed = new AgyAcpAgent({
      ctx: { get: () => undefined },
      agentCtx: {},
      session: makeFakeSession('sess-ext', dir),
      config: normalizeConfig({
        stateFile: storePath,
        acp: { geminiDir },
        compactor: { mode: 'external', thresholdTokens: 50_000 },
      }),
      stateStore: reloadedStore,
      presetId: 'agy-native',
      connect,
    })
    assert.equal(resumed.nativeId, rotatedNativeId)
    assert.equal(resumed.generation, 2)
    resumed.followup({ id: 'm3', role: 'user', content: [{ type: 'text', text: 'what is the codeword?' }], source: { kind: 'user' } })
    await resumed.whenIdle()
    assert.ok(launches.some((l) => l.requests.some((r) => r.method === 'session/resume' && r.params.sessionId === rotatedNativeId)))
    await resumed.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
