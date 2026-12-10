// Test-only preload. This module runs inside the pinned DSH Web process, never
// the installer or test parent. No credentials are written or returned over IO.
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { lookup } from 'node:dns/promises'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

const KEY_REF = 'DEEPSEEK_API_KEY'
const INPUT_ENV = 'AGY2DSH_STANDARD_PRIVATE_NATIVE_VAULT'
const ROUTE_ENV = 'AGY2DSH_STANDARD_PRIVATE_ACTIVE_WEB_PATCH'
const LOADED_ROUTE_ENV = 'AGY2DSH_STANDARD_PRIVATE_ROUTE_KEY'
const VALIDATE_ONLY_ENV = 'AGY2DSH_STANDARD_PRIVATE_NATIVE_VALIDATE_ONLY'
const MAX_VAULT_BYTES = 1024 * 1024
const BASIS = '@deepseek-ai/dsh-credentials-local'
const ROUTE_PARSER = '@deepseek-ai/cordis-plugin-include'

async function loadPinnedParser(bin) {
  if (!isAbsolute(bin ?? '')) throw new Error('native parser unavailable')
  const runtimeRequire = createRequire(bin)
  // Both pinned DSH and dsh-base declare this package as a host dependency.
  const manifest = runtimeRequire(BASIS + '/package.json')
  if (manifest.version !== '0.2.3-alpha.3') throw new Error('native parser version mismatch')
  return {
    ...await import(pathToFileURL(runtimeRequire.resolve(BASIS)).href),
    ...await import(pathToFileURL(runtimeRequire.resolve(ROUTE_PARSER)).href),
  }
}

async function withReadOnlyText(path, prohibitedMode, inspect) {
  if (!isAbsolute(path ?? '')) throw new Error('bounded file source unavailable')
  const buffer = Buffer.alloc(MAX_VAULT_BYTES + 1)
  let descriptor
  try {
    descriptor = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const metadata = await descriptor.stat()
    if (!metadata.isFile() || metadata.size > MAX_VAULT_BYTES || (metadata.mode & prohibitedMode) !== 0) {
      throw new Error('unexpected bounded file source')
    }
    let length = 0
    for (;;) {
      const { bytesRead } = await descriptor.read(buffer, length, buffer.length - length, length)
      length += bytesRead
      if (length > MAX_VAULT_BYTES) throw new Error('bounded file source too large')
      if (!bytesRead) break
    }
    return inspect(buffer.toString('utf8', 0, length))
  } finally {
    buffer.fill(0)
    await descriptor?.close().catch(() => {})
  }
}

/** Consume one exact ref; render the pinned format in RAM only. */
export async function readNativeDeepSeekReference(path, { renderFlatLayoutMigration, parseCredentialsDocument }) {
  try {
    return await withReadOnlyText(path, 0o077, raw => {
      const rendered = renderFlatLayoutMigration(raw) ?? raw
      const key = parseCredentialsDocument(rendered, '[native credential source]').refs.get(KEY_REF)
      if (typeof key !== 'string' || !key.trim() || /[\r\n\0]/.test(key)) throw new Error('missing strict reference')
      return key
    })
  } catch {
    // Underlying YAML/FS exception details are not emitted or wrapped.
    throw new Error('native DeepSeek reference unavailable')
  }
}

/** Cordis's own pure YAML parser handles patch syntax without executing
 * expressions. Admit only one explicit root-level configuration for the
 * built-in native DeepSeek API-key provider, not other accounts or proxies. */
export async function readExistingDeepSeekLoopback(path, { parseEntryYaml }) {
  try {
    const configured = await withReadOnlyText(path, 0o022, raw => {
      const rows = parseEntryYaml(raw)
      if (!Array.isArray(rows)) throw new Error('expected a Cordis patch sequence')
      const rootCandidates = rows.flatMap(row => [row, ...(Array.isArray(row?.insert) ? row.insert : [])])
        .filter(row => row?.id === 'llm-deepseek')
      if (rootCandidates.length !== 1) throw new Error('ambiguous native DeepSeek route')
      const row = rootCandidates[0]
      if ((row.name !== undefined && row.name !== '@deepseek-ai/dsh-llm-deepseek-api-key') ||
          (row.disabled !== undefined && row.disabled !== false) || row.remove === true ||
          (row.config?.apiKeyEnv !== undefined && row.config.apiKeyEnv !== KEY_REF)) {
        throw new Error('not the configured native API-key route')
      }
      const endpoint = row.config?.baseURL
      if (typeof endpoint !== 'string' || endpoint !== endpoint.trim() || /[?#\\\s]/.test(endpoint) ||
          !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[1-9]\d{0,4})?(?:\/|$)/.test(endpoint)) {
        throw new Error('not an explicit local endpoint')
      }
      const url = new URL(endpoint)
      if (url.username || url.password || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
        throw new Error('not an explicit local endpoint')
      }
      return endpoint
    })
    if (new URL(configured).hostname === 'localhost') {
      const addresses = await lookup('localhost', { all: true })
      if (addresses.length === 0 || addresses.some(x => !['127.0.0.1', '::1'].includes(x.address))) {
        throw new Error('localhost did not resolve exclusively to loopback')
      }
    }
    return configured
  } catch {
    throw new Error('existing DeepSeek loopback configuration unavailable')
  }
}

if (process.env[INPUT_ENV] !== undefined) {
  const path = process.env[INPUT_ENV]
  const routePath = process.env[ROUTE_ENV]
  const validateOnly = process.env[VALIDATE_ONLY_ENV] === '1'
  delete process.env[INPUT_ENV]
  delete process.env[ROUTE_ENV]
  delete process.env[VALIDATE_ONLY_ENV]
  try {
    if (process.env[KEY_REF] !== undefined || process.env[LOADED_ROUTE_ENV] !== undefined) {
      throw new Error('ambiguous native credential source')
    }
    const parser = await loadPinnedParser(process.argv[1])
    const endpoint = await readExistingDeepSeekLoopback(routePath, parser)
    const key = await readNativeDeepSeekReference(path, parser)
    delete process.env.DEEPSEEK_BASE_URL
    if (!validateOnly) {
      process.env[LOADED_ROUTE_ENV] = endpoint
      process.env[KEY_REF] = key
    }
  } catch {
    throw new Error('STD_GATE=deepseek-native-in-memory-handoff-failed')
  }
}
