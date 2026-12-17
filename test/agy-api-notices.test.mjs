import assert from 'node:assert/strict'
import test from 'node:test'
import { AgyBridgeHost } from '../src/acp/agy-bridge-host.mjs'

const notice = '⚠ NOT_FOUND (code 404): Requested entity was not found.'
const hello = { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.30' } }
const session = { sessionId: 'fixture', configOptions: [
  { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
] }

function reply({ onUpdate }, chunks) {
  for (const text of chunks) onUpdate({ sessionId: session.sessionId, update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text },
  } })
  return { stopReason: 'end_turn' }
}

async function bridge(chunks) {
  const { promise: exited, resolve: close } = Promise.withResolvers()
  const host = new AgyBridgeHost({
    readCheckpoint: () => undefined,
    startTransport: async opts => ({
      exited, close,
      connection: {
        initialize: async () => hello, newSession: async () => session,
        setSessionConfigOption: async () => ({ configOptions: [] }),
        prompt: async () => reply(opts, chunks), closeSession: async () => ({}),
      },
    }),
  })
  try {
    const result = await Array.fromAsync(host.stream({ provider: 'antigravity-acp', model: 'gemini-4-neon',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }] }))
    return { reason: result.at(-1).reason, text: result.filter(c => c.type === 'text-delta').map(c => c.text).join('') }
  } finally {
    await host.dispose({ deleteOwned: false })
  }
}

test('bridge recognizes only terminal AGY API banners across chunk boundaries', async () => {
  for (const [chunks, code, status] of [
    [['progress\n⚠', '️ NOT_FO', 'UND (code 404): missing\r\n'], 'HTTP_404', 404],
    [['⚠ PERMISSION_DENIED (code 403): not authorized'], 'HTTP_403', 403],
    [['⚠ DEADLINE_EXCEEDED (code 504): timed out'], 'TIMEOUT', 504],
    [['⚠ INVALID_ARGUMENT (code 400): context window exceeded'], 'CONTEXT_WINDOW_EXCEEDED', 400],
    [['⚠ UNAVAILABLE (code 503): server busy'], 'SERVER', 503],
    [['⚠ RESOURCE_EXHAUSTED (code 429): quota reached'], 'QUOTA', 429],
  ]) {
    const { reason, text } = await bridge(chunks)
    assert.equal(reason.kind, 'error')
    assert.equal(reason.failure.code, code)
    assert.equal(reason.failure.status, status)
    assert.equal(text.trim(), chunks.length > 1 ? 'progress' : '')
  }
})

test('ordinary warnings, inline examples and recovered retries stay visible', async () => {
  for (const chunks of [
    ['⚠ Please review these changes.'], ['Example: ', notice], ['```\n', notice, '\n```'],
    ['⚠ EXAMPLE (code 404): sample'], ['⚠ NOT_FOUND (code 200): sample'],
    ['⚠ API error (attempt 1): UNAVAILABLE (code 503): busy\n', 'Recovered'],
    ['⚠ NOT_FOUND (code 404): missing\n', 'Recovered'],
  ]) {
    assert.deepEqual(await bridge(chunks), { reason: { kind: 'stop' }, text: chunks.join('') })
  }
})
