import manifest from '../package.json' with { type: 'json' }

// Keep host status, CLI output and the ACP/MCP handshakes on the shipped version.
export const AGY2DSH_VERSION = manifest.version

// The CLI and host loader must agree on the exact supported prerelease.
export const DSH_SUPPORTED_RANGE = manifest.engines.dsh
export const DSH_PINNED_VERSION = DSH_SUPPORTED_RANGE

export function isSupportedDshVersion(raw) {
  return typeof raw === 'string' && raw.trim().replace(/^v/, '') === DSH_PINNED_VERSION
}
