import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

// npm may nest the DSH services under the host CLI, outside the bundle's
// module search path. Drive-letter paths must be converted before ESM import.
export async function importHostModule(specifier, entry = process.argv[1]) {
  try {
    return await import(specifier)
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !entry) throw error
    return import(pathToFileURL(createRequire(entry).resolve(specifier)).href)
  }
}

/**
 * MCP servers and agent helpers are Node scripts. In DSH Desktop the Host
 * executable is Electron, so a child launched with `process.execPath` needs
 * this flag to run as Node instead of opening another Desktop window.
 */
export function nodeRuntimeEnv(versions = process.versions) {
  return versions?.electron ? [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }] : []
}
