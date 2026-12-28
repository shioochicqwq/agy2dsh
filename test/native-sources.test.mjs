import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { importHostModule } from '../src/node-runtime.mjs'
import { prepareHistory, writeHistory } from '../src/acp/native-history.mjs'
import { hasNativeGaps, readNativeBoundary, readNativeReference, readNativeSources, repairNativeHistory } from '../src/acp/native-sources.mjs'
import { proto, replace } from '../src/acp/protobuf.mjs'
import { fixture } from './fixtures/sqlite-seed.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const user = { role: 'user', content: 'visible question' }
const assistant = { role: 'assistant', content: 'visible answer' }
const call = { type: 'tool-call', id: 'abc', name: 'mcp_fixture', arguments: '{"n":42}' }
const request = { role: 'assistant', content: [call] }
const text = value => ({ type: 'text', text: value })
const output = { id: 'result', role: 'tool', toolName: call.name, toolCallId: call.id, content: [text('response')] }
const invocation = { type: 'tool/call', data: { callId: call.id, name: call.name, arguments: call.arguments, step: 2, turn: 1 } }
const event = message => ({ type: 'tool/result', data: { step: 2, turn: 1, message,
  meta: { agy: { status: message.isError ? 'failed' : 'completed', name: call.name } } } })

async function scenario(t, messages = [user, request, output, assistant]) {
  const f = fixture(t)
  const ctx = { ...f.context, nativeId: f.seed() }
  const history = await prepareHistory(messages)
  const trajectoryId = randomUUID()
  const edit = fn => f.withDb(ctx.nativeId, fn)
  edit(db => writeHistory(db, history, ctx, ctx.nativeId, trajectoryId))
  const update = (step, transform) => edit(db => {
    const { step_payload: payload } = db.prepare('SELECT step_payload FROM steps WHERE idx=?').get(step)
    db.prepare('UPDATE steps SET step_payload=? WHERE idx=?').run(transform(payload), step)
  })
  const extra = (type, body, status = 3) => edit(db => {
    const step = db.prepare('SELECT max(idx)+1 AS n FROM steps').get().n
    const meta = proto([20, proto([1, trajectoryId], [2, step], [4, ctx.nativeId])])
    db.prepare('INSERT INTO steps (idx,step_type,status,metadata,step_payload) VALUES (?,?,?,?,?)')
      .run(step, type, status, meta, proto([1, type], [4, status], [5, meta], body))
  })
  return { ...f, ctx, edit, update, extra, messages }
}

test('the last generation separates the local budget from usage and distinguishes legal, inherited and unexpected starts', async t => {
  const { ctx, extra, edit, update } = await scenario(t)
  extra(23, [30, proto([5, 'summary'], [12, 4], [30, proto([1, user.content])])])
  const generation = (idx, start, ordinal, reason) => edit(db => {
    const usage = proto([2, 100], [3, 8], [5, 20])
    const stat = (type, n) => [1, proto([2, type], [3, type !== 7 ? 1 : undefined], [4, n])]
    const window = proto([1, 68], [2, reason], [3, proto(stat(1, 9), stat(2, 11), stat(7, 48), [2, 68])], [4, 512000])
    const minusOne = Buffer.from('10ffffffffffffffffff01', 'hex')
    const chat = Buffer.concat([proto([1, start], [10, window]), ordinal === -1 ? minusOne : proto([2, ordinal])])
    const header = proto([1, 'system'], [3, 1465], [8, 'tool'], [9, chat], [17, proto([2, usage])])
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(idx, proto([1, header], [3, proto([6, 65536])]))
    return readNativeBoundary(ctx)
  })
  assert.equal(readNativeBoundary(ctx).generation, null)
  const full = generation(0, 0, -1)
  assert.equal(full.classification, 'full')
  assert.equal(full.checkpointIndex, -1)
  assert.equal(full.maxContextTokens, 512000)
  assert.equal(full.estimatedTokensUsed, 68)
  assert.equal(full.overheadTokens, 20)
  assert.equal(full.maxOutputTokens, 65536)
  assert.equal(full.toolTokens, 11)
  assert.equal(full.systemTokens, 9)
  assert.equal(full.modelId, 1465)
  assert.deepEqual(full.usage, { input: 100, output: 8, cacheRead: 20, total: 128 })
  assert.equal(generation(1, 4, undefined, 2).classification, 'checkpoint')
  assert.equal(generation(2, 4).classification, 'checkpoint')
  assert.equal(generation(3, 1, -1, 2).classification, 'unexpected')
  assert.equal(generation(4, 1, -1).classification, 'unexpected')
  assert.equal(generation(5, 4, -1).classification, 'unexpected')
  assert.equal(generation(6, 4, 1).classification, 'unexpected')
  update(4, p => replace(p, [30], proto([5, 'summary'], [12, 3])))
  assert.equal(generation(7, 4).classification, 'unexpected')
  assert.equal(readNativeSources(ctx).issues[0].code, 'checkpoint-identity')
  update(4, p => replace(p, [30], proto([5, 'summary'], [12, 4])))
  edit(db => db.exec('UPDATE steps SET status=1 WHERE idx=4'))
  assert.equal(generation(8, 4).classification, 'unexpected')
})

test('readNativeBoundary parses cacheWrite and reasoning without double-counting reasoning in total', async t => {
  const f = fixture(t)
  const nativeId = f.seed()
  const ctx = { ...f.context, nativeId }
  f.withDb(nativeId, db => {
    const usage = proto([2, 100], [3, 30], [4, 5], [5, 20], [9, 12], [10, 18])
    const window = proto([1, 68], [4, 512000])
    const chat = proto([1, 0], [10, window])
    const header = proto([1, 'system'], [3, 1465], [8, 'tool'], [9, chat], [17, proto([2, usage])])
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (0, ?)').run(proto([1, header], [3, proto([6, 65536])]))
  })
  const boundary = readNativeBoundary(ctx)
  assert.deepEqual(boundary.usage, {
    input: 100,
    output: 30,
    cacheRead: 20,
    total: 155,
    cacheWrite: 5,
    reasoning: 12,
  })
})

test('AGY 1.6.0 optional usage fields may change without hiding the replay boundary', async t => {
  const f = fixture(t)
  const ctx = { ...f.context, nativeId: f.seed(), agyVersion: '1.6.0' }
  const put = header => f.withDb(ctx.nativeId, db =>
    db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data) VALUES (0, ?)').run(proto([1, header])))
  const window = proto([1, 26], [4, 512_000])
  const chat = proto([1, 2], [10, window])
  for (const telemetry of [Buffer.alloc(0), proto([17, 1]), proto([17, Buffer.alloc(0)], [17, Buffer.alloc(0)]),
    proto([17, Buffer.from([0xff])])]) {
    put(Buffer.concat([proto([9, chat]), telemetry]))
    const boundary = readNativeBoundary(ctx)
    assert.equal(boundary.usage, undefined)
    assert.equal(boundary.classification, 'unexpected', 'an unproven prefix trim must still be rejected')
    assert.equal(boundary.startStepIndex, 2)
    assert.equal(boundary.maxContextTokens, 512_000)
    assert.equal(boundary.estimatedTokensUsed, 26)
  }
  put(proto([9, chat], [9, chat], [17, 1]))
  assert.throws(() => readNativeBoundary(ctx), { code: 'AGY_SQLITE_PROTOBUF_INCOMPATIBLE', message: /field 9/ })
})

test('visible bodies, structured calls, errors and child sources retain their original roles and identities', async t => {
  const f = await scenario(t, [user, request, { ...output, isError: true }, assistant])
  f.extra(17, [24, proto([3, proto([2, 'explicit error'], [7, 429])])], 7)
  const child = f.seed()
  const content = proto([114, proto([4, proto([4, 'task text'])])])
  f.withDb(child, db => {
    const id = db.prepare('SELECT trajectory_id FROM trajectory_meta').get().trajectory_id
    const meta = proto([20, proto([1, id], [4, child])])
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES(0,101,3,?,?)')
      .run(meta, Buffer.concat([proto([1, 101], [4, 3], [5, meta]), content]))
  })
  const snapshot = proto([4, proto([1, 'worker'], [2, 'A'])], [5, proto([1, child])])
  f.extra(23, [30, proto([5, 'raw summary'], [12, 5], [20, snapshot], [30, proto([1, user.content])], [31, proto([1, 'parent'])])])
  const source = readNativeSources(f.ctx)
  assert.deepEqual(source.issues, [])
  assert.equal(source.steps[0].text, user.content)
  assert.equal(source.steps[1].calls[0].arguments, call.arguments)
  assert.equal(source.steps[2].isError, true)
  assert.equal(source.steps[2].error.message, 'response')
  assert.equal(source.steps[3].text, assistant.content)
  assert.equal(source.steps[4].error.code, 429)
  assert.equal(source.checkpoints[0].checkpoint.summary, 'raw summary')
  assert.deepEqual(source.checkpoints[0].checkpoint.capturedUserRequests, [user.content])
  assert.deepEqual(source.checkpoints[0].checkpoint.capturedParentMessages, ['parent'])
  const ref = source.references.find(r => r.type === 'subagent')
  assert.ok(source.references.some(r => r.type === 'step' && r.nativeId === f.ctx.nativeId && r.step === 5))
  assert.equal(ref.nativeId, child)
  assert.equal(JSON.stringify(source).includes('task text'), false)
  assert.equal(readNativeReference(f.ctx, ref).steps[0].text, 'task text')
  assert.throws(() => readNativeReference(f.ctx, { ...ref, nativeId: randomUUID() }), /reference-mismatch/)
})

const original = 'alpha' + '大'.repeat(30000) + 'omega'
const bytes = Buffer.byteLength(original)
const preview = "The tool's output was truncated due to being too long.\n\nHere is a preview with the middle of the output truncated:\n" +
  `alpha\n<truncated ${bytes - 10} of ${bytes} bytes from the middle of the output>\nomega`

async function previewSource(t) {
  const message = { ...output, content: [text(preview)] }
  const f = await scenario(t, [user, request, message, assistant])
  const rel = join('antigravity-cli', 'brain', f.ctx.nativeId, '.system_generated', 'steps', '2', 'output.txt')
  const file = join(f.cwd, rel)
  mkdirSync(dirname(file), { recursive: true })
  const link = path => f.update(2, payload => replace(payload, [140, 2], proto([1, preview], [7, pathToFileURL(path).href])))
  const repair = options => repairNativeHistory({ ...f.ctx, events: [invocation, event(message)], messages: f.messages, ...options })
  return { ...f, file, rel, repair, message, link }
}

test('only a verified step URI can supply full output, with a durable hash and a separate selected surface', async t => {
  const { ctx, file, repair, link, messages, message } = await previewSource(t)
  assert.equal(hasNativeGaps({ messages }), true)
  assert.equal(hasNativeGaps({ messages: [message], selection: true }), true)
  const unavailable = await repair()
  assert.deepEqual(unavailable.warnings, [{ step: 2, code: 'preview-only' }])
  assert.equal(unavailable.messages, messages)
  assert.equal(hasNativeGaps({ messages, previousReferences: unavailable.references }), false)
  assert.equal(hasNativeGaps({ messages: [message], selection: true, previousReferences: unavailable.references }), false)
  for (const changed of [{ id: 'replaced' }, { content: [text(preview + '!')] }]) {
    assert.equal(hasNativeGaps({ messages: [request, { ...message, ...changed }], previousReferences: unavailable.references }), true)
  }
  link(file)
  assert.equal((await repair()).complete, false)
  writeFileSync(file, original, { flag: 'wx' })
  const selected = await repair({ messages: [message], selection: true })
  assert.equal(selected.complete, true)
  assert.equal(selected.messages.length, 1)
  assert.equal(textOf(selected.messages[0]), original)
  assert.equal(textOf(message), preview)
  const ref = selected.references.find(r => r.type === 'output')
  assert.ok(selected.references.every(r => r.callId === call.id && r.messageId === message.id))
  assert.equal(ref.bytes, bytes)
  assert.equal(ref.sha256, hash(original))
  assert.equal(readNativeReference(ctx, ref), original)
  assert.equal(JSON.stringify(selected.references).includes('alpha'), false)
  writeFileSync(file, original.replace('大', '黄'))
  assert.throws(() => readNativeReference(ctx, ref), /output-mismatch/)
  assert.equal((await repair({ previousReferences: [ref] })).complete, false)
  const retained = [{ role: 'user', content: 'retained summary', source: { kind: 'compact-checkpoint' } }, assistant]
  const unselected = await repair({ previousReferences: [ref], messages: retained })
  assert.equal(unselected.complete, true)
  assert.equal(unselected.messages, retained)
  assert.deepEqual(unselected.references, [])
})

function textOf(message) { return message.content.find(p => p.type === 'text').text }

test('the live worker profile must resolve to the same root, step and file; workspace paths and symlinks are rejected', async t => {
  const { cwd, file, rel, link, repair } = await previewSource(t)
  const view = join(cwd, 'agy2dsh', 'workers', 'acp-XYZ001')
  mkdirSync(view, { recursive: true })
  symlinkSync(join(cwd, 'antigravity-cli'), join(view, 'antigravity-cli'), 'junction')
  const outside = join(cwd, 'workspace-output')
  writeFileSync(outside, original, { flag: 'wx' })
  link(outside)
  assert.equal((await repair()).issues[0].code, 'foreign-output')
  link(join(view, rel))
  writeFileSync(file, original, { flag: 'wx' })
  assert.equal((await repair()).changed, true)
  link(join(dirname(file), '..', '3', 'output.txt'))
  assert.equal((await repair()).issues[0].code, 'foreign-output')
  const other = await previewSource(t)
  other.link(other.file)
  symlinkSync(outside, other.file)
  assert.equal((await other.repair()).issues[0].code, 'unsafe-output')
})

test('an omitted tool result is restored once, and legacy gaps require a complete, unambiguous correspondence', async t => {
  const { ctx, messages, update } = await scenario(t)
  const options = { ...ctx, events: [invocation], historyIncomplete: true }
  const incomplete = [user, request, assistant]
  assert.equal(hasNativeGaps({ messages: incomplete }), true)
  const restored = await repairNativeHistory({ ...options, messages: incomplete })
  assert.deepEqual(restored.issues, [])
  assert.equal(restored.changed, true)
  assert.equal(restored.messages[2].toolCallId, call.id)
  assert.equal(restored.references[0].messageId, restored.messages[2].id)
  assert.equal(textOf(restored.messages[2]), 'response')
  assert.equal((await repairNativeHistory({ ...options, messages })).complete, false)
  const clipped = [user, request, output, { ...assistant, id: 'a', content: 'visible ans' }]
  assert.equal((await repairNativeHistory({ ...options, messages: clipped })).complete, false)
  const receipt = { type: 'assistant/message', surfaceOp: 'append', data: { message: clipped.at(-1),
    meta: { agy: { nativeId: ctx.nativeId, nativeStep: 3, truncated: true, sha256: hash(assistant.content) } } } }
  const fixed = await repairNativeHistory({ ...options, messages: clipped, events: [invocation, receipt] })
  assert.equal(textOf(fixed.messages.at(-1)), assistant.content)
  for (const altered of [{ sourceEventSeqs: [0] }, { surfaceOp: { op: 'replace' } }]) {
    const denied = await repairNativeHistory({ ...options, messages: clipped, events: [invocation, { ...receipt, ...altered }] })
    assert.equal(denied.complete, false)
    assert.equal(denied.messages, clipped)
  }
  assert.equal((await repairNativeHistory({ ...options, messages: [{ role: 'user', content: 'visible' }, request, assistant] })).complete, false)
  const ambiguous = await repairNativeHistory({ ...options, messages: incomplete, events: [invocation, invocation] })
  assert.equal(ambiguous.messages, incomplete)
  assert.equal(ambiguous.complete, false)
  const removed = await repairNativeHistory({ ...options, messages: incomplete, events: [invocation, event(output)] })
  assert.equal(removed.messages, incomplete)
  assert.equal(removed.complete, false)
  const mismatch = await repairNativeHistory({ ...options, messages: incomplete, events: [{ ...invocation,
    data: { ...invocation.data, arguments: '{"n":41}' } }] })
  assert.equal(mismatch.complete, false)
  for (const override of [{ nativeId: randomUUID() }, { nativeStep: 99 }]) {
    const foreign = await repairNativeHistory({ ...options, messages: incomplete, events: [{ ...invocation,
      data: { ...invocation.data, ...override } }] })
    assert.equal(foreign.complete, false)
  }
  update(1, payload => replace(payload, [20, 7, 3], '{"n":41}'))
  assert.equal(readNativeSources(ctx).complete, false)
})

test('a missing native image restores the ordered original batch and refuses incomplete admission', async t => {
  const label = 'Showing binary file of type image/png'
  const message = { ...output, content: [text(label)] }
  const originals = [Buffer.from('first'), Buffer.from('second')]
  const f = await scenario(t, [user, request, message, assistant])
  f.update(2, payload => replace(payload, [140, 2], proto([1, label], ...originals.map(b => [4, proto([1, 'image/png'], [2, b])]))))
  const options = { ...f.ctx, messages: f.messages, events: [invocation, event(message)] }
  const result = await repairNativeHistory({ ...options, saveImages(images) {
    assert.deepEqual(images.map(i => i.data), originals)
    return images.map(({ data, mediaType }) => ({ attachmentId: hash(data), mediaType }))
  } })
  assert.deepEqual(result.issues, [])
  assert.equal(hasNativeGaps({ messages: result.messages }), false)
  assert.deepEqual(result.messages[2].content.slice(1).map(p => p.attachment.attachmentId), originals.map(hash))
  assert.ok(result.references.every(r => r.callId === call.id && r.messageId === message.id))
  assert.deepEqual(readNativeReference(f.ctx, result.references[1]).data, originals[1])
  for (const saveImages of [undefined, () => [], () => { throw new Error('fixture refused') }]) {
    const failed = await repairNativeHistory({ ...options, saveImages })
    assert.equal(failed.complete, false)
    assert.equal(failed.messages, f.messages)
    assert.match(failed.annotatedMessages[2].content.at(-1).text, /image unavailable/)
    assert.doesNotMatch(JSON.stringify(failed.annotatedMessages), /fixture refused/)
  }
  const ac = new AbortController()
  await assert.rejects(repairNativeHistory({ ...options, signal: ac.signal, saveImages() { ac.abort() } }), /aborted/)
  f.update(2, payload => replace(payload, [140, 2], proto([1, label])))
  assert.equal(readNativeSources(f.ctx).issues[0].code, 'unavailable-media')
})

test('type 17 guard diagnostics stay out of the recovered DSH surface', async t => {
  const { ctx, extra } = await scenario(t)
  extra(17, [24, proto([3, proto([1, 'diagnostic'], [2, 'guard failure'], [3, 'private log'], [7, 2])])])
  const repaired = await repairNativeHistory({ ...ctx, messages: [user, request, assistant], events: [invocation], historyIncomplete: true })
  assert.equal(repaired.complete, true)
  assert.deepEqual(repaired.messages.map(m => m.role), ['user', 'assistant', 'tool', 'assistant'])
  assert.doesNotMatch(JSON.stringify(repaired), /diagnostic|guard failure|private log/)
})

test('a native task retains public state and return data without following or injecting the task log', async t => {
  const { ctx, update } = await scenario(t)
  const task = proto([1, 'job-9'], [2, 'file:///do/not/read/task.log'], [3, 'completed'], [7, 'child response'])
  update(2, p => Buffer.concat([replace(p, [140, 2], proto()), proto([148, task])]))
  const recovered = await repairNativeHistory({ ...ctx, messages: [user, request, assistant], events: [invocation], historyIncomplete: true })
  assert.equal(recovered.complete, true)
  assert.deepEqual(JSON.parse(textOf(recovered.messages[2])), { id: 'job-9', status: 'completed', summary: 'child response' })
  assert.doesNotMatch(JSON.stringify(recovered), /task\.log/)
  assert.equal(recovered.references.length, 1)
})

test('0.4 RC1 attachment admission can reopen a native-only image and rejects corrupt bytes without a partial repair', {
  skip: !process.env.AGY2DSH_DSH_DIR,
}, async t => {
  const entry = join(process.env.AGY2DSH_DSH_DIR, 'node_modules/@deepseek-ai/dsh/package.json')
  const { Context } = await importHostModule('@deepseek-ai/cordis', entry)
  const { LocalAttachmentStore } = await importHostModule('@deepseek-ai/dsh-attachment-local', entry)
  const label = 'Showing binary file of type image/png'
  const message = { ...output, content: [text(label)] }
  const f = await scenario(t, [user, request, message, assistant])
  const host = new Context()
  try {
    await host.plugin(LocalAttachmentStore, { dshHome: f.cwd })
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    const options = { ...f.ctx, messages: f.messages, events: [invocation, event(message)],
      saveImages: images => host.attachments.saveImages(images) }
    const set = bytes => f.update(2, p => replace(p, [140, 2], proto([1, label], [4, proto([1, 'image/png'], [2, bytes])])))
    set(png)
    const result = await repairNativeHistory(options)
    assert.equal(result.complete, true)
    const ref = result.messages[2].content[1].attachment
    const saved = await host.attachments.readImage(ref)
    assert.ok(saved.data.length)
    assert.equal(saved.ref.mediaType, ref.mediaType)
    assert.equal(result.references[0].mediaType, 'image/png')
    assert.equal(result.references[0].attachmentId, ref.attachmentId)
    assert.equal(readNativeReference(f.ctx, result.references[0]).source.sha256, hash(png))
    set(Buffer.from('not an image'))
    const invalid = await repairNativeHistory(options)
    assert.equal(invalid.complete, false)
    assert.equal(invalid.messages, f.messages)
    assert.match(invalid.annotatedMessages[2].content[1].text, /image unavailable/)
  } finally { await host.fiber.dispose() }
})

test('corrupt metadata, malformed UTF-8 and missing step indices cannot authorize repair', async t => {
  const { ctx, update, edit } = await scenario(t)
  update(0, p => replace(p, [19, 2], Buffer.from([0xff])))
  update(1, p => replace(p, [5, 20, 4], randomUUID()))
  edit(db => db.exec('DELETE FROM steps WHERE idx=2'))
  const source = readNativeSources(ctx)
  assert.equal(source.complete, false)
  assert.deepEqual(source.issues.map(i => i.code), ['invalid-step', 'step-identity', 'missing-step'])
})
