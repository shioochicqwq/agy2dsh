/**
 * Official Antigravity CLI (`agy`) binary detection, version inspection, and
 * integrity-verified managed installation.
 *
 * Adapted from Oh My Pi (`can1357/oh-my-pi` @ 0ccf0de6d7a5766a464e1987cb825b541eb26795,
 * `packages/ai/src/providers/antigravity-cli/binary.ts`, MIT) for Node 24 without
 * Bun dependencies and strictly respecting pre-installed user/system binaries:
 *
 * Resolution priority:
 *   1. Explicit configured executable (`executable`) or `AGY_BIN` / `PI_AGY_PATH`
 *   2. Already-installed `agy` on `PATH` or `~/.local/bin/agy` (never overwritten)
 *   3. Managed plugin-local install under `$DSH_HOME/agy2dsh/bin/<version>/agy`
 *      (downloaded from Google's official manifest with SHA-512 check ONLY when
 *      explicitly requested via `autoInstall: true` or `agy2dsh install-agy`).
 */
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants, createReadStream, existsSync, statSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { homedir } from 'node:os'
import * as path from 'node:path'
import { agyEnv } from './agy-acp.mjs'

export const AGY_MANIFEST_BASE_URL =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests'
export const AGY_RELEASE_HOST = 'storage.googleapis.com'
const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000
const DOWNLOAD_STALL_MS = 60_000

const inFlight = new Map()

export function defaultManagedBinDir(dshHome = process.env.DSH_HOME || path.join(homedir(), '.dsh')) {
  return path.join(dshHome, 'agy2dsh', 'bin')
}

export function defaultGeminiDir() {
  return path.join(homedir(), '.gemini')
}

function isExecutable(filePath) {
  if (!filePath || typeof filePath !== 'string') return false
  try {
    accessSync(filePath, constants.X_OK)
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

export function findOnPath(name, envPath = process.env.PATH || '') {
  if (!name) return undefined
  if (name.includes('/') || name.includes('\\')) {
    return isExecutable(name) ? name : undefined
  }
  const exts = process.platform !== 'win32' || path.extname(name) ? ['']
    : name.toLowerCase() === 'dsh' ? ['.exe', '.cmd'] : ['.exe']
  for (const dir of String(envPath).split(path.delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`)
      if (isExecutable(candidate)) return candidate
    }
  }
  return undefined
}

export function readBinaryVersion(executable, { disableAutoUpdate = false } = {}) {
  if (!executable || !isExecutable(executable)) return null
  try {
    return execFileSync(executable, ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
      // Never let a version probe inherit DSH/Git/API environment secrets.
      env: { ...agyEnv(), ...(disableAutoUpdate ? { AGY_CLI_DISABLE_AUTO_UPDATE: '1' } : {}) },
    }).trim()
  } catch {
    return null
  }
}

/** Parse the first `major.minor.patch` semver tuple from an `agy --version` string. */
export function parseSemver(raw) {
  if (typeof raw !== 'string') return null
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** Return true when `raw` parses as semver `>= [major, minor, patch]`. */
export function isVersionAtLeast(raw, [major, minor, patch]) {
  const parsed = parseSemver(raw)
  if (!parsed) return false
  if (parsed[0] !== major) return parsed[0] > major
  if (parsed[1] !== minor) return parsed[1] > minor
  return parsed[2] >= patch
}

/**
 * AGY 1.5.26+ loads ACP client-configured MCP servers lazily by default and
 * supports per-tool eager opt-in via `_meta["antigravity/alwaysLoad"]: true`,
 * eliminating the 1.5.25 `--ide-mcp-port` + `nc` dual-channel workaround.
 */
export function supportsNativePerToolMcpEagerness(raw) {
  return isVersionAtLeast(raw, [1, 5, 26])
}

/** Google's manifest platform key, including Linux musl detection. */
export async function agyPlatformKey(
  platform = process.platform,
  arch = process.arch,
  { fileExists = existsSync } = {},
) {
  const cpu = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : undefined
  if (!cpu) throw new Error(`Antigravity CLI has no official release for ${platform}/${arch}`)
  switch (platform) {
    case 'darwin':
      return `darwin_${cpu}`
    case 'win32':
      return `windows_${cpu}`
    case 'android':
      return `android_${cpu}`
    case 'linux': {
      const loader = `/lib/libc.musl-${cpu === 'amd64' ? 'x86_64' : 'aarch64'}.so.1`
      return `linux_${cpu}${fileExists(loader) ? '_musl' : ''}`
    }
    default:
      throw new Error(`Antigravity CLI has no official release for ${platform}/${arch}`)
  }
}

function releasePath(directory, version, platform = process.platform) {
  return path.join(directory, version, platform === 'win32' ? 'agy.exe' : 'agy')
}

function isValidManifest(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof value.version === 'string' &&
      /^[0-9][a-zA-Z0-9._-]*$/.test(value.version) &&
      typeof value.url === 'string' &&
      typeof value.sha512 === 'string' &&
      /^[a-fA-F0-9]{128}$/.test(value.sha512),
  )
}

async function readInstallRecord(directory) {
  try {
    const raw = await fs.readFile(path.join(directory, 'install.json'), 'utf8')
    const parsed = JSON.parse(raw)
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.version === 'string' &&
      /^[0-9][a-zA-Z0-9._-]*$/.test(parsed.version) &&
      typeof parsed.checkedAt === 'number' &&
      Number.isFinite(parsed.checkedAt)
    ) {
      return { version: parsed.version, checkedAt: parsed.checkedAt }
    }
    return undefined
  } catch (err) {
    if (err?.code === 'ENOENT') return undefined
    throw err
  }
}

async function withDirLock(lockPath, fn, { retries = 300, retryDelayMs = 100 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const handle = await fs.open(lockPath, 'wx', 0o600)
      try {
        return await fn()
      } finally {
        await handle.close().catch(() => {})
        await fs.rm(lockPath, { force: true }).catch(() => {})
      }
    } catch (err) {
      if (err?.code !== 'EEXIST' || attempt === retries) throw err
      await new Promise((r) => setTimeout(r, retryDelayMs))
    }
  }
}

async function downloadAndVerify(url, expectedSha512, fetchImpl, stallMs = DOWNLOAD_STALL_MS, signal) {
  const stall = new AbortController()
  let timer = setTimeout(() => stall.abort(), stallMs)
  let received = 0
  let total = 0
  try {
    const response = await fetchImpl(url.toString(), {
      signal: signal ? AbortSignal.any([signal, stall.signal]) : stall.signal, redirect: 'error',
    })
    if (!response.ok) throw new Error(`Antigravity CLI download failed: HTTP ${response.status}`)
    if (!response.body) throw new Error('Antigravity CLI download returned no body')
    total = Number(response.headers.get('content-length')) || 0
    const hasher = createHash('sha512')
    const chunks = []
    for await (const chunk of response.body) {
      clearTimeout(timer)
      timer = setTimeout(() => stall.abort(), stallMs)
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      hasher.update(buf)
      chunks.push(buf)
      received += buf.byteLength
    }
    const actual = hasher.digest('hex')
    if (actual !== expectedSha512.toLowerCase()) {
      throw new Error(
        `Antigravity CLI download failed SHA-512 verification (expected ${expectedSha512.slice(0, 16)}…, got ${actual.slice(0, 16)}…)`,
      )
    }
    return Buffer.concat(chunks)
  } catch (err) {
    if (stall.signal.aborted) {
      const progress = total ? `${received} of ${total} bytes` : `${received} bytes`
      throw new Error(`Antigravity CLI download stalled after ${progress} (${stallMs / 1000}s silence)`)
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

async function extractTarGzBinary(archiveBuf, destFile) {
  const tmpDir = await fs.mkdtemp(path.join(path.dirname(destFile), 'extract-'))
  const tarPath = path.join(tmpDir, 'release.tar.gz')
  try {
    await fs.writeFile(tarPath, archiveBuf)
    execFileSync('tar', ['-xzf', tarPath, '-C', tmpDir], { stdio: 'ignore', timeout: 60_000 })
    const candidates = ['antigravity', 'agy', 'antigravity.exe', 'agy.exe']
    let found
    for (const name of candidates) {
      const p = path.join(tmpDir, name)
      if (existsSync(p)) {
        found = p
        break
      }
    }
    if (!found) {
      throw new Error('Antigravity CLI archive did not contain an antigravity/agy executable')
    }
    await fs.copyFile(found, destFile)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Install or refresh a SHA-512-verified official AGY binary into an isolated
 * managed directory (NEVER modifies global PATH or shell profiles).
 */
export function updateAgyBinary(
  directory = defaultManagedBinDir(),
  { fetchImpl = fetch, force = false, platform = process.platform, arch = process.arch, stallMs = DOWNLOAD_STALL_MS, signal } = {},
) {
  const running = inFlight.get(directory)
  if (running) return running
  const op = (async () => {
    await fs.mkdir(directory, { recursive: true })
    return await withDirLock(path.join(directory, '.install.lock'), async () => {
      signal?.throwIfAborted()
      const previous = await readInstallRecord(directory)
      if (!force && previous && Date.now() - previous.checkedAt < UPDATE_INTERVAL_MS) {
        const existing = releasePath(directory, previous.version, platform)
        if (isExecutable(existing)) return { path: existing, version: previous.version, installed: false }
      }
      const platformKey = await agyPlatformKey(platform, arch)
      const manifestTimeout = AbortSignal.timeout(30_000)
      const manifestRes = await fetchImpl(`${AGY_MANIFEST_BASE_URL}/${platformKey}.json`, {
        signal: signal ? AbortSignal.any([signal, manifestTimeout]) : manifestTimeout,
        redirect: 'error',
      })
      if (!manifestRes.ok) {
        throw new Error(`Antigravity CLI manifest request failed: HTTP ${manifestRes.status}`)
      }
      const manifest = await manifestRes.json()
      if (!isValidManifest(manifest)) {
        throw new Error('Malformed Antigravity CLI release manifest')
      }
      const url = new URL(manifest.url)
      if (url.protocol !== 'https:' || url.hostname !== AGY_RELEASE_HOST) {
        throw new Error(`Refusing untrusted Antigravity CLI release URL: ${url.origin}`)
      }
      const binary = releasePath(directory, manifest.version, platform)
      let downloaded = false
      if (!isExecutable(binary)) {
        const payload = await downloadAndVerify(url, manifest.sha512, fetchImpl, stallMs, signal)
        signal?.throwIfAborted()
        await fs.mkdir(path.dirname(binary), { recursive: true })
        const staging = `${binary}.${randomUUID()}.tmp`
        try {
          if (url.pathname.endsWith('.tar.gz')) {
            await extractTarGzBinary(payload, staging)
          } else {
            await fs.writeFile(staging, payload)
          }
          await fs.chmod(staging, 0o755)
          await fs.rename(staging, binary)
          downloaded = true
        } finally {
          await fs.rm(staging, { force: true }).catch(() => {})
        }
      }
      signal?.throwIfAborted()
      const record = { version: manifest.version, checkedAt: Date.now() }
      const stagedRecord = path.join(directory, `install.${randomUUID()}.json`)
      try {
        await fs.writeFile(stagedRecord, JSON.stringify(record, null, 2) + '\n', { mode: 0o644 })
        await fs.rename(stagedRecord, path.join(directory, 'install.json'))
      } finally {
        await fs.rm(stagedRecord, { force: true }).catch(() => {})
      }
      return { path: binary, version: manifest.version, installed: downloaded }
    })
  })().finally(() => inFlight.delete(directory))
  inFlight.set(directory, op)
  return op
}

/**
 * Inspect AGY binary availability without downloading or mutating anything.
 */
export async function inspectAgyBinary({
  executable,
  managedDir = defaultManagedBinDir(),
  env = process.env,
  readVersion = true,
  homeDir = homedir(),
  platform = process.platform,
} = {}) {
  const envOverride = env?.AGY_BIN || env?.PI_AGY_PATH
  if (typeof executable === 'string' && executable.trim()) {
    const resolved = findOnPath(executable.trim(), env?.PATH)
    if (resolved) {
      return { found: true, source: 'config', path: resolved, version: readVersion ? readBinaryVersion(resolved) : null }
    }
  }
  if (typeof envOverride === 'string' && envOverride.trim()) {
    const resolved = findOnPath(envOverride.trim(), env?.PATH)
    if (resolved) {
      return { found: true, source: 'env', path: resolved, version: readVersion ? readBinaryVersion(resolved) : null }
    }
  }
  const onPath = findOnPath('agy', env?.PATH)
  if (onPath) {
    return { found: true, source: 'path', path: onPath, version: readVersion ? readBinaryVersion(onPath) : null }
  }
  const localBinaries = [path.join(homeDir, '.local', 'bin', platform === 'win32' ? 'agy.exe' : 'agy')]
  if (platform === 'win32') {
    // Official PowerShell/CMD installers default here. PATH remains first so a
    // host-managed installation is never shadowed by an old copy.
    localBinaries.push(path.join(env?.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe'))
  }
  for (const localBin of localBinaries) {
    if (isExecutable(localBin)) {
      return { found: true, source: 'user-local', path: localBin, version: readVersion ? readBinaryVersion(localBin) : null }
    }
  }
  const record = await readInstallRecord(managedDir).catch(() => undefined)
  if (record) {
    const managed = releasePath(managedDir, record.version, platform)
    if (isExecutable(managed)) {
      return { found: true, source: 'managed', path: managed, version: record.version, checkedAt: record.checkedAt }
    }
  }
  return { found: false, source: null, path: null, version: null, managedDir }
}

/** A custom path cannot bypass the final serializer check. */
export async function verifyNativeCheckpointBinary(copy, { executable, signal } = {}) {
  if (!path.isAbsolute(copy.path || '') || !/^[a-f0-9]{64}$/.test(copy.sha256 || '')) {
    throw new Error('Native auto-checkpoint interception requires an absolute patched executable path and a verified SHA-256 pin')
  }
  try {
    const resolved = await fs.realpath(copy.path)
    const selected = await fs.stat(resolved, { bigint: true })
    if (!selected.isFile()) throw new Error()
    await fs.access(resolved, constants.X_OK)
    const original = await inspectAgyBinary({ executable, readVersion: false })
    if (original.found) {
      const baseline = await fs.stat(original.path, { bigint: true })
      if (baseline.dev === selected.dev && baseline.ino === selected.ino) throw new Error()
    }
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(resolved, { signal })) hash.update(chunk)
    const { BUILDS } = await import('./compatible-runtime.mjs')
    if (hash.digest('hex') !== copy.sha256 || BUILDS[await agyPlatformKey()]?.dsh !== copy.sha256) throw new Error()
    return resolved
  } catch {
    signal?.throwIfAborted()
    throw new Error('Native auto-checkpoint interception requires a distinct executable copy matching the configured SHA-256 pin and the guarded runtime. Remove the custom path and pin to use automatic preparation.')
  }
}

/**
 * Resolve an executable AGY binary, respecting pre-installed versions.
 * Only downloads into `managedDir` when no local `agy` exists AND `autoInstall` is true.
 */
export async function resolveAgyBinary({
  executable,
  managedDir = defaultManagedBinDir(),
  autoInstall = false,
  fetchImpl = fetch,
  env = process.env,
  homeDir = homedir(),
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const inspected = await inspectAgyBinary({ executable, managedDir, env, homeDir, platform })
  if (inspected.found) {
    return inspected.path
  }
  if (autoInstall) {
    const result = await updateAgyBinary(managedDir, { fetchImpl, platform, arch })
    return result.path
  }
  throw new Error(
    `Antigravity CLI (agy) not found. Install the official CLI (or run \`agy2dsh install-agy\` / set \`acp.autoInstall: true\` or \`AGY_BIN=/path/to/agy\`).`,
  )
}
