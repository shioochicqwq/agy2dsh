import manifest from '../package.json' with { type: 'json' }

// Keep host status, CLI output and the ACP/MCP handshakes on the shipped version.
export const AGY2DSH_VERSION = manifest.version

// `engines.dsh` is the compatibility range enforced by DSH. Keep the lower
// tested baseline separately for exact-version diagnostics and older runtime
// path conventions used by tests.
export const DSH_SUPPORTED_RANGE = manifest.engines.dsh
export const DSH_PINNED_VERSION = '0.3.0-rc.2'

function parseVersion(raw) {
  if (typeof raw !== 'string') return null
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(raw)
  if (!match) return null
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : []
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease }
}

function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0
  if (left.length === 0) return 1
  if (right.length === 0) return -1
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    if (a === b) continue
    const aNumber = typeof a === 'number'
    const bNumber = typeof b === 'number'
    if (aNumber && bNumber) return a < b ? -1 : 1
    if (aNumber !== bNumber) return aNumber ? -1 : 1
    return String(a) < String(b) ? -1 : 1
  }
  return 0
}

/** Match the release set declared by `engines.dsh`; unvalidated 0.4 releases are not admitted. */
export function isSupportedDshVersion(raw) {
  const version = parseVersion(raw)
  const minimum = parseVersion(DSH_PINNED_VERSION)
  if (!version || !minimum) return false
  if (version.major === 0 && version.minor === 4 && version.patch === 0) {
    return comparePrerelease(version.prerelease, ['alpha', 1]) === 0
  }
  if (version.major !== 0 || version.minor !== 3) return false
  if (version.patch !== 0) return version.patch > 0
  return comparePrerelease(version.prerelease, minimum.prerelease) >= 0
}
