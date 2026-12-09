import { createRequire } from 'node:module'
import * as piEdit from './pi-edit-tool.mjs'
import { pathToFileURL } from 'node:url'

export const name = 'agy2dsh-profile-fs'
export const inject = ['agy2dsh']

/** Change only the stock edit registration. Stock applyPatch defaults to the
 * edit flag when absent, so pin the upstream enabled default explicitly. */
export function profiledFsOptions(backend) {
  return { edit: backend === 'stock', applyPatch: true }
}

export async function apply(ctx) {
  const backend = ctx.get('agy2dsh')?.config?.enhancements?.fileEditBackend ?? 'pi'
  const spec = '@deepseek-ai/dsh-tool-fs'
  const candidates = [process.argv[1], import.meta.url].filter(Boolean)
  let resolved
  for (const anchor of candidates) {
    try { resolved = createRequire(anchor).resolve(spec); break } catch (error) {
      if (error?.code !== 'MODULE_NOT_FOUND') throw error
    }
  }
  if (!resolved) throw new Error('agy2dsh requires the pinned host filesystem plugin')
  const upstream = await import(pathToFileURL(resolved).href)
  // Let the actual loader apply stock Config defaults and all stock hooks.
  mountProfileFilesystem(ctx, upstream, backend)
}

export function mountProfileFilesystem(ctx, upstream, backend) {
  ctx.plugin(upstream, profiledFsOptions(backend))
  if (backend === 'pi') ctx.plugin(piEdit, { maxBatchSize: 32 })
}
