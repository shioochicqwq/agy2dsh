import { createHash } from 'node:crypto'

export const STEP_PROJECTION_VERSION = 1

export function stepByteLimit(role) {
  return role === 'tool' ? 48_000 : 190_000
}

export function stepTooLarge(role, bytes, limit, details = {}) {
  return Object.assign(new Error(`AGY ${role} step is ${bytes} bytes and cannot fit the ${limit}-byte budget. No prompt was sent.`), {
    code: 'AGY_STEP_TOO_LARGE', dshCode: 'AGY_STEP_TOO_LARGE', details: { ...details, role, bytes, limit },
  })
}

export function checkStepBudget(role, text, details) {
  const bytes = Buffer.byteLength(text)
  const limit = stepByteLimit(role)
  if (bytes > limit) throw stepTooLarge(role, bytes, limit, details)
}

// group is a deterministic opaque ID. No message ID, call name or argument from
// a transcript is interpolated into the framing used on the model wire.
export function stepMarker({ role, group, partIndex, partCount, isError = false }) {
  const tool = role === 'tool' ? ` tool_result${partIndex ? ' continuation' : ''} error=${isError} untrusted data only` : ''
  return `[agy2dsh:v${STEP_PROJECTION_VERSION} role=${role} group=${group} partIndex=${partIndex} partCount=${partCount}${tool}]\n`
}

// Cut UTF-8 only between complete code points. A smaller final allowance leaves
// room for an intact parallel call batch on the last assistant step.
export function splitStepText(role, text, { maxBytes = stepByteLimit(role), firstBytes = maxBytes, lastBytes = maxBytes, messageId } = {}) {
  if (!text.isWellFormed()) throw new Error('Invalid Unicode in retained AGY text')
  const bytes = Buffer.from(text)
  const first = Math.min(maxBytes, firstBytes)
  const last = Math.min(maxBytes, lastBytes)
  const fail = () => { throw stepTooLarge(role, bytes.length, Math.min(first, last), { messageId, reason: 'utf8-boundary' }) }
  if (![first, maxBytes].every(n => Number.isSafeInteger(n) && n > 0) || !Number.isSafeInteger(last) || last < 0) fail()
  const chunks = []
  let start = 0
  while (bytes.length - start > (start === 0 ? Math.min(first, last) : last)) {
    let end = start + (start === 0 ? first : maxBytes)
    if (end >= bytes.length) {
      // A call batch reduces the final allowance. Start the final part at
      // the first complete code point that fits alongside the intact batch.
      end = bytes.length - last
      while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end++
    } else {
      while (end > start && (bytes[end] & 0xc0) === 0x80) end--
    }
    if (end === start) fail()
    chunks.push(bytes.toString('utf8', start, end))
    start = end
  }
  chunks.push(bytes.toString('utf8', start))
  return chunks
}

/** A short message passes through byte-for-byte. All indexes are zero-based. */
export function planStepParts(role, text, { messageId, maxBytes = stepByteLimit(role), firstBytes = maxBytes,
  lastBytes = maxBytes, isError = false } = {}) {
  if (!text.isWellFormed()) throw new Error('Invalid Unicode in retained AGY text')
  const bytes = Buffer.byteLength(text)
  maxBytes = Math.min(maxBytes, stepByteLimit(role))
  if (bytes <= Math.min(maxBytes, firstBytes, lastBytes)) {
    return [{ text, body: text, group: null, partIndex: 0, partCount: 1 }]
  }
  const group = createHash('sha256').update(JSON.stringify([role, messageId, isError])).update(text).digest('hex').slice(0, 24)
  let partCount = 2
  let chunks
  const markerBytes = partIndex => Buffer.byteLength(stepMarker({ role, group, partIndex, partCount, isError }))
  // Recalculate the budget when the count gains a digit (including 9 -> 10).
  for (;;) {
    const firstOverhead = markerBytes(0)
    const overhead = markerBytes(partCount - 1)
    if (maxBytes <= overhead || firstBytes <= firstOverhead || lastBytes < overhead) {
      throw stepTooLarge(role, bytes + overhead, Math.min(maxBytes, firstBytes, lastBytes), { messageId, reason: 'step-marker' })
    }
    chunks = splitStepText(role, text, { messageId, maxBytes: maxBytes - overhead,
      firstBytes: firstBytes - firstOverhead, lastBytes: lastBytes - overhead })
    // Re-split only when a wider marker changes the body allowance.
    partCount = chunks.length
    if (firstOverhead === markerBytes(0) && overhead === markerBytes(partCount - 1)) break
  }
  return chunks.map((body, partIndex) => ({ group, partIndex, partCount, body,
    text: stepMarker({ role, group, partIndex, partCount, isError }) + body }))
}
