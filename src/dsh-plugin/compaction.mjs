import { createRequire } from 'node:module'

export const name = 'agy2dsh-dsh-compaction'
export const inject = ['agy2dsh']

/**
 * Mount the untouched upstream engine; only settings translation lives here.
 * This is used in the isolated compaction scope of the two product presets
 * backed by an ACP agent loop. DSH's own presets retain their own engines.
 */
export async function apply(ctx) {
  // A user-supplied engine in this composition owns the public service.
  // The default is mounted only when the selected scope lacks one.
  if (ctx.get('compaction')) return
  let mod
  const spec = '@deepseek-ai/dsh-compaction-basic'
  try {
    mod = await import(spec)
  } catch {
    const requireHost = createRequire(process.argv[1] || import.meta.url)
    mod = await import(requireHost.resolve(spec))
  }
  const config = ctx.get('agy2dsh')?.config?.compactor
  const route = config?.summarizationProvider && config.summarizationModel ? {
    summarizationProvider: config.summarizationProvider,
    summarizationModel: config.summarizationModel,
  } : {}
  ctx.plugin(mod.BasicCompactionEngine, route)
}
