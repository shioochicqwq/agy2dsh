// Test-only preload. This module runs inside the pinned DSH Web process, never
// the installer or test parent. No credentials are written or returned over IO.
import { constants, existsSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { lookup } from 'node:dns/promises'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { nativeHandoffReason } from './web-startup-diagnostics.mjs'

const KEY_REF = 'DEEPSEEK_API_KEY'
const INPUT_ENV = 'AGY2DSH_STANDARD_PRIVATE_NATIVE_VAULT'
const ROUTE_ENV = 'AGY2DSH_STANDARD_PRIVATE_ACTIVE_WEB_PATCH'
const ROUTE_MODE_ENV = 'AGY2DSH_STANDARD_PRIVATE_ROUTE_MODE'
const LOADED_ROUTE_ENV = 'AGY2DSH_STANDARD_PRIVATE_ROUTE_KEY'
const VALIDATE_ONLY_ENV = 'AGY2DSH_STANDARD_PRIVATE_NATIVE_VALIDATE_ONLY'
const MAX_VAULT_BYTES = 1024 * 1024
const BASIS = '@deepseek-ai/dsh-credentials-local'
const ROUTE_PARSER = '@deepseek-ai/cordis-plugin-include'
const OFFICIAL_DEFAULT = 'https://api.deepseek.com/anthropic'

function gate(reason, message = 'native credential handoff unavailable') {
  return Object.assign(new Error(message), { reason: nativeHandoffReason(reason) })
}

function reclassify(error, message) {
  return gate(error?.reason, message)
}

async function loadPinnedParser(bin, routeMode) {
  if (!isAbsolute(bin ?? '')) throw gate('credential-parser-unavailable')
  const runtimeRequire = createRequire(bin)
  let credentialParser, routeParser
  try {
    const manifest = runtimeRequire(BASIS + '/package.json')
    if (manifest.version !== '0.2.3-alpha.3') throw gate('credential-parser-version')
    credentialParser = await import(pathToFileURL(runtimeRequire.resolve(BASIS)).href)
  } catch (error) {
    throw gate(error?.reason === 'credential-parser-version' ? error.reason : 'credential-parser-unavailable')
  }
  if (typeof credentialParser.renderFlatLayoutMigration !== 'function' ||
      typeof credentialParser.parseCredentialsDocument !== 'function') throw gate('credential-parser-unavailable')
  try {
    routeParser = await import(pathToFileURL(runtimeRequire.resolve(
      routeMode === 'official-default' ? '@deepseek-ai/dsh-app-boot' : ROUTE_PARSER)).href)
  } catch { throw gate('route-parser-unavailable') }
  return {
    renderFlatLayoutMigration: credentialParser.renderFlatLayoutMigration,
    parseCredentialsDocument: credentialParser.parseCredentialsDocument,
    parseEntryYaml: routeParser.parseEntryYaml,
    loadProfileDirectory: routeParser.loadProfileDirectory,
    loadOverlayPatches: routeParser.loadOverlayPatches,
    composeEntries: routeParser.composeEntries,
    installAnchor: join(dirname(bin), '..', 'package.json'),
  }
}

async function withReadOnlyText(path, prohibitedMode, prefix, inspect) {
  if (!isAbsolute(path ?? '')) throw gate(prefix + '-path')
  const buffer = Buffer.alloc(MAX_VAULT_BYTES + 1)
  let descriptor
  try {
    try { descriptor = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW) }
    catch { throw gate(prefix + '-open') }
    let metadata
    try { metadata = await descriptor.stat() } catch { throw gate(prefix + '-stat') }
    if (!metadata.isFile()) throw gate(prefix + '-type')
    if ((metadata.mode & prohibitedMode) !== 0) throw gate(prefix + '-mode')
    if (metadata.size > MAX_VAULT_BYTES) throw gate(prefix + '-size')
    let length = 0
    for (;;) {
      let bytesRead
      try { ({ bytesRead } = await descriptor.read(buffer, length, buffer.length - length, length)) }
      catch { throw gate(prefix + '-read') }
      length += bytesRead
      if (length > MAX_VAULT_BYTES) throw gate(prefix + '-size')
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
    return await withReadOnlyText(path, 0o077, 'credential-file', raw => {
      let refs
      try {
        const rendered = renderFlatLayoutMigration(raw) ?? raw
        refs = parseCredentialsDocument(rendered, '[native credential source]').refs
      } catch { throw gate('credential-vault-schema') }
      if (!(refs instanceof Map)) throw gate('credential-vault-schema')
      if (!refs.has(KEY_REF)) throw gate('credential-ref-missing')
      const key = refs.get(KEY_REF)
      if (typeof key !== 'string' || !key.trim() || /[\r\n\0]/.test(key)) throw gate('credential-ref-format')
      return key
    })
  } catch (error) {
    // Underlying YAML/FS exception details are not emitted or wrapped.
    throw reclassify(error, 'native DeepSeek reference unavailable')
  }
}

/** Cordis's own pure YAML parser handles patch syntax without executing
 * expressions. Admit only one explicit root-level configuration for the
 * built-in native DeepSeek API-key provider, not other accounts or proxies. */
export async function readExistingDeepSeekLoopback(path, { parseEntryYaml }) {
  try {
    const configured = await withReadOnlyText(path, 0o022, 'route-patch', raw => {
      let rows
      try { rows = parseEntryYaml(raw) } catch { throw gate('route-yaml-schema') }
      if (!Array.isArray(rows)) throw gate('route-root-not-list')
      const rootCandidates = rows.flatMap(row => [row, ...(Array.isArray(row?.insert) ? row.insert : [])])
        .filter(row => row?.id === 'llm-deepseek')
      if (rootCandidates.length === 0) throw gate('route-root-id-missing')
      if (rootCandidates.length > 1) throw gate('route-root-id-ambiguous')
      const row = rootCandidates[0]
      if (row.name !== undefined && row.name !== '@deepseek-ai/dsh-llm-deepseek-api-key') {
        throw gate('route-provider-name')
      }
      if ((row.disabled !== undefined && row.disabled !== false) || row.remove === true) {
        throw gate('route-provider-disabled')
      }
      if (!row.config || typeof row.config !== 'object' || Array.isArray(row.config)) throw gate('route-config-type')
      if (row.config.apiKeyEnv !== undefined && row.config.apiKeyEnv !== KEY_REF) throw gate('route-api-key-reference')
      const endpoint = row.config.baseURL
      if (endpoint === undefined) throw gate('route-base-url-missing')
      if (typeof endpoint !== 'string') throw gate('route-base-url-type')
      if (endpoint !== endpoint.trim() || /[?#\\\s]/.test(endpoint) ||
          !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[1-9]\d{0,4})?(?:\/|$)/.test(endpoint)) {
        throw gate('route-loopback-grammar')
      }
      let url
      try { url = new URL(endpoint) } catch { throw gate('route-loopback-url') }
      if (url.username || url.password || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
        throw gate('route-loopback-origin')
      }
      return endpoint
    })
    if (new URL(configured).hostname === 'localhost') {
      let addresses
      try { addresses = await lookup('localhost', { all: true }) } catch { throw gate('route-localhost-lookup') }
      if (addresses.length === 0 || addresses.some(x => !['127.0.0.1', '::1'].includes(x.address))) {
        throw gate('route-localhost-lookup')
      }
    }
    return configured
  } catch (error) {
    throw reclassify(error, 'existing DeepSeek loopback configuration unavailable')
  }
}

/** Explicit, separately attested mode for an existing native default route.
 * Compose only the saved layers using official boot-free helpers. The caller
 * must independently have verified the active invocation has no overrides. */
export function verifyExistingOfficialDeepSeekDefault(path, {
  loadProfileDirectory, loadOverlayPatches, composeEntries, installAnchor,
}) {
  if (!isAbsolute(path ?? '') || basename(path) !== 'cordis.patch.yml' || basename(dirname(path)) !== 'web' ||
      basename(dirname(dirname(path))) !== 'profiles') throw gate('route-native-profile-path')
  if ([loadProfileDirectory, loadOverlayPatches, composeEntries].some(fn => typeof fn !== 'function')) {
    throw gate('route-parser-unavailable')
  }
  let rows
  try {
    const profile = loadProfileDirectory('dsh', dirname(path), installAnchor)
    if (profile.patchPath !== path || profile.skippedBundles.length !== 0) throw gate('route-native-compose-unavailable')
    const homePatch = join(dirname(dirname(dirname(path))), 'cordis.patch.yml')
    const layers = [...profile.layers.map(layer => layer.patches), profile.patches,
      ...(existsSync(homePatch) ? [loadOverlayPatches('dsh', homePatch)] : [])]
    rows = composeEntries(layers)
  } catch { throw gate('route-native-compose-unavailable') }
  if (!Array.isArray(rows)) throw gate('route-root-not-list')
  const candidates = rows.filter(row => row?.id === 'llm-deepseek')
  if (candidates.length === 0) throw gate('route-root-id-missing')
  if (candidates.length > 1) throw gate('route-root-id-ambiguous')
  const row = candidates[0]
  if (row.name !== '@deepseek-ai/dsh-llm-deepseek-api-key') throw gate('route-provider-name')
  if (row.disabled !== undefined && row.disabled !== false) throw gate('route-provider-disabled')
  if (row.config !== undefined && (!row.config || typeof row.config !== 'object' || Array.isArray(row.config))) {
    throw gate('route-config-type')
  }
  if (row.config?.apiKeyEnv !== undefined && row.config.apiKeyEnv !== KEY_REF) throw gate('route-api-key-reference')
  if (row.config?.baseURL !== undefined) throw gate('route-native-default-not-effective')
  return OFFICIAL_DEFAULT
}

if (process.env[INPUT_ENV] !== undefined) {
  const path = process.env[INPUT_ENV]
  const routePath = process.env[ROUTE_ENV]
  const routeMode = process.env[ROUTE_MODE_ENV] ?? 'loopback'
  const validateOnly = process.env[VALIDATE_ONLY_ENV] === '1'
  delete process.env[INPUT_ENV]
  delete process.env[ROUTE_ENV]
  delete process.env[ROUTE_MODE_ENV]
  delete process.env[VALIDATE_ONLY_ENV]
  try {
    if (process.env[KEY_REF] !== undefined || process.env[LOADED_ROUTE_ENV] !== undefined) {
      throw gate('handoff-ambient-conflict')
    }
    if (routeMode !== 'loopback' && routeMode !== 'official-default') throw gate('route-mode-invalid')
    const parser = await loadPinnedParser(process.argv[1], routeMode)
    const endpoint = routeMode === 'official-default' ? verifyExistingOfficialDeepSeekDefault(routePath, parser) :
      await readExistingDeepSeekLoopback(routePath, parser)
    const key = await readNativeDeepSeekReference(path, parser)
    delete process.env.DEEPSEEK_BASE_URL
    if (!validateOnly) {
      process.env[LOADED_ROUTE_ENV] = endpoint
      process.env[KEY_REF] = key
    }
  } catch (error) {
    throw new Error(`STD_GATE=deepseek-native-in-memory-handoff-failed reason=${nativeHandoffReason(error?.reason)}`)
  }
}
