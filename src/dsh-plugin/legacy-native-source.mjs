import { promisify } from 'node:util'
import { zstdCompress, zstdDecompress } from 'node:zlib'

const compress = promisify(zstdCompress)
const decompress = promisify(zstdDecompress)
const refusal = 'format v4 message requires a producer-owned source kind'

function flatUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return usage
  if (typeof usage.inputTokens === 'number' && typeof usage.outputTokens === 'number') return usage
  const message = usage.messageUsage
  if (!message || typeof message !== 'object' || typeof message.inputTokens !== 'number' ||
      typeof message.outputTokens !== 'number' || !Number.isFinite(message.inputTokens) ||
      !Number.isFinite(message.outputTokens)) return usage
  const flat = { inputTokens: message.inputTokens, outputTokens: message.outputTokens }
  for (const key of ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    if (typeof message[key] === 'number' && Number.isFinite(message[key])) flat[key] = message[key]
  }
  const total = usage.turnUsage?.totalTokens
  if (typeof total === 'number' && Number.isFinite(total)) flat.totalTokens = total
  return flat
}

function flatStream(stream) {
  if (!Array.isArray(stream)) return stream
  let changed = false
  const records = stream.map(record => {
    if (record?.type === 'chunk' && record.chunk?.type === 'usage') {
      const usage = flatUsage(record.chunk.usage)
      if (usage !== record.chunk.usage) {
        changed = true
        return { ...record, chunk: { ...record.chunk, usage } }
      }
    } else if (record?.type === 'usage') {
      const usage = flatUsage(record.usage)
      if (usage !== record.usage) {
        changed = true
        return { ...record, usage }
      }
    }
    return record
  })
  return changed ? records : stream
}

// 0.3.1 and earlier wrote ACP usage in a nested display shape. DSH token-meter
// reads flat TokenUsage; normalize only in memory so existing sessions project.
export function normalizeLegacyUsageEvents(events) {
  if (!Array.isArray(events)) return events
  let changed = false
  const normalized = events.map(event => {
    if ((event?.type !== 'assistant/message' && event?.type !== 'assistant/attempt') ||
        !event.data || typeof event.data !== 'object') return event
    const usage = flatUsage(event.data.usage)
    const stream = flatStream(event.data.stream)
    if (usage === event.data.usage && stream === event.data.stream) return event
    changed = true
    return { ...event, data: {
      ...event.data,
      ...(usage !== event.data.usage ? { usage } : {}),
      ...(stream !== event.data.stream ? { stream } : {}),
    } }
  })
  return changed ? normalized : events
}

// 0.3.0 wrote Native assistant messages with the selected route but omitted
// kind. 0.4 RC1 rejects them before agent construction, even if a checkpoint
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
  // 0.4 RC1 uses a dedicated header frame followed by event batches.
  const header = await compress(lines.shift() + '\n')
  return Buffer.concat([header, await compress(lines.join('\n'))])
}

// Pinned 0.4 RC1 JSONL seam. Preserve the host's original stable byte snapshot,
// revision, writer lease, cache and all event validation. Only retry the exact
// source refusal. A torn tail must never acquire offsets in a re-encoded file.
export function installLegacyNativeSource(ctx, store) {
  const withUsage = result => {
    const events = normalizeLegacyUsageEvents(result.events)
    return events === result.events ? result : Object.freeze({ ...result, events: Object.freeze(events) })
  }
  ctx.accessor('sessionPersistence.readStoredLog', {
    get(storage) {
      const read = Reflect.get(Object.getPrototypeOf(storage), 'readStoredLog', storage)
      if (typeof read !== 'function') return read
      return async (...args) => withUsage(await read.call(storage, ...args))
    },
  })
  ctx.accessor('sessionPersistence.decodeStoredLog', {
    get(storage) {
      const decode = Reflect.get(Object.getPrototypeOf(storage), 'decodeStoredLog', storage)
      if (typeof decode !== 'function' || typeof storage.hasStoredJsonl !== 'function' ||
          !['none', 'zstd'].includes(storage.compression)) return decode
      return async (path, id, bytes, revision, signal) => {
        try { return withUsage(await decode.call(storage, path, id, bytes, revision, signal)) }
        catch (error) {
          signal?.throwIfAborted()
          if (error.cause?.message !== refusal || !store.get(id)?.nativeId) throw error
          const view = await legacyNativeView(bytes, id, storage.compression).catch(() => undefined)
          signal?.throwIfAborted()
          if (!view) throw error
          const result = await decode.call(storage, path, id, view, revision, signal)
          if (result.tornTruncateTo !== undefined || result.recoveredTail.length) throw error
          return withUsage(result)
        }
      }
    },
  })
}
