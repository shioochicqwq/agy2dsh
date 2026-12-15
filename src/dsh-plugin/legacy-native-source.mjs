import { promisify } from 'node:util'
import { zstdCompress, zstdDecompress } from 'node:zlib'

const compress = promisify(zstdCompress)
const decompress = promisify(zstdDecompress)
const refusal = 'format v4 message requires a producer-owned source kind'

// 0.3.0 wrote Native assistant messages with the selected route but omitted
// kind. rc.2 rejects them before agent construction, even if a checkpoint
// shadows the event. Never edit the journal, resurrect a node or infer a route.
export async function legacyNativeView(bytes, id, compression) {
  const plain = compression === 'zstd' ? await decompress(bytes) : bytes
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plain)
  if (!text.endsWith('\n')) return
  const lines = text.split('\n')
  const meta = JSON.parse(lines[0])
  if (meta.type !== 'session' || meta.version !== 4 || meta.id !== id || meta.agentPreset !== 'agy-native') return
  let changed = false, route
  for (let i = 1; i < lines.length - 1; i++) {
    const event = JSON.parse(lines[i])
    if (event.type === 'request/header') route = event.data.header?.config
    if (event.type !== 'assistant/message') continue
    const { message, stream } = event.data
    const source = message?.source
    if (source && Object.hasOwn(source, 'kind')) continue
    if (event.surfaceOp !== 'append' || message?.role !== 'assistant' || !Array.isArray(stream) ||
        !source || Object.keys(source).length !== 2 || typeof source.provider !== 'string' || !source.provider ||
        typeof source.model !== 'string' || !source.model ||
        source.provider !== route?.provider || source.model !== route.model ||
        JSON.stringify(event) !== lines[i]) return
    source.kind = 'model'
    lines[i] = JSON.stringify(event)
    changed = true
  }
  if (!changed) return
  if (compression === 'none') return Buffer.from(lines.join('\n'))
  // rc.2 uses a dedicated header frame followed by event batches.
  const header = await compress(lines.shift() + '\n')
  return Buffer.concat([header, await compress(lines.join('\n'))])
}

// Pinned rc.2 JSONL seam. Preserve the host's original stable byte snapshot,
// revision, writer lease, cache and all event validation. Only retry the exact
// source refusal. A torn tail must never acquire offsets in a re-encoded file.
export function installLegacyNativeSource(ctx, store) {
  ctx.accessor('sessionPersistence.decodeStoredLog', {
    get(storage) {
      const decode = Reflect.get(Object.getPrototypeOf(storage), 'decodeStoredLog', storage)
      if (typeof decode !== 'function' || typeof storage.hasStoredJsonl !== 'function' ||
          !['none', 'zstd'].includes(storage.compression)) return decode
      return async (path, id, bytes, revision, signal) => {
        try { return await decode.call(storage, path, id, bytes, revision, signal) }
        catch (error) {
          signal?.throwIfAborted()
          if (error.cause?.message !== refusal || !store.get(id)?.nativeId) throw error
          const view = await legacyNativeView(bytes, id, storage.compression).catch(() => undefined)
          signal?.throwIfAborted()
          if (!view) throw error
          const result = await decode.call(storage, path, id, view, revision, signal)
          if (result.tornTruncateTo !== undefined || result.recoveredTail.length) throw error
          return result
        }
      }
    },
  })
}
