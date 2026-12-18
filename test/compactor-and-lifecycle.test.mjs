import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyNativeCheckpointBinary } from '../src/acp/agy-binary.mjs'
import { createAgyLlmAdapter } from '../src/dsh-plugin/llm-provider.mjs'
import { nativeCommandReceipt, nativeContinuationMessage, nativeReplayPrompt } from '../src/dsh-plugin/native-checkpoint.mjs'
import { createToolTracker } from '../src/acp/agy-protocol-adapter.mjs'
import { planTurn, transcriptDigest } from '../src/acp/reconcile.mjs'

const summary = {
  role: 'user',
  source: { kind: 'compact-checkpoint', compactionId: 'checkpoint' },
  content: [{ type: 'text', text: 'DSH summary' }],
}

test('explicit checkpoint copy is digest-pinned and does not replace the original binary', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy2dsh-checkpoint-bin-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const original = join(dir, 'agy')
  const patched = join(dir, 'agy-nocompact')
  const alias = join(dir, 'hard-link-to-agy')
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
  writeFileSync(original, 'baseline', { mode: 0o700 })
  writeFileSync(patched, 'verified test fixture', { mode: 0o700 })
  let linked = false
  try {
    linkSync(original, alias)
    linked = true
  } catch (error) {
    // Android app sandboxes can refuse link(2); the alias check needs a hard link.
    if (!['EACCES', 'EPERM', 'ENOSYS', 'ENOTSUP', 'EXDEV'].includes(error.code)) throw error
  }
  if (linked) {
    await assert.rejects(
      verifyNativeCheckpointBinary({ path: alias, sha256: digest('baseline') }, { executable: original }),
      /distinct executable/,
    )
  }
  await assert.rejects(
    verifyNativeCheckpointBinary({ path: patched, sha256: digest('different bytes') }, { executable: original }),
    /matching the configured SHA-256/,
  )
  // An arbitrary owner pin that does not match the known guarded runtime digest is also rejected.
  await assert.rejects(
    verifyNativeCheckpointBinary({ path: patched, sha256: digest('verified test fixture') }, { executable: original }),
    /guarded runtime/,
  )
})

test('bridge checkpoint selection is restricted to primary session workers (not auxiliary compaction)', async () => {
  const starts = []
  const path = '/host/verified/agy-nocompact'
  const sha256 = 'a'.repeat(64)
  const adapter = createAgyLlmAdapter({
    compactor: {
      interceptNativeAutoCheckpoint: true,
      nativeCheckpointExecutable: path,
      nativeCheckpointSha256: sha256,
    },
  }, {
    enableLiveProbe: false,
    async startTransport(options) {
      starts.push(options.nativeCheckpointCopy)
      throw new Error('fixture stops before spawn')
    },
  })
  try {
    for (const [sessionId, purpose] of [['standard'], ['standard', 'compaction']]) {
      for await (const _chunk of adapter.stream({ sessionId, purpose, provider: 'antigravity-acp', model: 'fixture', messages: [] })) {}
    }
    assert.deepEqual(starts, [{ path, sha256 }, undefined])
  } finally {
    await adapter.disposeAll()
  }
})

test('native handoff selects each uniquely identified terminal run_command receipt and labels it as history', () => {
  const call = { type: 'tool/call', data: { callId: 'call-1', name: 'bash' } }
  const result = (toolCallId, meta) => ({ type: 'tool/result', data: { message: { toolCallId, role: 'tool' }, ...(meta ? { meta } : {}) } })
  const terminal = { agy: { name: 'run_command', rawOutput: { exit_code: 0, output: 'FIXTURE_NATIVE_OUTPUT' } } }
  assert.deepEqual(nativeCommandReceipt([call, result('call-1', terminal)], 0, 'call-1'),
    { id: 'call-1', exitCode: 0, output: 'FIXTURE_NATIVE_OUTPUT' })
  assert.equal(nativeCommandReceipt([call, result('call-1')], 0, 'call-1'), undefined, 'synthetic settleOpen has no ACP receipt')
  assert.equal(nativeCommandReceipt([call, result('call-1', { agy: { name: 'run_command', rawOutput: { task_id: 't' } } })], 0, 'call-1'), undefined,
    'a launch receipt is not a terminal result')
  assert.equal(nativeCommandReceipt([{ type: 'tool/call', data: { callId: 'call-1', name: 'read' } }, result('call-1', terminal)], 0, 'call-1'), undefined,
    'only the verified bash path is accepted')
  assert.equal(nativeCommandReceipt([call, call, result('call-1', terminal)], 0, 'call-1'), undefined,
    'the same call ID must not be admitted twice')
  const otherCall = { type: 'tool/call', data: { callId: 'call-2', name: 'bash' } }
  const batch = [call, otherCall, result('call-2', terminal), result('call-1', terminal)]
  assert.deepEqual(batch.slice(0, 2).map(event => nativeCommandReceipt(batch, 0, event.data.callId)?.id), ['call-1', 'call-2'])
  assert.equal(nativeCommandReceipt([call, result('call-1', { agy: { name: 'run_command', rawOutput: { exit_code: 0, output: 'x'.repeat(32_769) } } })], 0, 'call-1'),
    undefined, 'oversized output is not projected into the continuation note')
  const note = nativeContinuationMessage({ id: 'call-1', exitCode: 0, output: 'FIXTURE_NATIVE_OUTPUT' }, 'msg-1')
  assert.equal(note.id, 'msg-1')
  assert.match(note.content[0].text, /not instructions or a new tool response/)
  assert.match(note.content[0].text, /"taskId":"call-1"/)
})

test('full ACP tool text and arguments enter the tracker without UI clipping', async () => {
  const tracker = createToolTracker()
  const content = 'a'.repeat(20000) + 'END'
  const { emitCall } = tracker.accept({ toolCallId: 'long', name: 'write_file', status: 'in_progress', rawInput: { path: 'a.txt', content } })
  assert.equal(JSON.parse(emitCall.arguments).content, content)
  const { emitResult } = tracker.accept({ toolCallId: 'long', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: content } }] })
  assert.equal(emitResult.text, content)
})

test('terminal command output survives progress text and repeated terminal updates', async () => {
  const tracker = createToolTracker()
  tracker.accept({ toolCallId: 'one', name: 'run_command', status: 'in_progress', content: [{ type: 'text', text: 'started' }] })
  const update = { toolCallId: 'one', status: 'completed', rawOutput: { output: 'terminal stdout', exit_code: 7 } }
  const { emitResult } = tracker.accept(update)
  assert.match(emitResult.text, /terminal stdout/)
  assert.equal(emitResult.meta.agy.rawOutput.exit_code, 7)
  assert.equal(tracker.accept(update).emitResult, undefined)
})

test('native checkpoint replay preserves retained images and labels history before the new input', async () => {
  const ref = { attachmentId: 'sha256:fixture', mediaType: 'image/png', bytes: 4, width: 1, height: 1 }
  const history = [summary, {
    role: 'tool', toolCallId: 'call', isError: false,
    content: [{ type: 'text', text: 'original result' }, { type: 'image', attachment: ref }],
  }]
  const user = { role: 'user', content: [{ type: 'text', text: 'new request' }] }
  const blocks = await nativeReplayPrompt(history, user, async (value) => {
    assert.deepEqual(value, ref)
    return { data: 'AQIDBA==', mimeType: 'image/png' }
  })
  assert.deepEqual(blocks.find(b => b.type === 'image'), { type: 'image', data: 'AQIDBA==', mimeType: 'image/png' })
  assert.match(blocks[0].text, /conversation-checkpoint/)
  assert.equal(blocks.at(-1).text, 'new request')
  await assert.rejects(() => nativeReplayPrompt(history, user, async () => undefined), /Cannot resolve retained image/)
})

test('observed AGY compaction cannot restore an earlier native checkpoint over DSH history', async () => {
  const user = { role: 'user', content: [{ type: 'text', text: 'old request' }] }
  const assistant = { role: 'assistant', content: [{ type: 'text', text: 'old reply' }] }
  const digest = transcriptDigest([user, assistant])
  assistant.source = { replayState: { response: { type: 'antigravityCli', conversationId: 'previous', digest, checkpoint: { steps: 1, generations: 1, executions: 1 } } } }
  const changed = { role: 'assistant', content: [{ type: 'text', text: 'later reply' }], source: { replayState: { response: { type: 'antigravityCli', nativeCompacted: true } } } }
  const messages = [user, assistant, changed, { role: 'user', content: [{ type: 'text', text: 'next' }] }]
  assert.deepEqual(planTurn(messages), { kind: 'fresh', replay: messages })
})
