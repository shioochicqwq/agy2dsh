import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

export const name = 'agy2dsh-profile-fs'
export const inject = ['agy2dsh']

/** Change only the stock edit registration. Stock applyPatch defaults to the
 * edit flag when absent, so pin the upstream enabled default explicitly.
 *
 * In stock DSH mode (default) or when `pi` is selected (which overlays per-agent
 * strictly on AGY sessions), stock `@deepseek-ai/dsh-tool-fs` keeps `edit: true`
 * so non-AGY sessions always receive untouched stock DSH `edit`.
 */
export function profiledFsOptions(backend, { useStockDshMode = true } = {}) {
  const externalOnly = useStockDshMode === false && backend === 'external'
  return { edit: !externalOnly, applyPatch: true }
}

export async function apply(ctx) {
  const enhancements = ctx.get('agy2dsh')?.config?.enhancements
  const useStockDshMode = enhancements?.useStockDshMode !== false
  const backend = enhancements?.fileEditBackend ?? 'pi'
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
  mountProfileFilesystem(ctx, upstream, backend, { useStockDshMode })
}

export function mountProfileFilesystem(ctx, upstream, backend, options = {}) {
  ctx.plugin(upstream, profiledFsOptions(backend, options))
}
