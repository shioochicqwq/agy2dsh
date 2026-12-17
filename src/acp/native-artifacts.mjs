import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'

const ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const FILE = /^[\p{L}\p{N}_ -][\p{L}\p{N}._ -]{0,123}\.md$/u
const MAX_MARKDOWN_BYTES = 256 * 1024
const MAX_METADATA_BYTES = 16 * 1024

async function boundedRead(path, max) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) return
    const buffer = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    const after = await file.stat()
    if (offset !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) return
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, offset))
  } finally {
    await file.close()
  }
}

/** Only the current authenticated native ACP session's top-level user-facing Markdown. */
export async function readNativeArtifacts({ geminiDir, appDataDir, nativeId }) {
  if (typeof nativeId !== 'string' || !ID.test(nativeId)) return []
  const app = resolve(geminiDir, appDataDir)
  let directory
  let entries
  try {
    const canonicalApp = await realpath(app)
    directory = join(canonicalApp, 'brain', nativeId)
    // Parent symlinks are not accepted. The host account and configured AGY
    // data root itself are trusted; model file inputs never choose a root.
    if ((await realpath(directory)) !== directory || !(await lstat(directory)).isDirectory()) return []
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return []
  }

  const files = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name))
  const results = []
  for (const name of [...files].sort()) {
    if (!FILE.test(name) || basename(name) !== name || !files.has(`${name}.metadata.json`)) continue
    if (results.length >= 32) break
    const path = join(directory, name)
    try {
      const metaText = await boundedRead(`${path}.metadata.json`, MAX_METADATA_BYTES)
      const meta = JSON.parse(metaText ?? '')
      if (meta?.userFacing !== true) continue
      const markdown = await boundedRead(path, MAX_MARKDOWN_BYTES)
      if (!markdown?.trim()) continue
      // Avoid publishing a stale review bit if AGY replaced the metadata while reading.
      if (await boundedRead(`${path}.metadata.json`, MAX_METADATA_BYTES) !== metaText) continue
      if (await realpath(dirname(path)) !== directory || await realpath(path) !== path) continue
      results.push({
        name, markdown,
        modifiedAt: Math.max((await lstat(path)).mtimeMs, (await lstat(`${path}.metadata.json`)).mtimeMs),
        summary: typeof meta.summary === 'string' ? meta.summary.slice(0, 240) : '',
        requestFeedback: meta.requestFeedback === true,
        revision: createHash('sha256').update(markdown).update('\0').update(metaText).digest('hex'),
      })
    } catch { /* missing/incomplete, oversized, or non-regular file; retry when the pair stabilizes */ }
  }
  return results
}
