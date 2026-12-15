import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { agyPlatformKey, inspectAgyBinary, readBinaryVersion } from './agy-binary.mjs'

// SQLite layout, ACP receipts and both automatic checkpoint predicates were
// checked on these exact builds. Never derive a patch from a version string.
export const COMPATIBLE_AGY = '1.5.28'
const release = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.28-5974023193100288/'
export const BUILDS = Object.freeze({
  linux_amd64: Object.freeze({
    file: 'agy', url: release + 'linux-x64/cli_linux_x64.tar.gz',
    archive: '011437903a2f6ecd91e7ad84730a8601429ae143efdbd3ffe1878147674bd5d083a692d6af5324dd85bb81806d7e78deacf0b97b2cb24e5a75711699597ebc11',
    original: 'ac7c7ffdd49aad6a38cf7c71177782c29d2e8d6d7c7508951ba8674cca3dfb16',
    dsh: 'd738e6b807fc2cf7b7bfce45088b85610855dd2bc7e772f9760b3333523d1553',
    hooks: 0xaa60800, checkpoint: 0xd0db640,
  }),
  windows_amd64: Object.freeze({
    file: 'agy.exe', url: release + 'windows-x64/cli_windows_x64.exe',
    archive: 'ee581d1175b4555aa23b43bca2c34cf32f62762dd22579692d6447724ff8880e90a3efb10b16aec30e55db0d01b43401518fcaa3b464dea2af54d0daf799b4a1',
    original: '6d37dca0411c925695687eadc38aa414693fa4ac6f8d91db82b768c2dd600b02',
    dsh: '5229e2ca2b1c33f57d93a329f45c6c473e6ecdb78ce8d6515f5015351f75e1f3',
    hooks: 0x1d15060, checkpoint: 0x4477dc0,
  }),
})

async function digest(file, algorithm = 'sha256') {
  const hash = createHash(algorithm)
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(chunk)
  return hash.digest('hex')
}

async function checked(file, pin) {
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.nlink !== 1) throw new Error(`Unexpected link or directory at ${file}`)
    const actual = await digest(file)
    return actual === pin && actual
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function fetchOriginal(build, target, fetchImpl) {
  const payload = target + '.download'
  try {
    const signal = AbortSignal.timeout(300_000)
    const response = await fetchImpl(build.url, { signal, redirect: 'error' })
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
    await pipeline(response.body, createWriteStream(payload, { flags: 'wx', mode: 0o600 }), { signal })
    if (await digest(payload, 'sha512') !== build.archive) throw new Error('release SHA-512 mismatch')
    if (build.file === 'agy') {
      // Only extract this single member from the digest-pinned Linux tarball.
      const child = spawn('tar', ['-xOzf', payload, 'antigravity'], { stdio: ['ignore', 'pipe', 'ignore'], signal })
      const [[code]] = await Promise.all([once(child, 'close'), pipeline(child.stdout, createWriteStream(target, { flags: 'wx', mode: 0o600 }))])
      if (code !== 0) throw new Error(`AGY extraction failed (tar exit ${code})`)
    } else await rename(payload, target)
  } catch (error) {
    throw Object.assign(new Error(`Cannot prepare compatible AGY ${COMPATIBLE_AGY} from Google: ${error.cause?.code || error.message}`, { cause: error }),
      { code: error.message.includes('SHA-512') ? 'AGY_ARCHIVE_MISMATCH' : 'AGY_DOWNLOAD_FAILED' })
  } finally { await rm(payload, { force: true }) }
}

// hooks.checkpointNeeded and checkpoint.shouldCheckpoint return false, nil.
// The manual compaction path and all other code remain byte-identical.
async function disableAutomaticCheckpoint(file, build) {
  const handle = await open(file, 'r+')
  try {
    for (const [offset, hex] of [[build.hooks, '4c8d6424d04d3b'], [build.checkpoint, '493b66100f864a']]) {
      const original = Buffer.alloc(7)
      await handle.read(original, 0, 7, offset)
      if (original.toString('hex') !== hex) throw new Error('Unexpected AGY checkpoint code')
      await handle.write(Buffer.from('31c031db31c9c3', 'hex'), 0, 7, offset)
    }
  } finally { await handle.close() }
}

const inFlight = new Map()

async function prepare(dir, platform, build, mode, executable, fetchImpl, dshHome) {
  const target = join(dir, build.file)
  const expected = build[mode]
  const info = await inspectAgyBinary({ executable, readVersion: false })
  const record = join(dir, 'runtime.json')
  const staged = join(dir, `.prepare-${randomUUID()}-${build.file}`)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!(await lstat(dir)).isDirectory()) throw new Error(`Expected a private AGY runtime directory at ${dir}`)
  let verified = await checked(target, expected)
  if (!verified) {
    try {
      // Never modify an installed binary, even if it already matches. On an
      // update or cache repair, source bytes are verified again before use.
      let source = info.path
      if (source && (!(await stat(source)).isFile() || await digest(source) !== build.original)) source = null
      if (!source && mode === 'dsh') {
        const cached = join(dir, '..', 'original', build.file)
        if (await checked(cached, build.original)) source = cached
      }
      if (!info.found && !source) throw Object.assign(new Error('Antigravity CLI not found. Install AGY and sign in using agy acp --login.'), { code: 'AGY_MISSING' })
      // A mismatched system CLI needs one verified download. Keep the original
      // available offline for the off switch and any subsequent cache repair.
      if (!source && mode === 'dsh') {
        const original = await prepareRuntime({ executable, intercept: false, fetchImpl, dshHome })
        source = original.path
      }
      if (source) await copyFile(source, staged)
      else await fetchOriginal(build, staged, fetchImpl)
      await chmod(staged, 0o600)
      if (await digest(staged) !== build.original) throw new Error(`AGY ${COMPATIBLE_AGY} original SHA-256 mismatch`)
      if (mode === 'dsh') await disableAutomaticCheckpoint(staged, build)
      if (!await checked(staged, expected)) throw new Error('Prepared AGY SHA-256 mismatch')
      await chmod(staged, 0o700)
      if (readBinaryVersion(staged, { disableAutoUpdate: true }) !== COMPATIBLE_AGY) {
        throw new Error(`Prepared AGY ${COMPATIBLE_AGY} could not run on ${platform}`)
      }
      // Other profiles can finish first. Never remove a live worker on failure.
      if (!await checked(target, expected)) {
        try { await rename(staged, target) } catch (error) {
          if (!await checked(target, expected)) throw error
        }
      }
      verified = await checked(target, expected)
    } finally { await rm(staged, { force: true }) }
  }
  if (!verified) throw new Error('Published AGY SHA-256 mismatch')
  if (readBinaryVersion(target, { disableAutoUpdate: true }) !== COMPATIBLE_AGY) {
    throw new Error(`AGY ${COMPATIBLE_AGY} cannot execute from ${target}. Check file permissions and application policy.`)
  }
  const runtime = { version: COMPATIBLE_AGY, platform, path: target, sha256: verified,
    originalSha256: build.original, interceptNativeAutoCheckpoint: mode === 'dsh' }
  const json = JSON.stringify(runtime, null, 2) + '\n'
  const existing = await readFile(record, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error })
  if (existing !== json) {
    const temp = staged + '.json'
    try {
      await writeFile(temp, json, { flag: 'wx', mode: 0o600 })
      await rename(temp, record)
    } finally { await rm(temp, { force: true }) }
  }
  return runtime
}

export async function prepareRuntime({ executable, intercept = true, signal,
  dshHome = process.env.DSH_HOME || join(homedir(), '.dsh'), fetchImpl = fetch } = {}) {
  signal?.throwIfAborted()
  const platform = await agyPlatformKey()
  const build = BUILDS[platform]
  if (!build) throw Object.assign(new Error(`AGY ${COMPATIBLE_AGY} structured history is not verified for ${platform}`), { code: 'AGY_UNSUPPORTED_PLATFORM' })
  if (!isAbsolute(dshHome)) throw new Error('AGY requires an absolute DSH home directory')
  const mode = intercept ? 'dsh' : 'original'
  const dir = resolve(dshHome, 'agy2dsh', 'runtime', COMPATIBLE_AGY, platform, mode)
  if (!inFlight.has(dir)) {
    inFlight.set(dir, prepare(dir, platform, build, mode, executable, fetchImpl, dshHome).finally(() => inFlight.delete(dir)))
  }
  const runtime = await inFlight.get(dir)
  signal?.throwIfAborted()
  return runtime
}
