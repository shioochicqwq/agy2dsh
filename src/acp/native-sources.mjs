/** Read only typed AGY fields. UI transcripts, rendered checkpoint
 * excerpts and paths in generated text are never input sources. */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createToolTracker } from './agy-protocol-adapter.mjs'
import { conversationStorePath, readConversationRows } from './conversation-store.mjs'
import { sqliteProtobufError } from './native-history.mjs'
import { fields, one } from './protobuf.mjs'
import { stableStringify } from './reconcile.mjs'

const sha = value => createHash('sha256').update(value).digest('hex')
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const empty = Buffer.alloc(0)
const text = (data, field) => decoder.decode(one(data, field, 2, empty))
const optional = (data, field) => one(data, field, 2, empty)
const number = (data, field, fallback = 0) => {
  const value = one(data, field, 0, fallback)
  if (!Number.isSafeInteger(value)) throw new Error('Invalid AGY source integer')
  return value
}
function repeated(bytes, field) {
  return fields(bytes).filter(f => f.number === field).map(f => {
    if (f.wire !== 2) throw new Error('Invalid AGY repeated field')
    return f.value
  })
}

function usageOf(header) {
  // Usage is telemetry, not proof of a valid replay/checkpoint boundary.
  // AGY may change this optional submessage independently of the boundary.
  try { return parseUsage(header) } catch { return undefined }
}

function parseUsage(header) {
  const data = optional(optional(header, 17), 2)
  if (!data.length) return
  const input = number(data, 2), output = number(data, 3), cacheRead = number(data, 5)
  const cacheWrite = number(data, 4), reasoning = number(data, 9)
  // ModelUsageStats: input_tokens excludes cache traffic, output_tokens already
  // includes thinking_output_tokens (reasoning is an informational subset).
  const total = input + output + cacheRead + cacheWrite
  if (!Number.isSafeInteger(total)) throw new Error('Invalid AGY source usage')
  return {
    input, output, cacheRead, total,
    ...(cacheWrite > 0 ? { cacheWrite } : {}),
    ...(reasoning > 0 ? { reasoning } : {}),
  }
}

function tokenBreakdown(window) {
  const data = optional(window, 3)
  if (!data.length) return {}
  let overheadTokens = 0, systemTokens = 0, toolTokens = 0, chatTokens = 0
  for (const item of repeated(data, 1)) {
    const tokens = number(item, 4)
    if (number(item, 3) === 1) overheadTokens += tokens
    switch (number(item, 2)) {
      case 1: systemTokens += tokens; break
      case 2: toolTokens += tokens; break
      case 7: chatTokens += tokens; break
    }
  }
  if (!Number.isSafeInteger(overheadTokens + chatTokens) || overheadTokens + chatTokens !== number(data, 2) ||
      number(data, 2) !== number(window, 1)) return {}
  return { overheadTokens, systemTokens, toolTokens, chatTokens }
}

// The live guard reads a single generation, one high water mark and (for
// nonzero starts) one indexed step. Never enumerate or copy the trajectory.
export function readBoundaryFromDb(db, nativeId, trajectoryId) {
  const steps = db.prepare('SELECT coalesce(max(idx)+1,0) AS n FROM steps').get().n
  const last = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get()
  const base = { nativeId, steps, generation: last?.idx ?? null, startStepIndex: 0, checkpointIndex: -1 }
  if (!last) return { ...base, classification: 'full' }
  const header = one(last.data, 1)
  const chat = optional(header, 9)
  if (!chat.length) return { ...base, classification: 'unknown' }
  const startStepIndex = number(chat, 1)
  // This is a checkpoint ordinal (zero is omitted), NOT a trajectory index.
  const ordinal = one(chat, 2, 0, 0)
  const checkpointIndex = ordinal === 0xffffffffffffffffn ? -1 : ordinal
  if (!Number.isSafeInteger(checkpointIndex)) throw new Error('Invalid AGY checkpoint ordinal')
  const window = optional(chat, 10)
  const settings = optional(last.data, 3)
  let classification = startStepIndex ? 'unexpected' : 'full'
  if (startStepIndex && checkpointIndex >= 0) {
    const row = db.prepare('SELECT * FROM steps WHERE idx=? AND step_type=23 AND status=3').get(startStepIndex)
    if (row) {
      const cp = one(row.step_payload, 30)
      if (stepIdentityMatches(row, nativeId, trajectoryId) && number(cp, 1) === checkpointIndex &&
          number(cp, 12) === startStepIndex && number(cp, 11) < startStepIndex && text(cp, 5).trim()) {
        classification = 'checkpoint'
      }
    }
  }
  return { ...base, startStepIndex, checkpointIndex, classification, usage: usageOf(header),
    maxOutputTokens: number(settings, 6) || undefined,
    maxContextTokens: number(window, 4) || undefined, estimatedTokensUsed: number(window, 1) || undefined,
    truncationReason: number(window, 2), modelId: number(header, 3) || undefined,
    systemBytes: optional(header, 1).length, toolBytes: repeated(header, 8).reduce((n, b) => n + b.length, 0),
    ...tokenBreakdown(window) }
}

export function readNativeBoundary(context) {
  return readConversationRows(context, (db, trajectoryId) => {
    try {
      return readBoundaryFromDb(db, context.nativeId, trajectoryId)
    } catch (error) {
      if (error?.code) throw error
      throw sqliteProtobufError(error?.message ?? String(error), {
        agyVersion: context?.agyVersion ?? 'unknown',
        field: 'gen_metadata.data',
        cause: error,
      })
    }
  })
}

function requireSource(condition, code) {
  if (!condition) throw Object.assign(new Error(`Invalid AGY source (${code})`), { sourceCode: code })
}

function appRoot({ geminiDir, appDataDir, nativeId }) {
  return resolve(dirname(dirname(conversationStorePath(geminiDir, nativeId, appDataDir))))
}

// Never interpret an arbitrary supplied URI as a path. Build the one file
// that belongs to this step and require the protobuf field to agree exactly.
function sidecar(ctx, ref, uri) {
  const base = appRoot(ctx)
  const relative = join('brain', ctx.nativeId, '.system_generated', 'steps', String(ref.step), 'output.txt')
  const file = join(base, relative)
  const previous = ctx.previousReferences?.find(r => r.type === 'output' && r.nativeId === ref.nativeId &&
    r.trajectoryId === ref.trajectoryId && r.step === ref.step)
  if (uri !== pathToFileURL(file).href) {
    // Hook workers create a temporary profile with a symlink to this exact
    // app directory. Never open a supplied path. A retired view additionally
    // requires a prior, durable hash of this step's verified output.
    const workers = resolve(ctx.geminiDir, 'agy2dsh', 'workers')
    const path = fileURLToPath(uri)
    const worker = path.slice(workers.length + 1, workers.length + 11)
    const view = join(workers, worker, basename(base))
    requireSource(/^acp-[a-z0-9]{6}$/i.test(worker) && uri === pathToFileURL(join(view, relative)).href, 'foreign-output')
    try { requireSource(realpathSync(view) === realpathSync(base), 'foreign-output') }
    catch (error) { if (!previous || error.code !== 'ENOENT') throw error }
  }
  const expected = join(realpathSync(base), relative)
  requireSource(realpathSync(file) === expected && lstatSync(file).isFile(), 'unsafe-output')
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const before = fstatSync(fd, { bigint: true })
    requireSource(before.isFile() && before.nlink === 1n && before.size > 0n, 'unsafe-output')
    const data = readFileSync(fd)
    const after = lstatSync(file, { bigint: true })
    requireSource(realpathSync(file) === expected && before.size === BigInt(data.length) &&
      ['dev', 'ino', 'size', 'ctimeNs', 'mtimeNs'].every(k => before[k] === after[k]), 'unstable-output')
    requireSource(!previous || (previous.bytes === data.length && previous.sha256 === sha(data)), 'output-mismatch')
    return data
  } finally { closeSync(fd) }
}

const previewHeader = "The tool's output was truncated due to being too long"
const binaryLabel = /^Showing binary file of type\b/
function checkPreview(preview, full) {
  if (preview === full && !preview.startsWith(previewHeader)) return
  const split = '\nHere is a preview with the middle of the output truncated:\n'
  const cut = preview.indexOf(split)
  requireSource(preview.startsWith(previewHeader) && cut >= 0, 'output-mismatch')
  const match = /^([\s\S]*)\n<truncated (\d+) of (\d+) bytes from the middle of the output>\n([\s\S]*)$/.exec(preview.slice(cut + split.length))
  requireSource(match && Number(match[3]) === Buffer.byteLength(full) && Number(match[2]) > 0 &&
    Buffer.byteLength(match[1]) + Buffer.byteLength(match[4]) + Number(match[2]) === Number(match[3]) &&
    full.startsWith(match[1]) && full.endsWith(match[4]), 'output-mismatch')
}

function parseCall(bytes) {
  const id = text(bytes, 1), name = text(bytes, 2), json = text(bytes, 3)
  const args = JSON.parse(json)
  requireSource(id.trim() && name.trim() && args && typeof args === 'object' && !Array.isArray(args), 'invalid-call')
  return { id, name, arguments: json }
}

function parseError(data) {
  if (!data.length) return undefined
  // f1 can be the raw upstream error. Keep provider-private diagnostics out
  // of message text if a public description is available.
  return { message: text(data, 2) || text(data, 3) || text(data, 1), detail: text(data, 3), code: number(data, 7) }
}

function parseCheckpoint(payload, ctx) {
  const data = one(payload, 30)
  const captured = field => repeated(data, field).map(v => text(v, 1))
  const subagents = repeated(data, 20).map(snapshot => {
    const agent = optional(snapshot, 4), link = one(snapshot, 5)
    const nativeId = text(link, 1)
    conversationStorePath(ctx.geminiDir, nativeId, ctx.appDataDir) // validate the linked UUID
    requireSource(nativeId !== ctx.nativeId, 'cyclic-subagent')
    return { nativeId, type: text(agent, 1), name: text(agent, 2), sha256: sha(snapshot), bytes: snapshot.length }
  })
  return { index: number(data, 1), start: number(data, 11), end: number(data, 12), summary: text(data, 5),
    intent: text(data, 4), title: text(data, 10), totalSubagents: number(data, 27),
    capturedUserRequests: captured(30), capturedParentMessages: captured(31), subagents,
    sections: repeated(data, 26).map(section => ({ label: text(section, 1), sha256: sha(section) })) }
}

function readMedia(body, field, ref, references) {
  return repeated(body, field).map((image, index) => {
    const data = one(image, 2), mediaType = text(image, 1)
    requireSource(data.length > 0 && /^image\/(?:png|jpeg|gif|webp)$/.test(mediaType), 'unavailable-media')
    const source = { ...ref, type: 'media', index, mediaType, sha256: sha(data), bytes: data.length }
    references.push(source)
    return { data, mediaType, source }
  })
}

function stepIdentityMatches(row, nativeId, trajectoryId) {
  const { idx: step, step_type: type, status, step_payload: payload, metadata } = row
  const link = one(metadata, 20)
  return row.step_format === 0 && one(payload, 5).equals(metadata) && number(payload, 1) === type &&
    number(payload, 4) === status && text(link, 1) === trajectoryId && number(link, 2) === step &&
    text(link, 4) === nativeId
}

function parseStep(row, ctx, trajectoryId, references) {
  const { idx: step, step_type: type, status, step_payload: payload, metadata, error_details: details } = row
  const ref = { nativeId: ctx.nativeId, trajectoryId, kind: 'source', step }
  const link = one(metadata, 20)
  requireSource(stepIdentityMatches(row, ctx.nativeId, trajectoryId), 'step-identity')
  requireSource(status === 3 || ([17, 132].includes(type) && [6, 7].includes(status)), 'unfinished-step')
  const result = { step, type, status, phase: number(link, 3), execution: text(metadata, 12),
    source: { ...ref, type: 'step', sha256: sha(payload), bytes: payload.length } }
  switch (type) {
    case 14: {
      const user = one(payload, 19)
      result.text = text(user, 2)
      result.media = readMedia(user, 9, ref, references)
      requireSource(result.media.length || !repeated(user, 4).some(b => b.length), 'unavailable-media')
      break
    }
    case 15: {
      const assistant = one(payload, 20)
      result.text = text(assistant, 1)
      result.calls = repeated(assistant, 7).map(parseCall)
      break
    }
    case 17:
      result.error = parseError(one(one(payload, 24), 3))
      break
    case 23:
      result.checkpoint = parseCheckpoint(payload, ctx)
      // Pin both ends of each link. The parent row must still be present when
      // a later reader authenticates the child after the parent is rotated.
      if (result.checkpoint.subagents.length) references.push(result.source)
      for (const child of result.checkpoint.subagents) references.push({ ...ref, type: 'subagent',
        nativeId: child.nativeId, parentNativeId: ctx.nativeId, bytes: child.bytes, sha256: child.sha256 })
      break
    case 101: {
      const system = one(payload, 114), msg = optional(system, 2)
      result.text = text(optional(system, 4), 4) || text(optional(msg, 10), 1) || text(msg, 1) || text(system, 1)
      break
    }
    case 132: {
      const output = optional(optional(payload, 140), 2)
      const embedded = optional(payload, 31)
      requireSource(!details?.length || !embedded.length || embedded.equals(details), 'error-mismatch')
      result.call = parseCall(one(metadata, 4))
      result.preview = text(output, 1)
      result.isError = status !== 3
      result.error = parseError(embedded.length ? embedded : details ?? empty)
      result.text = result.isError ? result.error?.message || result.preview : result.preview
      const task = optional(payload, 148)
      if (task.length) {
        result.task = { id: text(task, 1), status: text(task, 3), summary: text(task, 7) }
        // Only these public fields belong to the parent. Keep log URIs and
        // child messages out of its transcript.
        if (!result.text && !result.isError) result.text = JSON.stringify(result.task)
        references.push(result.source)
      }
      result.media = readMedia(output, 4, ref, references)
      requireSource(!binaryLabel.test(result.preview) || result.media.length, 'unavailable-media')
      requireSource(!result.isError || result.text, 'missing-error')
      const uri = text(output, 7)
      // A sidecar attached to a discarded prefix is outside the selected
      // surface. Keep validating call identity without reopening its contents.
      if (ctx.selectedCalls && !ctx.selectedCalls.has(result.call.id)) break
      if (uri) {
        const full = sidecar(ctx, ref, uri)
        const original = decoder.decode(full)
        checkPreview(result.preview, original)
        result.output = { ...ref, type: 'output', bytes: full.length, sha256: sha(full) }
        references.push(result.output)
        result.fullText = original
        if (!result.isError) result.text = original
      } else if (result.preview.startsWith(previewHeader)) result.previewOnly = true
      break
    }
    default: requireSource(false, 'unknown-step')
  }
  return result
}

function sameCall(a, b) {
  return a?.id === b.id && a.name === b.name &&
    stableStringify(JSON.parse(a.arguments)) === stableStringify(JSON.parse(b.arguments))
}

/** On-demand full reconstruction; never log or persist the returned bodies.
 * Per-step failures are explicit. The references alone are safe to retain. */
export function readNativeSources(ctx) {
  return readConversationRows(ctx, (db, trajectoryId) => {
    const { nativeId } = ctx
    const boundary = readBoundaryFromDb(db, nativeId, trajectoryId)
    const references = [], issues = [], steps = [], checkpoints = [], warnings = []
    const calls = new Map(), pending = new Set()
    let expected = 0
    for (const row of db.prepare('SELECT * FROM steps ORDER BY idx').iterate()) {
      ctx.signal?.throwIfAborted()
      if (row.idx !== expected) issues.push({ step: expected, code: 'missing-step' })
      expected = row.idx + 1
      try {
        const refs = []
        const item = parseStep(row, ctx, trajectoryId, refs)
        for (const call of item.calls ?? []) {
          requireSource(!calls.has(call.id), 'duplicate-call')
          calls.set(call.id, call)
          pending.add(call.id)
        }
        if (item.call) {
          requireSource(pending.has(item.call.id) && sameCall(calls.get(item.call.id), item.call), 'unmatched-result')
          pending.delete(item.call.id)
        }
        if (item.checkpoint) {
          requireSource(item.checkpoint.end === item.step && item.checkpoint.start < item.step &&
            item.checkpoint.index === checkpoints.length && item.checkpoint.summary.trim(), 'checkpoint-identity')
          checkpoints.push(item)
        }
        if (item.previewOnly) warnings.push({ step: item.step, code: 'preview-only' })
        references.push(...refs)
        steps.push(item)
      } catch (error) {
        issues.push({ step: row.idx, code: error.sourceCode ?? (error.code === 'ENOENT' ? 'missing-output' : 'invalid-step') })
      }
    }
    if (pending.size) issues.push({ code: 'missing-result' })
    return { nativeId, trajectoryId, steps, checkpoints, boundary, references, issues, warnings, complete: !issues.length }
  })
}

/** Revalidate the original row and the exact bytes, not just a saved path.
 * Child conversations are separate on-demand reads, never inlined in the parent. */
export function readNativeReference(ctx, reference) {
  const id = reference.type === 'subagent' ? reference.parentNativeId : reference.nativeId
  requireSource(ctx.nativeId === id && Number.isSafeInteger(reference.step) && reference.step >= 0 &&
    reference.kind === 'source' && ['step', 'output', 'subagent', 'media'].includes(reference.type), 'reference-identity')
  const child = reference.type === 'subagent'
  const item = readConversationRows(ctx, (db, trajectoryId) => {
    requireSource(trajectoryId === reference.trajectoryId, 'reference-trajectory')
    const row = db.prepare('SELECT * FROM steps WHERE idx=?').get(reference.step)
    requireSource(row, 'missing-step')
    return parseStep(row, { ...ctx, previousReferences: [reference, ...(ctx.previousReferences ?? [])] }, trajectoryId, [])
  })
  const media = item.media?.[reference.index]
  const actual = child ? item.checkpoint?.subagents.find(s => s.nativeId === reference.nativeId)
    : reference.type === 'media' ? media?.source : reference.type === 'output' ? item.output : item.source
  requireSource(actual && actual.bytes === reference.bytes && actual.sha256 === reference.sha256, 'reference-mismatch')
  if (child) return readNativeSources({ ...ctx, nativeId: reference.nativeId })
  if (reference.type === 'media') return media
  return reference.type === 'output' ? item.fullText : item
}

const parts = message => typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content ?? []
const callsOf = message => message.role === 'assistant' ? parts(message).filter(p => p.type === 'tool-call') : []
const idOf = message => message.toolCallId ?? message.source?.callId
const textOf = message => parts(message).filter(p => p.type === 'text').map(p => p.text).join('')
const needsOutput = message => parts(message).some(p => p.type === 'text' && p.text.startsWith(previewHeader))
const needsMedia = message => parts(message).some(p => p.type === 'text' && binaryLabel.test(p.text)) &&
  !parts(message).some(p => p.type === 'image' && p.attachment?.attachmentId)

// A verified preview without a sidecar is final for that exact result, even
// after the original worker rotates. Changed text or IDs invalidate the proof.
function knownPreview(message, references) {
  if (!message.id || !idOf(message) || !references?.length) return false
  const previous = references.find(r => r.type === 'step' && r.previewOnly &&
    r.callId === idOf(message) && r.messageId === message.id)
  return previous && previous.previewSha256 === sha(textOf(message))
}

/** Only the active DSH surface defines the selection. A raw event omitted by a
 * checkpoint, branch, or a compactor's range must not be reinserted. */
export function hasNativeGaps({ messages, selection = false, previousReferences }) {
  const pending = new Set()
  for (const message of messages) {
    if (!selection) for (const call of callsOf(message)) {
      if (!call.id || pending.has(call.id)) return true
      pending.add(call.id)
    }
    if (message.role !== 'tool') continue
    if (needsMedia(message) || (!selection && !pending.delete(idOf(message))) ||
        (needsOutput(message) && !knownPreview(message, previousReferences))) return true
  }
  return pending.size > 0
}

function uniqueMap(items, key) {
  const map = new Map()
  for (const item of items) {
    const id = key(item)
    if (id) map.set(id, map.has(id) ? null : item)
  }
  return map
}

// Preserve the ACP label, the actual terminal status and the original event.
// This is deliberately a separate display candidate, never a successful repair.
function annotateMissingMedia(messages) {
  const annotated = messages.map(message => {
    if (message.role !== 'tool' || !needsMedia(message)) return message
    const content = parts(message)
    if (content.some(p => p.type === 'text' && p.text.startsWith('[image unavailable:'))) return message
    return { ...message, content: [...content, { type: 'text',
      text: '[image unavailable: the native attachment could not be verified or admitted]' }] }
  })
  return annotated.some((m, i) => m !== messages[i]) ? annotated : undefined
}

function verifyCallPair(step, visibleCall, message, rawCall, rawResult) {
  const call = step.call
  // Reuse the ACP adapter's own normalization (read_file -> read etc.).
  const canonical = createToolTracker().accept({ sessionUpdate: 'tool_call', toolCallId: call.id,
    name: call.name, rawInput: JSON.parse(call.arguments) }).emitCall
  requireSource(rawCall !== null && rawResult !== null, 'ambiguous-events')
  if (rawCall && rawResult) requireSource(rawCall.step === rawResult.step && rawCall.turn === rawResult.turn, 'event-step')
  const raw = rawResult?.meta?.agy
  for (const item of [rawCall, rawResult, raw]) {
    if (item?.nativeId) requireSource(item.nativeId === step.source.nativeId, 'event-session')
    if (item?.nativeStep != null) requireSource(item.nativeStep === step.step, 'event-step')
  }
  if (raw) requireSource((!raw.name || raw.name === call.name) && (!raw.status ||
    (step.isError ? ['failed', 'cancelled'] : ['completed']).includes(raw.status)), 'receipt-status')
  for (const entry of [rawCall, visibleCall]) {
    if (!entry) continue
    requireSource(entry.name === canonical.name || entry.name === call.name, 'call-name')
    if (entry.arguments) {
      const args = stableStringify(JSON.parse(entry.arguments))
      requireSource([canonical.arguments ?? '{}', call.arguments].some(value => stableStringify(JSON.parse(value)) === args) ||
        (args === '{}' && raw?.arguments && stableStringify(JSON.parse(raw.arguments)) ===
        stableStringify(JSON.parse(canonical.arguments ?? '{}'))), 'call-arguments')
    }
  }
  if (message) requireSource((!message.source?.callId || message.source.callId === call.id) &&
    (!message.toolName || [call.name, canonical.name].includes(message.toolName)) &&
    (!rawResult?.message?.id || message.id === rawResult.message.id) && Boolean(message.isError) === step.isError,
    'result-identity')
}

async function attachMedia(content, row, ctx) {
  if (!row.media.length) return content
  const images = content.filter(p => p.type === 'image')
  if (images.length) {
    requireSource(images.length === row.media.length && images.every(image => image.attachment?.attachmentId), 'media-order')
    return content
  }
  requireSource(!row.isError && ctx.saveImages, 'unavailable-media')
  ctx.signal?.throwIfAborted()
  let refs
  try { refs = await ctx.saveImages(row.media.map(({ data, mediaType }) => ({ data, mediaType }))) }
  catch { requireSource(false, 'unavailable-media') }
  ctx.signal?.throwIfAborted()
  requireSource(Array.isArray(refs) && refs.length === row.media.length && refs.every(r => r?.attachmentId), 'unavailable-media')
  // The 0.4 RC1 store normalizes PNG input to WebP. Preserve the native hash,
  // size and MIME separately from the host's normalized attachment identity.
  return [...content, ...refs.map((attachment, i) => {
    row.media[i].source.attachmentId = attachment.attachmentId
    return { type: 'image', attachment }
  })]
}

// A legacy historyIncomplete bit has no source location. Clear it only after
// a real repair and full, ordered correspondence with this single trajectory.
// Never use a guessed offset, or undo a checkpoint's selection.
function verifyMirror(rows, messages, ctx, references) {
  requireSource(!messages.some(m => m.source?.kind === 'compact-checkpoint'), 'unknown-history-range')
  const assistants = uniqueMap((ctx.events ?? []).filter(e => e.type === 'assistant/message'), e => e.data.message.id)
  let index = 0
  const match = (role, row) => {
    const current = messages[index]
    requireSource(current?.role === role, 'unmatched-history')
    const original = textOf(current)
    if (original !== row.text) {
      // DSH owns user text. An assistant prefix alone could be an intentional
      // edit. Only an original append carrying the exact native receipt may
      // establish that the mirror, rather than the branch, was truncated.
      const event = assistants.get(current.id)
      const proof = event?.data?.meta?.agy
      requireSource(role === 'assistant' && event?.surfaceOp === 'append' && !event.sourceEventSeqs?.length &&
        proof?.truncated === true && proof.nativeId === row.source.nativeId && proof.nativeStep === row.step &&
        proof.sha256 === sha(row.text) && original && row.text.startsWith(original) &&
        stableStringify(current) === stableStringify(event.data.message) &&
        parts(current).filter(p => p.type === 'text').length === 1, 'ambiguous-text')
      messages[index] = { ...current, content: parts(current).map(p => p.type === 'text' ? { ...p, text: row.text } : p) }
      references.push(row.source)
    }
  }
  for (const row of rows) {
    if (row.type === 14) {
      match('user', row)
      // Do not silently restore a user attachment they removed from a branch.
      requireSource(parts(messages[index]).filter(p => p.type === 'image').length === row.media.length, 'media-order')
      index++
    } else if (row.type === 15) {
      if (row.text) {
        match('assistant', row)
        if (!callsOf(messages[index]).length) index++
      }
      let n = 0
      while (n < row.calls.length) {
        const group = messages[index] && callsOf(messages[index++])
        requireSource(group?.length && group.every(c => c.id === row.calls[n++]?.id), 'unmatched-call')
      }
    } else if (row.type === 132) {
      const message = messages[index++]
      requireSource(message?.role === 'tool' && idOf(message) === row.call.id &&
        (textOf(message) === row.text || (!row.text && row.media.length)), 'unmatched-output')
    }
  }
  requireSource(index === messages.length, 'unmatched-history')
}

/** Return an immutable replacement candidate. The caller must recheck its
 * surface revision after awaited attachment I/O. Raw events can establish
 * call/turn identity; they never determine which messages are retained. */
export async function repairNativeHistory(ctx) {
  const { events = [], messages, selection, historyIncomplete } = ctx
  ctx.signal?.throwIfAborted()
  const calls = uniqueMap(messages.flatMap(callsOf), c => c.id)
  const results = uniqueMap(messages.filter(m => m.role === 'tool'), idOf)
  const selectedCalls = historyIncomplete ? undefined : new Set([...calls.keys(), ...results.keys()]
    .filter(id => !results.get(id) || !knownPreview(results.get(id), ctx.previousReferences)))
  const source = readNativeSources({ ...ctx, selectedCalls })
  const { references, warnings } = source
  const failed = issues => ({ messages, changed: false, complete: false, references, issues, warnings,
    annotatedMessages: annotateMissingMedia(messages) })
  if (!source.complete) return failed(source.issues)
  const resultRows = new Map(source.steps.filter(s => s.call).map(s => [s.call.id, s]))
  const rawCalls = uniqueMap(events.filter(e => e.type === 'tool/call').map(e => e.data), d => d.callId)
  const rawResults = uniqueMap(events.filter(e => e.type === 'tool/result'), e => idOf(e.data.message))
  const next = []
  const pending = new Set()
  let step
  try {
    const restore = async (id, message) => {
      const row = resultRows.get(id)
      step = row?.step
      requireSource(row && calls.get(id) !== null && results.get(id) !== null, 'missing-source')
      const rawResult = rawResults.get(id)
      requireSource(rawResult !== null && !rawResult?.sourceEventSeqs?.length &&
        (!rawResult?.surfaceOp || rawResult.surfaceOp === 'append'), 'edited-result')
      verifyCallPair(row, calls.get(id), message, rawCalls.get(id), rawResult?.data)
      const restored = result => {
        if (!references.includes(row.source)) references.push(row.source)
        for (const ref of [row.source, row.output, ...row.media.map(m => m.source)]) {
          if (ref) Object.assign(ref, { callId: id, ...(result.id ? { messageId: result.id } : {}) })
        }
        if (row.previewOnly) Object.assign(row.source, { previewOnly: true, previewSha256: sha(textOf(result)) })
        return result
      }
      if (!message) {
        // If the raw log contains a result and the surface no longer does,
        // its deliberate omission cannot be diagnosed as an ACP mirror gap.
        requireSource(!selection && calls.get(id) && rawCalls.get(id) && !rawResult, 'unmatched-call')
        const content = await attachMedia(row.text ? [{ type: 'text', text: row.text }] : [], row, ctx)
        requireSource(content.length, 'empty-result')
        return restored({ id: `msg_${randomUUID()}`, role: 'tool', source: { kind: 'tool', callId: id }, toolCallId: id,
          toolName: calls.get(id).name, content, isError: row.isError })
      }
      const initial = parts(message)
      let content = initial
      if (needsOutput(message)) {
        requireSource(row.preview && content.filter(p => p.type === 'text' && p.text === row.preview).length === 1,
          'preview-mismatch')
        if (row.previewOnly) return restored(message)
        requireSource(row.output, 'missing-output')
        content = content.map(p => p.type === 'text' && p.text === row.preview ? { ...p, text: row.text } : p)
      }
      if (needsMedia(message)) requireSource(row.media.length && textOf(message) === row.preview, 'unavailable-media')
      if (row.media.length) content = await attachMedia(content, row, ctx)
      return restored(content === initial ? message : { ...message, content })
    }
    const flush = async () => {
      for (const id of pending) {
        requireSource(!results.has(id), 'result-order')
        next.push(await restore(id))
      }
      pending.clear()
    }
    for (const message of messages) {
      const group = callsOf(message)
      if (message.role === 'tool') {
        const id = idOf(message)
        requireSource(selection || pending.delete(id), 'orphan-result')
        if (needsMedia(message) || (needsOutput(message) && !knownPreview(message, ctx.previousReferences)) || historyIncomplete) {
          next.push(await restore(id, message))
        } else next.push(message)
      } else {
        if (!group.length && !selection) await flush()
        for (const call of group) {
          requireSource(call.id && calls.get(call.id), 'ambiguous-call')
          pending.add(call.id)
        }
        next.push(message)
      }
    }
    if (!selection) await flush()
    if (historyIncomplete) {
      requireSource(!selection, 'unknown-history-range')
      verifyMirror(source.steps, next, ctx, references)
    }
    ctx.signal?.throwIfAborted()
    const changed = next.length !== messages.length || next.some((m, i) => m !== messages[i])
    if (historyIncomplete && (!changed || warnings.length)) return failed([{ code: 'unknown-history-gap' }])
    return { messages: changed ? next : messages, changed, complete: true, references, warnings, issues: [] }
  } catch (error) {
    ctx.signal?.throwIfAborted()
    return failed([{ code: error.sourceCode ?? 'unavailable-source', step }])
  }
}
