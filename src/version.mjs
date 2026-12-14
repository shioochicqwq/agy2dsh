import manifest from '../package.json' with { type: 'json' }

// Keep host status, CLI output and the ACP/MCP handshakes on the shipped version.
export const AGY2DSH_VERSION = manifest.version
export const DSH_PINNED_VERSION = manifest.engines.dsh
