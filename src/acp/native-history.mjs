import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { fields, one, proto, replace } from './protobuf.mjs'
import { stableStringify, toAcpContentBlocks, transcriptDigest } from './reconcile.mjs'
import { checkStepBudget, planStepParts, STEP_PROJECTION_VERSION, stepByteLimit, stepMarker, stepTooLarge } from './step-chunks.mjs'

export { checkStepBudget }

// Semantic SQLite history layout identifier, decoupled from any AGY version.
export const IMPORT_SCHEMA = 'agy-sqlite/steps-2'
export const LEGACY_IMPORT_SCHEMAS = Object.freeze(['agy-1.5.28/steps-2'])
export const AGY_SQLITE_PROTOBUF_INCOMPATIBLE = 'AGY_SQLITE_PROTOBUF_INCOMPATIBLE'
export function isImportSchema(schema) {
  return schema === IMPORT_SCHEMA || LEGACY_IMPORT_SCHEMAS.includes(schema)
}
export function normalizeImportSchema(schema) {
  return isImportSchema(schema) ? IMPORT_SCHEMA : schema
}
export function supportsImport(hello) {
  return hello?.protocolVersion === 1 && hello.agentInfo?.name === 'Antigravity ACP Server' &&
    hello.agentCapabilities?.loadSession === true
}

function check(condition, reason) {
  if (!condition) throw new Error(`AGY SQLite history: ${reason}`)
}

export function sqliteProtobufError(reason, { agyVersion = 'unknown', field = 'unknown', cause } = {}) {
  const detail = String(reason ?? cause?.message ?? 'Invalid AGY SQLite protobuf data')
  const error = new Error(
    `AGY SQLite protobuf incompatible (agy ${agyVersion}, field ${field}): ${detail}`,
    cause ? { cause } : undefined,
  )
  return Object.assign(error, {
    code: AGY_SQLITE_PROTOBUF_INCOMPATIBLE,
    stage: 'protobuf',
    agyVersion,
    field,
    details: { stage: 'protobuf', agyVersion, field, reason: detail },
  })
}

function protobufFailure(error, context) {
  if (error?.code === AGY_SQLITE_PROTOBUF_INCOMPATIBLE) return error
  const detail = error?.message ?? String(error)
  // Preserve the existing diagnostic phrases while attaching field/version.
  return sqliteProtobufError(
    detail.startsWith('AGY SQLite history: ') ? detail.slice('AGY SQLite history: '.length) : detail,
    { ...context, cause: error },
  )
}
export function checkImageBlock(image) {
  check(/^image\/(png|jpeg|webp|gif)$/.test(image.mimeType) && typeof image.data === 'string' && image.data &&
    Buffer.from(image.data, 'base64').toString('base64') === image.data, 'invalid retained image')
}

const sha256 = text => createHash('sha256').update(text).digest('hex')

// Keep the public transcript digest stable for DSH checkpoints. Bind the
// separately versioned physical layout (including an unsent tail) alongside it.
export function projectionDigest(digest, projection) {
  return sha256(stableStringify({ digest, projection }))
}

function mapToolName(name, prefix) {
  if (!prefix) return name
  return name.startsWith(prefix) ? name : `${prefix}${name}`
}

function callData(block, toolNamePrefix) {
  const { id, name, arguments: json } = block
  check(typeof id === 'string' && id.trim() && typeof name === 'string' && name.trim(), 'missing tool ID or name')
  let args
  try { args = JSON.parse(json) } catch { throw new Error('Invalid retained tool arguments') }
  check(typeof json === 'string' && args && typeof args === 'object' && !Array.isArray(args), 'tool arguments must be a JSON object')
  return { id, name: mapToolName(name, toolNamePrefix), rawName: name, json, args }
}

// Map one logical body to its physical rows. Retain hashes, never duplicate
// large text or argument values in the reusable import receipt.
function describeParts(parts, source, text) {
  const { role, messageIndex, call, error } = source
  const group = parts[0].group
  const partCount = parts.length
  check(partCount > 1 && /^[a-f0-9]{24}$/.test(group), 'invalid step group')
  const hash = createHash('sha256')
  const records = parts.map((part, partIndex) => {
    const marker = stepMarker({ role, group, partIndex, partCount, isError: error })
    check(part.group === group && part.partIndex === partIndex && part.partCount === partCount &&
      part.body.isWellFormed() && part.text === marker + part.body, 'step group order or marker mismatch')
    const wrapped = wrapInput(role, part.text)
    checkStepBudget(role, wrapped, { messageIndex, group, partIndex, partCount })
    hash.update(part.body)
    return { partIndex, bytes: Buffer.byteLength(part.body), sha256: sha256(part.body),
      stepSha256: sha256(wrapped) }
  })
  const digest = hash.digest('hex')
  check(digest === sha256(text), 'step group text mismatch')
  return { messageIndex, role, group, partCount, bytes: Buffer.byteLength(text), sha256: digest,
    ...(call ? { callId: call.id, isError: error } : {}), parts: records }
}

export function wrapInput(role, text) {
  return role === 'developer' || role === 'system' ? `<${role}-update>\n${text}\n</${role}-update>` : text
}

function physicalHistory(logical, messages, promptParts, promptMessage) {
  const steps = []
  const projection = { version: STEP_PROJECTION_VERSION, groups: [] }
  const continuations = []
  const append = (step, record) => {
    if (record) record.stepIndex = steps.length
    steps.push(step)
  }
  for (const source of logical) {
    const { role, messageIndex, text, calls, images, phase, execution, error } = source
    const maxBytes = stepByteLimit(role) - Buffer.byteLength(wrapInput(role, ''))
    // AGY matches the *last* contiguous set of calls to the following results.
    // Never divide parallel calls between rows or splice their JSON arguments.
    const callBytes = calls?.reduce((n, c) => n + Buffer.byteLength(c.id + c.name + c.json), 0) ?? 0
    if (callBytes > maxBytes) throw stepTooLarge(role, callBytes, maxBytes, {
      messageIndex, reason: 'tool-call-batch', callIds: calls.map(c => c.id),
    })
    const parts = source.promptParts ?? planStepParts(role, text, { messageId: `${messageIndex}:${messages[messageIndex]?.id ?? ''}`,
      maxBytes, lastBytes: maxBytes - callBytes, isError: error })
    const group = parts.length > 1 ? describeParts(parts, source, text) : undefined
    if (group) projection.groups.push(group)
    for (const part of parts) {
      const { partIndex, partCount } = part
      const record = group?.parts[partIndex]
      const last = partIndex === partCount - 1
      if (source.promptParts && last) {
        record.dispatch = true
        continue
      }
      const body = wrapInput(role, part.text)
      const base = { role, text: body, phase, execution, ...(group && { group: group.group, partIndex, partCount }) }
      if (source.type === 15) {
        append({ ...base, type: 15, calls: last ? calls : [] }, record)
      } else if (source.type === 14) {
        append({ ...base, type: 14, images: partIndex === 0 ? images : [] }, record)
      } else if (partIndex === 0) {
        append({ ...base, type: 132, call: source.call, images, error }, record)
      } else {
        // AGY ignores duplicate type 132 rows, and a type 15 between
        // parallel results drops every remaining pair. Send inert, explicitly
        // labelled tool_result data only after the complete batch of 132s.
        continuations.push([{ ...base, type: 15, calls: [], phase: phase + 1 }, record])
      }
    }
    if (source.closesBatch) {
      for (const [step, record] of continuations) append(step, record)
      continuations.length = 0
    }
  }
  check(!continuations.length && steps.length, 'unfinished or empty retained surface')
  const tail = logical.at(-1)
  // The pending dispatch can carry attachments and multiple text blocks. Bind
  // the receipt to the original DSH surface, including those block boundaries.
  const digest = transcriptDigest(promptParts ? [...messages, promptMessage ?? { role: tail.role, content: tail.text }] : messages)
  return { steps, digest, projection, projectionDigest: projectionDigest(digest, projection) }
}

/** Prepare and validate the whole retained surface before touching a worker. */
export async function prepareHistory(messages, resolveImage, { promptParts, promptMessage, promptRole = 'user', toolNamePrefix, filterText } = {}) {
  const logical = []
  const pending = new Map()
  const seen = new Set()
  let execution = randomUUID()
  // Observed generation ordinal. Parallel calls and all their results share
  // one ordinal. A follow-up model response advances it even in the same turn.
  let phase = 0
  for (const [messageIndex, message] of messages.entries()) {
    const { role, content } = message
    check(['user', 'developer', 'system', 'assistant', 'tool'].includes(role), 'unsupported role')
    const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content
    check(Array.isArray(parts), `invalid ${role} content`)
    const calls = []
    const data = []
    for (const part of parts) {
      // Provider-private thoughts and signatures don't belong on another route.
      if (role === 'assistant' && part?.type === 'reasoning') continue
      if (role === 'assistant' && part?.type === 'tool-call') calls.push(callData(part, toolNamePrefix))
      else {
        check((part?.type === 'text' && typeof part.text === 'string') ||
          (role !== 'assistant' && ['image', 'tool-addition', 'tool-removal'].includes(part?.type)),
          `unsupported retained ${role} block`)
        data.push(part)
      }
    }
    const blocks = await toAcpContentBlocks(data, resolveImage)
    const images = blocks.filter(p => p.type === 'image')
    for (const image of images) checkImageBlock(image)
    const rawText = blocks.filter(p => p.type === 'text').map(p => p.text).join('')
    const filteredText = typeof filterText === 'function' && ['user', 'developer', 'system'].includes(role)
      ? filterText(rawText, role)
      : rawText
    const text = filteredText || (rawText && !images.length && !calls.length && role !== 'tool' ? '[Context omitted]' : '')
    if (role === 'assistant' && !text && !calls.length && parts.some(p => p.type === 'reasoning')) continue
    check(text || calls.length || images.length || role === 'tool', `empty ${role} message`)
    if (role === 'tool') {
      const id = message.toolCallId ?? message.source?.callId
      const call = pending.get(id)
      check(call && (!message.toolName || message.toolName === call.rawName || message.toolName === call.name) &&
        (!message.source?.callId || message.source.callId === id), 'unmatched tool result')
      pending.delete(id)
      check(!message.isError || (text && !images.length), 'tool errors require a text result without images')
      logical.push({ role, messageIndex, type: 132, text, images, call, error: Boolean(message.isError), phase, execution,
        closesBatch: !pending.size })
      if (!pending.size) phase++
    } else if (role === 'assistant') {
      // ACP emits one DSH assistant/message per call in a parallel batch.
      // Recombine only adjacent, still-open calls before their first result.
      const batch = pending.size ? logical.at(-1) : undefined
      if (batch) check(batch.type === 15 && !text && calls.length, 'assistant response before tool completion')
      for (const call of calls) {
        check(!seen.has(call.id), 'duplicate tool ID')
        seen.add(call.id)
        pending.set(call.id, call)
      }
      if (batch) batch.calls.push(...calls)
      else logical.push({ role, messageIndex, type: 15, text, calls, phase, execution })
      if (!calls.length) phase++
    } else {
      check(!pending.size, 'input before tool completion')
      execution = randomUUID()
      logical.push({ role, messageIndex, type: 14, text, images, phase, execution })
    }
  }
  check(!pending.size, 'unfinished tool calls cannot be imported')
  if (promptParts) {
    check(['user', 'system', 'developer'].includes(promptRole), 'invalid live prompt role')
    check(Array.isArray(promptParts) && promptParts.length > 1, 'missing prompt prefix')
    logical.push({ role: promptRole, messageIndex: messages.length, type: 14, promptParts,
      text: promptParts.map(p => p.body).join(''), images: [], phase, execution: randomUUID() })
  }
  return physicalHistory(logical, messages, promptParts, promptMessage)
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
export function verifyStep(row, step, index, trajectory, id, uri, options = {}) {
  const agyVersion = options?.agyVersion ?? 'unknown'
  let field = 'steps'
  try {
    const { metadata, step_payload: payload } = row
    field = 'steps.metadata'
    const ref = one(metadata, 20)
    field = 'steps.identity'
    check(row.idx === index && row.step_type === step.type && one(payload, 1, 0) === step.type &&
      row.status === (step.error ? 7 : 3) && row.status === one(payload, 4, 0) && one(payload, 5).equals(metadata) &&
      one(metadata, 12).toString() === step.execution && one(ref, 1).toString() === trajectory &&
      one(ref, 2, 0, 0) === index && one(ref, 3, 0, 0) === step.phase && one(ref, 4).toString() === id, 'step identity mismatch')
    if (step.type === 14) {
      field = 'steps.step_payload.19'
      const user = one(payload, 19)
      field = 'steps.step_payload.19.9'
      verifyImages(user, 9, step.images)
      field = 'steps.step_payload.19.2/3/12'
      check(one(user, 2).toString() === step.text && one(one(user, 3), 1).toString() === step.text &&
        one(one(user, 12), 12).toString() === uri, 'user text or workspace mismatch')
    } else if (step.type === 15) {
      field = 'steps.step_payload.20'
      const assistant = one(payload, 20)
      field = 'steps.step_payload.20.1/8'
      for (const n of [1, 8]) check(one(assistant, n, 2, step.text ? undefined : '').toString() === step.text, 'assistant text mismatch')
      field = 'steps.step_payload.20.7'
      const calls = fields(assistant).filter(f => f.number === 7)
      check(calls.length === step.calls.length, 'tool count mismatch')
      calls.forEach((c, i) => verifyCall(c.value, step.calls[i]))
    } else {
      field = 'steps.metadata.4'
      verifyCall(one(metadata, 4), step.call)
      field = 'steps.step_payload.140'
      const output = one(payload, 140)
      const args = fields(output).filter(f => f.number === 1)
      const entries = Object.entries(step.call.args)
      field = 'steps.step_payload.140.1'
      check(args.length === entries.length && entries.every(([key, value], i) =>
        one(args[i].value, 1).toString() === key && one(args[i].value, 2).toString() ===
          (typeof value === 'string' ? value : JSON.stringify(value))), 'tool result parameters mismatch')
      if (step.error) {
        field = 'steps.step_payload.31'
        const error = one(payload, 31)
        check(error.equals(row.error_details) && [2, 3].every(n => one(error, n).toString() === step.text), 'tool error mismatch')
      } else {
        field = 'steps.step_payload.140.2'
        const result = one(output, 2)
        field = 'steps.step_payload.140.2.4'
        verifyImages(result, 4, step.images)
        field = 'steps.step_payload.140.2.1'
        check(one(result, 1).toString() === step.text, 'tool result mismatch')
      }
    }
  } catch (error) {
    throw protobufFailure(error, { agyVersion, field })
  }
}

export function verifyWorkspace(db, { cwd, agent, agyVersion = 'unknown' } = {}) {
  let field = 'trajectory_meta'
  try {
    const seed = db.prepare('SELECT * FROM trajectory_meta').get()
    field = 'trajectory_metadata_blob'
    const blobs = db.prepare('SELECT id, data FROM trajectory_metadata_blob').all()
    field = 'trajectory_meta/trajectory_metadata_blob'
    check(seed.trajectory_type === 4 && seed.source === 17 && blobs.length === 1 && blobs[0].id === 'main', 'incompatible ACP session')
    field = 'trajectory_metadata_blob.data'
    const blob = blobs[0].data
    field = 'trajectory_metadata_blob.data.7'
    const uri = one(blob, 7).toString()
    field = 'trajectory_metadata_blob.data.6/1/7'
    check(one(blob, 6).toString() === seed.cascade_id && resolve(fileURLToPath(uri)) === resolve(cwd) &&
      one(one(blob, 1), 1).toString() === uri, 'ACP workspace mismatch')
    field = 'trajectory_metadata_blob.data.4'
    const definition = one(blob, 4, 2, Buffer.alloc(0))
    field = 'trajectory_metadata_blob.data.4.1'
    check(one(definition, 1, 2, '').toString() === (agent ?? ''), 'ACP agent mismatch')
    return uri
  } catch (error) {
    throw protobufFailure(error, { agyVersion, field })
  }
}

function verifyProjection({ steps, digest, projection, projectionDigest: expected }) {
  check(projection?.version === STEP_PROJECTION_VERSION && projectionDigest(digest, projection) === expected,
    'projection digest mismatch')
  const mapped = new Set()
  for (const group of projection.groups) {
    const { role, partCount, parts } = group
    let previous = -1
    check(parts.length === partCount, 'missing step part')
    for (const [partIndex, part] of parts.entries()) {
      check(partIndex === part.partIndex, 'step group order mismatch')
      if (part.dispatch) {
        check(['user', 'system', 'developer'].includes(role) && partIndex === partCount - 1 && previous === steps.length - 1 &&
          group === projection.groups.at(-1) && part.stepIndex === undefined, 'invalid live prompt tail')
        continue
      }
      const step = steps[part.stepIndex]
      check(step && !mapped.has(part.stepIndex) && part.stepIndex > previous && step.role === role &&
        step.group === group.group && step.partIndex === partIndex && step.partCount === partCount, 'step mapping mismatch')
      if (role === 'tool') {
        check(partIndex === 0 ? step.type === 132 && step.call.id === group.callId && step.error === group.isError
          : step.type === 15 && !step.calls.length, 'tool continuation mismatch')
      } else if (role === 'assistant') {
        check(step.type === 15 && (!step.calls.length || partIndex === partCount - 1), 'assistant continuation mismatch')
      } else check(step.type === 14, 'input continuation mismatch')
      check(sha256(step.text) === part.stepSha256, 'step body mismatch')
      mapped.add(part.stepIndex)
      previous = part.stepIndex
    }
  }
  check(steps.every((step, i) => !step.group || mapped.has(i)), 'unmapped step part')
}

export function writeHistory(db, history, context, id, trajectory) {
  verifyProjection(history)
  const { steps } = history
  const start = Date.now() - steps.length
  for (const table of ['steps', 'gen_metadata', 'executor_metadata', 'parent_references', 'battle_mode_infos']) {
    check(!db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get(), 'expected a pristine ACP session')
  }
  const agyVersion = context?.agyVersion ?? 'unknown'
  const uri = verifyWorkspace(db, context)
  db.prepare('UPDATE trajectory_meta SET trajectory_id=?, cascade_id=?').run(trajectory, id)
  rebindHistory(db, trajectory, id, { agyVersion })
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
    verifyStep(row, steps[i], i, trajectory, id, uri, { agyVersion })
    i++
  }
  if (i !== steps.length) throw sqliteProtobufError('missing steps', { agyVersion, field: 'steps' })
}

/** Only used on a verified copy. Do not scan text, arguments or tool output. */
export function rebindHistory(db, trajectory, id, options = {}) {
  const agyVersion = options?.agyVersion ?? 'unknown'
  let field = 'trajectory_metadata_blob.data.6'
  try {
    const blob = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get()
    const rebound = replace(blob.data, [6], id)
    db.prepare("UPDATE trajectory_metadata_blob SET data=? WHERE id='main'").run(rebound)
    check(one(db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get().data, 6).toString() === id,
      'rebound session identity mismatch')
    const update = db.prepare('UPDATE steps SET metadata=?, step_payload=? WHERE idx=?')
    field = 'steps.metadata.20'
    for (const row of db.prepare('SELECT idx,metadata,step_payload FROM steps ORDER BY idx').all()) {
      check(one(row.step_payload, 5).equals(row.metadata), 'fork metadata mismatch')
      const meta = replace(replace(row.metadata, [20, 1], trajectory), [20, 4], id)
      update.run(meta, replace(row.step_payload, [5], meta), row.idx)
    }
  } catch (error) {
    throw protobufFailure(error, { agyVersion, field })
  }
}
