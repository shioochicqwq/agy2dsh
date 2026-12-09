import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

/**
 * Deterministic deep-key-sorted serialization for tool call deduplication.
 */
export function canonicalize(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalize).join(',') + ']'
  }
  const keys = Object.keys(value).sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}'
}

/**
 * Strip UTF-8 BOM if present and return both BOM prefix and body text.
 */
export function splitBom(text) {
  if (text.startsWith('\uFEFF')) {
    return { bom: '\uFEFF', body: text.slice(1) }
  }
  return { bom: '', body: text }
}

/**
 * Count non-overlapping literal occurrences of `needle` in `haystack`.
 */
export function countLiteralOccurrences(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let pos = 0
  while (true) {
    const idx = haystack.indexOf(needle, pos)
    if (idx === -1) break
    count += 1
    pos = idx + needle.length
  }
  return count
}

/**
 * Per-file async mutex queue (inspired by Pi's `withFileMutationQueue`)
 * serializing concurrent mutations to the same path while allowing different
 * files to execute in parallel.
 */
const fileQueues = new Map()

export function withFileMutationQueue(filePath, fn) {
  const key = path.resolve(filePath)
  const prev = fileQueues.get(key) ?? Promise.resolve()
  const next = prev.then(
    () => fn(),
    () => fn(),
  )
  // Swallow rejection on the internal queue tail so callers handle `next` without unhandledRejection.
  const tail = next.then(
    () => {},
    () => {},
  )
  const cleanup = tail.finally(() => {
    if (fileQueues.get(key) === cleanup) {
      fileQueues.delete(key)
    }
  })
  fileQueues.set(key, cleanup)
  return next
}

/**
 * Atomic file write via sibling temp file + rename.
 */
export async function atomicWriteText(filePath, content) {
  const dir = path.dirname(filePath)
  const tmpName = `.${path.basename(filePath)}.pareto-${crypto.randomBytes(6).toString('hex')}.tmp`
  const tmpPath = path.join(dir, tmpName)
  await fs.writeFile(tmpPath, content, 'utf8')
  try {
    await fs.rename(tmpPath, filePath)
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {})
    throw err
  }
}

/**
 * Minimal schemastery-compatible Config wrapper: if Cordis passes a plain config
 * object or calls Config.validate(raw), both work cleanly without requiring a
 * hard runtime dependency on schemastery.
 */
export function createSafeConfigValidator(defaults) {
  const validator = (raw = {}) => ({ ...defaults, ...(raw ?? {}) })
  validator.validate = (raw = {}) => ({ ...defaults, ...(raw ?? {}) })
  return validator
}
