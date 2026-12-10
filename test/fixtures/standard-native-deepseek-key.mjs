// Test-only preload. This module runs inside the pinned DSH Web process, never
// the installer or test parent. No credentials are written or returned over IO.
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

const KEY_REF = 'DEEPSEEK_API_KEY'
const INPUT_ENV = 'AGY2DSH_STANDARD_PRIVATE_NATIVE_VAULT'
const VALIDATE_ONLY_ENV = 'AGY2DSH_STANDARD_PRIVATE_NATIVE_VALIDATE_ONLY'
const MAX_VAULT_BYTES = 1024 * 1024
const BASIS = '@deepseek-ai/dsh-credentials-local'

async function loadPinnedParser(bin) {
  if (!isAbsolute(bin ?? '')) throw new Error('native parser unavailable')
  const runtimeRequire = createRequire(bin)
  // Both pinned DSH and dsh-base declare this package as a host dependency.
  const manifest = runtimeRequire(BASIS + '/package.json')
  if (manifest.version !== '0.2.3-alpha.3') throw new Error('native parser version mismatch')
  return import(pathToFileURL(runtimeRequire.resolve(BASIS)).href)
}

/** Consume a single native API key reference; use the official pure
 * migration renderer without committing a migration or touching sibling paths. */
export async function readNativeDeepSeekReference(path, { renderFlatLayoutMigration, parseCredentialsDocument }) {
  if (!isAbsolute(path ?? '')) throw new Error('native DeepSeek reference unavailable')
  const buffer = Buffer.alloc(MAX_VAULT_BYTES + 1)
  let descriptor
  try {
    descriptor = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const metadata = await descriptor.stat()
    if (!metadata.isFile() || metadata.size > MAX_VAULT_BYTES || (metadata.mode & 0o077) !== 0) {
      throw new Error('not an owner-only bounded credential file')
    }
    let length = 0
    for (;;) {
      const { bytesRead } = await descriptor.read(buffer, length, buffer.length - length, length)
      length += bytesRead
      if (length > MAX_VAULT_BYTES) throw new Error('native credential file too large')
      if (!bytesRead) break
    }
    const raw = buffer.toString('utf8', 0, length)
    const rendered = renderFlatLayoutMigration(raw) ?? raw
    const key = parseCredentialsDocument(rendered, '[native credential source]').refs.get(KEY_REF)
    // Reject unsuitable values before handing them into Node's process env.
    if (typeof key !== 'string' || !key.trim() || /[\r\n\0]/.test(key)) throw new Error('missing strict reference')
    return key
  } catch {
    // Underlying YAML/FS exception details are not emitted or wrapped.
    throw new Error('native DeepSeek reference unavailable')
  } finally {
    buffer.fill(0)
    await descriptor?.close().catch(() => {})
  }
}

if (process.env[INPUT_ENV] !== undefined) {
  const path = process.env[INPUT_ENV]
  const validateOnly = process.env[VALIDATE_ONLY_ENV] === '1'
  delete process.env[INPUT_ENV]
  delete process.env[VALIDATE_ONLY_ENV]
  try {
    if (process.env[KEY_REF] !== undefined) throw new Error('ambiguous native credential source')
    const parser = await loadPinnedParser(process.argv[1])
    const key = await readNativeDeepSeekReference(path, parser)
    if (!validateOnly) process.env[KEY_REF] = key
    // Test config uses the public, official deployment only.
    delete process.env.DEEPSEEK_BASE_URL
  } catch {
    throw new Error('STD_GATE=deepseek-native-in-memory-handoff-failed')
  }
}
