import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { fields, one, proto, replace } from './protobuf.mjs'
import { toAcpContentBlocks, transcriptDigest } from './reconcile.mjs'

// Import only into a copy of a pristine session from the current worker.
export const IMPORT_SCHEMA = 'agy-1.5.28/steps-1'
export function supportsImport(hello) {
  return hello?.protocolVersion === 1 && hello.agentInfo?.name === 'Antigravity ACP Server' &&
    hello.agentInfo.version === '1.5.28' && hello.agentCapabilities?.loadSession === true
}

function check(condition, reason) {
  if (!condition) throw new Error(`AGY SQLite history: ${reason}`)
}

// Leave space for AGY's own wrappers. Never split a result into unrelated
// calls, change the role of a long message or let the serializer clip it.
export function checkStepBudget(role, text) {
  const limit = role === 'tool' ? 48_000 : 190_000
  const size = Buffer.byteLength(text)
  if (size > limit) throw Object.assign(new Error(`AGY ${role} step is ${size} bytes, above the safe ${limit}-byte limit. Compact the retained history. No prompt was sent.`),
    { code: 'CONTEXT_LENGTH_EXCEEDED', dshCode: 'CONTEXT_WINDOW_EXCEEDED' })
}

function callData(block) {
  const { id, name, arguments: json } = block
  check(typeof id === 'string' && id.trim() && typeof name === 'string' && name.trim(), 'missing tool ID or name')
  let args
  try { args = JSON.parse(json) } catch { throw new Error('Invalid retained tool arguments') }
  check(typeof json === 'string' && args && typeof args === 'object' && !Array.isArray(args), 'tool arguments must be a JSON object')
  return { id, name, json, args }
}

/** Prepare and validate the whole retained surface before touching a worker. */
export async function prepareHistory(messages, resolveImage) {
  const steps = []
  const pending = new Map()
  const seen = new Set()
  let execution = randomUUID()
  // Observed generation ordinal. Parallel calls and all their results share
  // one ordinal. A follow-up model response advances it even in the same turn.
  let phase = 0
  for (const message of messages) {
    const { role, content } = message
    check(['user', 'developer', 'system', 'assistant', 'tool'].includes(role), 'unsupported role')
    const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content
    check(Array.isArray(parts), `invalid ${role} content`)
    const calls = []
    const data = []
    for (const part of parts) {
      // Provider-private thoughts and signatures don't belong on another route.
      if (role === 'assistant' && part?.type === 'reasoning') continue
      if (role === 'assistant' && part?.type === 'tool-call') calls.push(callData(part))
      else {
        check((part?.type === 'text' && typeof part.text === 'string') ||
          (role !== 'assistant' && ['image', 'tool-addition', 'tool-removal'].includes(part?.type)),
          `unsupported retained ${role} block`)
        data.push(part)
      }
    }
    const blocks = await toAcpContentBlocks(data, resolveImage)
    const images = blocks.filter(p => p.type === 'image')
    for (const image of images) check(/^image\/(png|jpeg|webp|gif)$/.test(image.mimeType) && image.data &&
      Buffer.from(image.data, 'base64').toString('base64') === image.data, 'invalid retained image')
    let text = blocks.filter(p => p.type === 'text').map(p => p.text).join('')
    if (role === 'assistant' && !text && !calls.length && parts.some(p => p.type === 'reasoning')) continue
    check(text || calls.length || images.length || role === 'tool', `empty ${role} message`)
    if (role === 'tool') {
      const id = message.toolCallId ?? message.source?.callId
      const call = pending.get(id)
      check(call && (!message.toolName || message.toolName === call.name) &&
        (!message.source?.callId || message.source.callId === id), 'unmatched tool result')
      pending.delete(id)
      check(!message.isError || (text && !images.length), 'tool errors require a text result without images')
      checkStepBudget(role, text)
      steps.push({ type: 132, text, images, call, error: Boolean(message.isError), phase, execution })
      if (!pending.size) phase++
    } else if (role === 'assistant') {
      // ACP emits one DSH assistant/message per call in a parallel batch.
      // Recombine only adjacent, still-open calls before their first result.
      const batch = pending.size ? steps.at(-1) : undefined
      if (batch) check(batch.type === 15 && !text && calls.length, 'assistant response before tool completion')
      for (const call of calls) {
        check(!seen.has(call.id), 'duplicate tool ID')
        seen.add(call.id)
        pending.set(call.id, call)
      }
      if (batch) batch.calls.push(...calls)
      else steps.push({ type: 15, text, calls, phase, execution })
      if (!calls.length) phase++
    } else {
      check(!pending.size, 'input before tool completion')
      if (role !== 'user') text = `<${role}-update>\n${text}\n</${role}-update>`
      checkStepBudget(role, text)
      execution = randomUUID()
      steps.push({ type: 14, text, images, phase, execution })
    }
  }
  check(!pending.size, 'unfinished tool calls cannot be imported')
  check(steps.length, 'empty retained surface')
  for (const step of steps) if (step.type === 15) {
    checkStepBudget('assistant', step.text + step.calls.map(c => c.id + c.name + c.json).join(''))
  }
  return { steps, digest: transcriptDigest(messages) }
}

const callBytes = call => proto([1, call.id], [2, call.name], [3, call.json])
const timestamp = ms => proto([1, Math.floor(ms / 1000)], [2, ms % 1000 * 1_000_000])
const media = (images, field) => images.map(image => [field, proto([1, image.mimeType], [2, Buffer.from(image.data, 'base64')])])

function body(step, uri) {
  const { type, text } = step
  if (type === 14) return [19, proto([2, text], [3, proto([1, text])], [4, ''], ...media(step.images, 9), [12, proto([12, uri])])]
  if (type === 15) return [20, proto([1, text || undefined], ...step.calls.map(c => [7, callBytes(c)]),
    [8, text || undefined], [12, 2])]
  const entries = Object.entries(step.call.args).map(([k, v]) =>
    [1, proto([1, k], [2, typeof v === 'string' ? v : JSON.stringify(v)])])
  return [140, proto(...entries, [2, step.error ? undefined : proto([1, text], ...media(step.images, 4))])]
}

function verifyImages(bytes, number, images) {
  const encoded = fields(bytes).filter(f => f.number === number)
  check(encoded.length === images.length && encoded.every(({ value }, i) => one(value, 1).toString() === images[i].mimeType &&
    one(value, 2).toString('base64') === images[i].data), 'image mismatch')
}

function verifyCall(bytes, call) {
  check(one(bytes, 1).toString() === call.id && one(bytes, 2).toString() === call.name &&
    one(bytes, 3).toString() === call.json, 'tool call mismatch')
}

// Decode the rows read back from SQLite, including both independent text copies.
export function verifyStep(row, step, index, trajectory, id, uri) {
  const { metadata, step_payload: payload } = row
  const ref = one(metadata, 20)
  check(row.idx === index && row.step_type === step.type && one(payload, 1, 0) === step.type &&
    row.status === (step.error ? 7 : 3) && row.status === one(payload, 4, 0) && one(payload, 5).equals(metadata) &&
    one(metadata, 12).toString() === step.execution && one(ref, 1).toString() === trajectory &&
    one(ref, 2, 0, 0) === index && one(ref, 3, 0, 0) === step.phase && one(ref, 4).toString() === id, 'step identity mismatch')
  if (step.type === 14) {
    const user = one(payload, 19)
    verifyImages(user, 9, step.images)
    check(one(user, 2).toString() === step.text && one(one(user, 3), 1).toString() === step.text &&
      one(one(user, 12), 12).toString() === uri, 'user text or workspace mismatch')
  } else if (step.type === 15) {
    const assistant = one(payload, 20)
    for (const n of [1, 8]) check(one(assistant, n, 2, step.text ? undefined : '').toString() === step.text, 'assistant text mismatch')
    const calls = fields(assistant).filter(f => f.number === 7)
    check(calls.length === step.calls.length, 'tool count mismatch')
    calls.forEach((c, i) => verifyCall(c.value, step.calls[i]))
  } else {
    verifyCall(one(metadata, 4), step.call)
    const output = one(payload, 140)
    const args = fields(output).filter(f => f.number === 1)
    const entries = Object.entries(step.call.args)
    check(args.length === entries.length && entries.every(([key, value], i) =>
      one(args[i].value, 1).toString() === key && one(args[i].value, 2).toString() ===
        (typeof value === 'string' ? value : JSON.stringify(value))), 'tool result parameters mismatch')
    if (step.error) {
      const error = one(payload, 31)
      check(error.equals(row.error_details) && [2, 3].every(n => one(error, n).toString() === step.text), 'tool error mismatch')
    } else {
      const result = one(output, 2)
      verifyImages(result, 4, step.images)
      check(one(result, 1).toString() === step.text, 'tool result mismatch')
    }
  }
}

export function verifyWorkspace(db, { cwd, agent }) {
  const seed = db.prepare('SELECT * FROM trajectory_meta').get()
  const blobs = db.prepare('SELECT id, data FROM trajectory_metadata_blob').all()
  check(seed.trajectory_type === 4 && seed.source === 17 && blobs.length === 1 && blobs[0].id === 'main', 'incompatible ACP session')
  const blob = blobs[0].data
  const uri = one(blob, 7).toString()
  check(one(blob, 6).toString() === seed.cascade_id && resolve(fileURLToPath(uri)) === resolve(cwd) &&
    one(one(blob, 1), 1).toString() === uri, 'ACP workspace mismatch')
  const definition = one(blob, 4, 2, Buffer.alloc(0))
  check(one(definition, 1, 2, '').toString() === (agent ?? ''), 'ACP agent mismatch')
  return uri
}

export function writeHistory(db, { steps }, context, id, trajectory) {
  const start = Date.now() - steps.length
  for (const table of ['steps', 'gen_metadata', 'executor_metadata', 'parent_references', 'battle_mode_infos']) {
    check(!db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get(), 'expected a pristine ACP session')
  }
  const uri = verifyWorkspace(db, context)
  db.prepare('UPDATE trajectory_meta SET trajectory_id=?, cascade_id=?').run(trajectory, id)
  rebindHistory(db, trajectory, id)
  const insert = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, error_details, step_payload) VALUES (?, ?, ?, ?, ?, ?)')
  for (const [index, step] of steps.entries()) {
    const time = timestamp(start + index)
    const ref = proto([1, trajectory], [2, index || undefined], [3, step.phase || undefined], [4, id])
    const part = body(step, uri)
    const hash = createHash('sha256').update(ref).update(part[1]).digest('hex').slice(0, 32)
    const meta = proto([1, time], [3, step.type === 14 ? 4 : 2], [4, step.call && callBytes(step.call)],
      [12, step.execution], [20, ref], [26, proto([1, proto([1, 3], [2, time])])], [35, hash], [38, step.call && 1])
    const status = step.error ? 7 : 3
    const error = step.error ? proto([2, step.text], [3, step.text]) : undefined
    insert.run(index, step.type, status, meta, error ?? null, proto([1, step.type], [4, status], [5, meta], [31, error], part))
  }
  let i = 0
  for (const row of db.prepare('SELECT * FROM steps ORDER BY idx').iterate()) {
    verifyStep(row, steps[i], i, trajectory, id, uri)
    i++
  }
  check(i === steps.length, 'missing steps')
}

/** Only used on a verified copy. Do not scan text, arguments or tool output. */
export function rebindHistory(db, trajectory, id) {
  const blob = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get()
  const rebound = replace(blob.data, [6], id)
  db.prepare("UPDATE trajectory_metadata_blob SET data=? WHERE id='main'").run(rebound)
  check(one(db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get().data, 6).toString() === id,
    'rebound session identity mismatch')
  const update = db.prepare('UPDATE steps SET metadata=?, step_payload=? WHERE idx=?')
  for (const row of db.prepare('SELECT idx,metadata,step_payload FROM steps ORDER BY idx').all()) {
    check(one(row.step_payload, 5).equals(row.metadata), 'fork metadata mismatch')
    const meta = replace(replace(row.metadata, [20, 1], trajectory), [20, 4], id)
    update.run(meta, replace(row.step_payload, [5], meta), row.idx)
  }
}
