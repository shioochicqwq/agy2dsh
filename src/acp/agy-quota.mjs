import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { DEFAULT_APP_DATA_DIR } from '../config.mjs'
import { agyEnv } from './agy-acp.mjs'
import { isVersionAtLeast } from './agy-binary.mjs'

const run = promisify(execFile)
const cleanLabel = value => typeof value === 'string'
  ? value.trim().slice(0, 100).replace(/[\p{Cc}\p{Cf}]/gu, '').trim() : ''
const asRemaining = value => Number.isFinite(value) && value >= 0 && value <= 1 ? value : null
const asReset = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null
  const ms = Date.parse(value)
  // AGY can emit the Unix epoch for buckets whose rolling window has not started.
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null
}

/** Project only metered usage fields; never return the CLI envelope, stderr or descriptions. */
export function parseAgyQuota(stdout, { version } = {}) {
  const hasReliableZero = isVersionAtLeast(version, [1, 5, 28])
  const response = JSON.parse(stdout)
  const groups = response?.command?.data?.groups
  if (response?.status !== 'SUCCESS' || response.command?.name !== 'usage' || !Array.isArray(groups)) return []
  return groups.slice(0, 32).flatMap(group => {
    const name = cleanLabel(group?.name)
    if (!name || !Array.isArray(group.buckets)) return []
    const buckets = group.buckets.slice(0, 32).flatMap(bucket => {
      const window = cleanLabel(bucket?.window)
      const label = cleanLabel(bucket?.name) || window
      if (!label) return []
      const fraction = asRemaining(bucket.remaining_fraction)
      // Older AGY builds could synthesize amount=0 without any quota data.
      // Since AGY 1.5.28, a missing amount is omitted, so a zero is genuine.
      const amount = Number.isSafeInteger(bucket.remaining_amount) &&
        (bucket.remaining_amount > 0 || (bucket.remaining_amount === 0 && hasReliableZero)) ? bucket.remaining_amount : null
      return [{ label, window, fraction, amount, resetAt: asReset(bucket.reset_time) }]
    })
    return buckets.length ? [{ name, buckets }] : []
  })
}

/** Official CLI usage subcommand (AGY 1.5.22+); never sends a prompt or opens a session. */
export async function probeAgyQuota({ executable, geminiDir, appDataDir, signal, version, exec = run }) {
  const args = [
    ...(geminiDir ? ['--gemini-dir', geminiDir] : []),
    ...(appDataDir && appDataDir !== DEFAULT_APP_DATA_DIR ? ['--app-data-dir', appDataDir] : []),
    'usage', '--json',
  ]
  const { stdout } = await exec(executable, args, {
    shell: false, cwd: homedir(), windowsHide: true,
    timeout: 12_000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, signal,
    env: { ...agyEnv(), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
  })
  return parseAgyQuota(stdout, { version })
}
