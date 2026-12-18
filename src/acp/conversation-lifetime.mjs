import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_APP_DATA_DIR } from './agy-auth.mjs'
import { inspectNativeBackgroundTasks } from './agy-protocol-adapter.mjs'
import { conversationStorePath, deleteConversation } from './conversation-store.mjs'
import { IMPORT_SCHEMA } from './native-history.mjs'
import { one } from './protobuf.mjs'
import { extractAgyReplayPayload } from './reconcile.mjs'

const LEGACY_DSH_APP_DATA = 'agy2dsh/dsh-provider'
const UUID_DB_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.db$/i
const OWNED_AGENT_NAME_RE = /^(?:agy2dsh-|agy-optimized-)/
const DEFAULT_ORPHAN_GRACE_MS = 15 * 60_000

function hasImportedCheckpointMarker(dbFile) {
  try {
    const firstLine = readFileSync(`${dbFile}.checkpoints`, 'utf8').split('\n', 1)[0]
    if (!firstLine) return false
    const parsed = JSON.parse(firstLine)
    return parsed?.schema === IMPORT_SCHEMA || parsed?.kind === 'imported'
  } catch {
    return false
  }
}

function readAgentNameFromDb(dbFile) {
  let db
  try {
    db = new DatabaseSync(dbFile, { readOnly: true, timeout: 1_000 })
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;')
    const row = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get()
    if (!row?.data) return ''
    const definition = one(row.data, 4, 2, Buffer.alloc(0))
    return one(definition, 1, 2, '').toString()
  } catch {
    return ''
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

/**
 * Safely reclaim orphan `.db` conversation stores that are *provably* owned by
 * `agy2dsh`:
 *   - located under `DSH_APP_DATA` (`agy2dsh/dsh-provider`), OR
 *   - carries an `agy2dsh` import `.checkpoints` receipt (`agy-1.5.28/steps-2`), OR
 *   - `trajectory_metadata_blob` agent matches `agy2dsh-*` / `agy-optimized-*`.
 *
 * Never touches untracked native AGY conversations (empty agent `""` or user agents),
 * anything referenced by `stateStore` (history/bindings/leases/active collector),
 * anything with running/stopping native background tasks, or files within `graceMs`.
 */
export async function sweepOwnedOrphanConversations(
  store,
  {
    geminiDir,
    appDataDirs = [DEFAULT_APP_DATA_DIR, LEGACY_DSH_APP_DATA],
    graceMs = DEFAULT_ORPHAN_GRACE_MS,
    now = Date.now(),
    remove = deleteConversation,
  } = {},
) {
  if (!store || typeof store.isReferenced !== 'function' || !geminiDir) {
    return { scanned: 0, collected: 0, skipped: 0 }
  }
  let scanned = 0
  let collected = 0
  let skipped = 0
  for (const appDataDir of appDataDirs) {
    const dir = join(geminiDir, appDataDir, 'conversations')
    let entries
    try {
      entries = await readdir(dir)
    } catch {
      continue
    }
    for (const entry of entries) {
      const match = UUID_DB_RE.exec(entry)
      if (!match) continue
      const nativeId = match[1]
      scanned++
      const dbFile = join(dir, entry)
      let info
      try {
        info = await lstat(dbFile)
      } catch {
        skipped++
        continue
      }
      if (!info.isFile() || (graceMs > 0 && now - info.mtimeMs < graceMs)) {
        skipped++
        continue
      }
      if (store.isReferenced(nativeId)) {
        skipped++
        continue
      }
      const ownedByPath = appDataDir === LEGACY_DSH_APP_DATA
      const ownedByReceipt = !ownedByPath && hasImportedCheckpointMarker(dbFile)
      const agentName = (!ownedByPath && !ownedByReceipt) ? readAgentNameFromDb(dbFile) : ''
      const ownedByAgent = OWNED_AGENT_NAME_RE.test(agentName)
      if (!ownedByPath && !ownedByReceipt && !ownedByAgent) {
        skipped++
        continue
      }
      const jobs = inspectNativeBackgroundTasks(nativeId, { geminiDir, appDataDir, strict: true })
      if (jobs.some(task => task.status === 'running' || task.status === 'stopping')) {
        skipped++
        continue
      }
      // Re-check store reference immediately before deletion to narrow races.
      if (store.isReferenced(nativeId)) {
        skipped++
        continue
      }
      try {
        if (await remove(geminiDir, nativeId, appDataDir) !== false) collected++
        else skipped++
      } catch {
        skipped++
      }
    }
  }
  return { scanned, collected, skipped }
}

/** Only the store may authorize deletion. A detached worker can leave native jobs running. */
export async function collectConversations(store, remove = deleteConversation) {
  return await store?.collect?.(async ({ nativeId, geminiDir, appDataDir }) => {
    const jobs = inspectNativeBackgroundTasks(nativeId, { geminiDir, appDataDir, strict: true })
    if (jobs.some(task => task.status === 'running' || task.status === 'stopping')) return false
    return await remove(geminiDir, nativeId, appDataDir)
  })
}

/** Retain all replay points, including those inherited by a DSH branch before its first request. */
export function retainReplayHistory(store, sessionId, messages, profile, retained = new Set()) {
  if (!store?.retain || !sessionId || !messages) return
  for (const message of messages) {
    const nativeId = extractAgyReplayPayload(message)?.conversationId
    if (!nativeId || retained.has(nativeId)) continue
    try { conversationStorePath(profile.geminiDir, nativeId, profile.appDataDir) } catch { continue }
    store.retain(sessionId, { ...profile, nativeId, kind: 'history' }, { scope: 'history' })
    retained.add(nativeId)
  }
}

// A seeded branch can survive its parent. Pin only origins appearing in its
// own immutable events, even when a later summary shadows the tool result.
export function retainNativeSources(store, sessionId, events, profile) {
  const retained = new Map()
  const sources = new Map()
  for (const event of events ?? []) {
    if (event.type !== 'tool/result') continue
    const nativeId = event.data.meta?.agy?.nativeId
    if (!nativeId) continue
    try { conversationStorePath(profile.geminiDir, nativeId, profile.appDataDir) } catch { continue }
    if (!retained.has(nativeId)) retained.set(nativeId, new Map())
    const { message } = event.data
    if (message?.id && message.toolCallId) retained.get(nativeId).set(message.id, message.toolCallId)
  }
  for (const [nativeId, messages] of retained) {
    store.retain(sessionId, { ...profile, nativeId, kind: 'source' }, { scope: 'branch' })
    for (const ref of store.referencesFor?.(nativeId, messages) ?? []) sources.set(JSON.stringify(ref), ref)
  }
  if (sources.size && !store.get(sessionId)) store.set(sessionId, { nativeReferences: [...sources.values()] }, { expectedRevision: 0 })
}

// rc.2 exposes no permanent deletion method or event. A detached session can
// lose its artifact while the host is idle. Check only AGY-bound ids, without
// loading logs, polling agents, or treating a partial list as authoritative.
const CHECK_INTERVAL = 60_000

function rootIdentity(root) {
  const info = statSync(root, { bigint: true })
  if (!info.isDirectory()) throw new Error('JSONL root unavailable')
  // Android/F2FS may update a directory's birth time when it is renamed and
  // moved back. Device + inode are the stable identity there; birth time is
  // still useful inode-reuse protection on other platforms.
  const identity = [realpathSync.native(root), String(info.dev), String(info.ino)]
  if (process.platform !== 'android') identity.push(String(info.birthtimeNs))
  return JSON.stringify(identity)
}

function missing(path) {
  try { lstatSync(path); return false } catch (error) { return error.code === 'ENOENT' }
}

function observeJsonl(ctx, store) {
  const persistence = ctx.get('sessionPersistence')
  const sessions = ctx.get('sessions')
  const { root, compression, identity } = persistence ?? {}
  if (!sessions?.get || !persistence?.stat || typeof persistence.hasStoredJsonl !== 'function' || typeof identity !== 'symbol' ||
      typeof root !== 'string' || !isAbsolute(root) || !['none', 'zstd'].includes(compression)) return
  const source = JSON.stringify(['jsonl', root, compression])
  const pending = new Set()
  let stopped = false, running
  // Cordis returns different service proxies on repeated lookups. The native
  // service identity survives those wrappers but changes when replaced.
  const current = () => !stopped && ctx.get('sessionPersistence')?.identity === identity
  const active = id => sessions.get(id) || ctx.get('agents')?.get?.(id)

  async function check(row) {
    const { id, artifact } = row
    if (artifact) {
      // Most periodic checks need exactly one metadata lookup.
      try { await lstat(artifact); return false } catch (error) { if (error.code !== 'ENOENT') throw error }
      if (!current() || active(id)) return false
    }
    const before = rootIdentity(root)
    if (row.rootIdentity && row.rootIdentity !== before) return false
    const snapshot = await persistence.stat(id)
    if (!current()) return false
    if (snapshot !== undefined) {
      // create() immediately exposes { header, revision } to its own process,
      // before first append/flush. Only a verified physical log is evidence.
      const { location, header, sizeBytes } = snapshot ?? {}
      if (header?.id !== id || !Number.isSafeInteger(header.createdAt) || location?.kind !== 'jsonl' ||
          !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || typeof location.path !== 'string' ||
          dirname(dirname(dirname(location.path))) !== root || !lstatSync(location.path).isFile() ||
          rootIdentity(root) !== before) return false
      store.confirmPublication(row, header.createdAt, before, location.path)
      return false
    }
    // stat() alone can miss an unreadable/empty generation. Revalidate the
    // original path, the backend's full generation selection, mounts, source
    // and the binding generation. Never authorize by absence of a root.
    if (!artifact || active(id) || await persistence.hasStoredJsonl(id) !== false ||
        !current() || active(id) || await persistence.stat(id) !== undefined || !current()) return false
    // Another process can keep BEGIN IMMEDIATE waiting. Verify local handles
    // and the physical miss again *after* the state write lock is acquired.
    return store.delete(id, { expectedRevision: row.revision, evidence: row,
      stillMissing: () => current() && !active(id) && rootIdentity(root) === before && missing(artifact) })
  }

  async function drain() {
    while (current() && pending.size) {
      const all = pending.has(null)
      const ids = [...pending]
      pending.clear()
      const rows = all ? store.persistenceChecks(source) : ids.flatMap(id => store.persistenceChecks(source, id))
      let retired = false
      for (const row of rows) {
        if (!current()) return
        try { if (await check(row)) retired = true } catch { /* unavailable or changing, retry on the next sweep */ }
      }
      if (current() && (retired || all)) await collectConversations(store)
    }
  }

  function schedule(id) {
    if (stopped) return
    pending.add(id)
    running ??= Promise.resolve().then(drain).catch(() => { /* best-effort cleanup */ }).finally(() => {
      running = undefined
      if (pending.size) schedule(pending.values().next().value)
    })
  }
  const detach = store.watchPersistence({
    origin: id => current() ? { source, createdAt: sessions.get(id)?.header?.createdAt } : undefined,
    changed: schedule,
  })
  function mounted({ id }) {
    if (current() && sessions.get(id)) store.setMounted(id, true)
  }
  ctx.on('session/created', mounted, { global: true })
  function unmounted({ id }) {
    if (!current() || active(id)) return
    store.setMounted(id, false)
    schedule(id)
  }
  ctx.on('session/disposed', unmounted, { global: true })
  ctx.on('agent/disposed', ({ agent }) => unmounted(agent.session), { global: true })
  for (const session of sessions.list?.() ?? []) mounted(session)
  schedule(null)
  const timer = setInterval(() => schedule(null), CHECK_INTERVAL)
  timer.unref?.()
  return {
    async release(id) {
      if (!current()) return false
      const [row] = store.persistenceChecks(source, id)
      if (!row || !await check(row)) return false
      await collectConversations(store)
      return true
    },
    async stop() {
      if (!stopped) {
        stopped = true
        clearInterval(timer)
        detach()
      }
      await running
    },
  }
}

export function watchSessionDeletion(ctx, store) {
  let watcher
  ctx?.inject?.(['sessions', 'sessionPersistence'], scope => {
    const observer = observeJsonl(scope, store)
    if (!observer) return
    watcher = observer
    scope.effect(() => () => observer.stop())
  })
  return {
    async release(id) {
      if (typeof id !== 'string' || !id.trim()) throw new TypeError('Expected a deleted DSH session ID')
      return await watcher?.release(id) ?? false
    },
    stop: () => watcher?.stop(),
  }
}
