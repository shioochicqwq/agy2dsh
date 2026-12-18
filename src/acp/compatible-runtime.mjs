import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, copyFile, lstat, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { agyPlatformKey, inspectAgyBinary, readBinaryVersion } from './agy-binary.mjs'

// The two predicates and serializer call site are pinned to these binaries.
// Never derive a patch from a version string. Windows validation is static.
export const COMPATIBLE_AGY = '1.5.28'
const release = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.28-5974023193100288/'
export const BUILDS = Object.freeze({
  linux_amd64: Object.freeze({
    file: 'agy', url: release + 'linux-x64/cli_linux_x64.tar.gz',
    archive: '011437903a2f6ecd91e7ad84730a8601429ae143efdbd3ffe1878147674bd5d083a692d6af5324dd85bb81806d7e78deacf0b97b2cb24e5a75711699597ebc11',
    original: 'ac7c7ffdd49aad6a38cf7c71177782c29d2e8d6d7c7508951ba8674cca3dfb16',
    dsh: '692c05f6c6affff185b5f786b64a9d22111f67786a6f24523f35cd30f298c3d9',
    hooks: 0xaa60800, checkpoint: 0xd0db640, serialized: 0xaa4571b,
  }),
  windows_amd64: Object.freeze({
    file: 'agy.exe', url: release + 'windows-x64/cli_windows_x64.exe',
    archive: 'ee581d1175b4555aa23b43bca2c34cf32f62762dd22579692d6447724ff8880e90a3efb10b16aec30e55db0d01b43401518fcaa3b464dea2af54d0daf799b4a1',
    original: '6d37dca0411c925695687eadc38aa414693fa4ac6f8d91db82b768c2dd600b02',
    dsh: '3117a5cd3db97815b37bdb0f3dbc011bb974a0260937385c019421955e0c208d',
    hooks: 0x1d15060, checkpoint: 0x4477dc0, serialized: 0x1cf9f7b,
  }),
  // Android/Termux arm64 uses Google's official Android NDK build. The
  // structured-history bridge (SQLite/protobuf/session-load) is the same as
  // the verified 1.5.28 x64 releases, but the optional `dsh-guarded` binary
  // patch has no arm64 implementation, so `interceptNativeAutoCheckpoint`
  // remains unsupported here and original mode is the supported default.
  android_arm64: Object.freeze({
    file: 'agy', url: release + 'android-arm/cli_android_arm64.tar.gz',
    archive: 'e765b12a254d7e06c1d0c0329ede448347573e6e638cf4c300e60b5733f635537bed6b39e17595f8c9aca6f926e44b9bca8b93c68de2ce2d1e2ba8c329c63d1a',
    original: 'fb23678bd7e6f6e048cab455c46a6c169bac664cb5865f300819c5303b68d839',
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

// DefaultSerializer.Serialize, immediately after the call to serialize. No
// network proxy, usage rewrite, Go calls, new stack frames or extra safepoints.
// Both pinned x64 images have the same argument copy and return ABI. Preserve
// the exact slots and call PC, using short base-relative moves for nine copies
// to leave room for the check inside the original frame. The other arguments
// (AX/BX/CX/DI/SI) are reloaded by the unchanged instructions before CALL.
async function guardSerializedPrefix(handle, { serialized: pc }) {
  const start = pc - 0xbd
  const original = Buffer.alloc(0xc2)
  await handle.read(original, 0, original.length, start)
  const expected = Buffer.alloc(9 * 16)
  const code = Buffer.from(original)
  // lea dx,[sp+0x260]; lea bx,[sp+0x100]
  let pos = code.write('488d942460020000488d9c2400010000', 'hex')
  for (const [i, source] of [0x280, 0x278, 0x2a0, 0x238, 0x298, 0x248, 0x240, 0x290, 0x288].entries()) {
    const dest = 0xe0 + 8*i
    expected.write('488b8c24', 16*i, 'hex')
    expected.writeUInt32LE(source, 16*i + 4)
    expected.write('48898c24', 16*i + 8, 'hex')
    expected.writeUInt32LE(dest, 16*i + 12)
    code.set([0x48, 0x8b, 0x4a, source - 0x260, 0x48, 0x89, 0x4b, dest - 0x100], pos)
    pos += 8
  }
  const args = '488b842428040000488b9c2430040000488b8c2438040000488bbc2440040000488bb42460040000e8050700000f1f440000'
  if (!original.subarray(0, expected.length).equals(expected) || original.subarray(expected.length).toString('hex') !== args) {
    throw new Error('Unexpected AGY DefaultSerializer call site')
  }
  const next = code.length
  code.set([0xeb, expected.length - pos - 2], pos) // skip the guard on entry
  pos += 2
  code.set([0xeb, pos - (next-5) - 2, 0x90, 0x90, 0x90], next-5) // five-byte alignment NOP after CALL
  const emit = hex => { pos += code.write(hex, pos, 'hex') }
  const resume = condition => { code.set([condition, next - pos - 2], pos); pos += 2 }
  emit('4d85c0') // existing serialize error in R8/R9
  resume(0x75)
  emit('4885ff7411') // missing ChatStartMetadata: fail closed
  emit('4084f6750c') // serialize advanced beyond the resolved prefix this invocation
  emit('837f1000') // start_step_index == 0
  resume(0x74)
  emit('837f1400') // nonnegative checkpoint ordinal, set by the checkpoint path only
  resume(0x79)
  // Reuse serialize's own executor-budget error interface. The native error
  // exit returns nil AX/BX, error CX/DI. Respect PE section RVA differences.
  const sentinel = pc + 0x197a
  const loads = Buffer.alloc(14)
  await handle.read(loads, 0, loads.length, sentinel)
  if (loads.toString('hex', 0, 3) !== '4c8b05' || loads.toString('hex', 7, 10) !== '4c8b0d') throw new Error('Unexpected AGY budget error')
  emit('31c031db')
  for (const [offset, load] of [[0, '488b0d'], [7, '488b3d']]) {
    emit(load)
    code.writeInt32LE(loads.readInt32LE(offset + 3) + sentinel + offset + 7 - (start + pos + 4), pos)
    pos += 4
  }
  emit('c9c3') // leave; ret
  code.fill(0x90, pos, expected.length)
  await handle.write(code, 0, code.length, start)
}

// hooks.checkpointNeeded and checkpoint.shouldCheckpoint return false, nil.
async function prepareManagedCopy(file, build) {
  const handle = await open(file, 'r+')
  try {
    for (const [offset, hex] of [[build.hooks, '4c8d6424d04d3b'], [build.checkpoint, '493b66100f864a']]) {
      const original = Buffer.alloc(7)
      await handle.read(original, 0, 7, offset)
      if (original.toString('hex') !== hex) throw new Error('Unexpected AGY checkpoint code')
      await handle.write(Buffer.from('31c031db31c9c3', 'hex'), 0, 7, offset)
    }
    await guardSerializedPrefix(handle, build)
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
      // When an explicit executable path was configured but does not exist, fail closed.
      // When no executable was configured (bare machine without pre-installed `agy`),
      // proceed to download the digest-pinned 1.5.28 release from Google.
      const explicitExecutable = typeof executable === 'string' && executable.trim().length > 0
      if (explicitExecutable && info.source !== 'config') {
        throw Object.assign(new Error(`Antigravity CLI not found at "${executable}". Check executable path or clear it to download AGY ${COMPATIBLE_AGY}.`), { code: 'AGY_MISSING' })
      }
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
      if (mode === 'dsh') await prepareManagedCopy(staged, build)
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
  // Automatically retire the legacy `dsh` runtime directory once `dsh-guarded` is verified and published.
  // Never touch the sibling `original` directory.
  if (mode === 'dsh') {
    const legacyDir = resolve(dshHome, 'agy2dsh', 'runtime', COMPATIBLE_AGY, platform, 'dsh')
    try {
      const st = await lstat(legacyDir)
      if (st.isDirectory()) await rm(legacyDir, { recursive: true, force: true })
    } catch { /* ignore if absent or concurrently removed */ }
  }
  return runtime
}

export async function prepareRuntime({ executable, intercept = false, signal,
  dshHome = process.env.DSH_HOME || join(homedir(), '.dsh'), fetchImpl = fetch } = {}) {
  signal?.throwIfAborted()
  const platform = await agyPlatformKey()
  const build = BUILDS[platform]
  if (!build) throw Object.assign(new Error(`AGY ${COMPATIBLE_AGY} structured history is not verified for ${platform}`), { code: 'AGY_UNSUPPORTED_PLATFORM' })
  if (intercept && typeof build.dsh !== 'string') {
    throw Object.assign(
      new Error(`AGY ${COMPATIBLE_AGY} dsh-guarded runtime is not available for ${platform}; use compactor.interceptNativeAutoCheckpoint: false`),
      { code: 'AGY_GUARDED_UNSUPPORTED' },
    )
  }
  if (!isAbsolute(dshHome)) throw new Error('AGY requires an absolute DSH home directory')
  const mode = intercept ? 'dsh' : 'original'
  const dir = resolve(dshHome, 'agy2dsh', 'runtime', COMPATIBLE_AGY, platform, mode === 'dsh' ? 'dsh-guarded' : mode)
  if (!inFlight.has(dir)) {
    inFlight.set(dir, prepare(dir, platform, build, mode, executable, fetchImpl, dshHome).finally(() => inFlight.delete(dir)))
  }
  const runtime = await inFlight.get(dir)
  signal?.throwIfAborted()
  return runtime
}
