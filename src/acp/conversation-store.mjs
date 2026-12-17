/**
 * WAL-safe AGY native SQLite conversation checkpoints and copy-on-rewind forks.
 *
 * Adapted from Oh My Pi (`can1357/oh-my-pi` @ 0ccf0de6d7a5766a464e1987cb825b541eb26795,
 * `packages/ai/src/providers/antigravity-cli/conversation-store.ts`, MIT) using
 * Node 24's built-in `node:sqlite` (`DatabaseSync`) with zero external dependencies.
 *
 * Keeps AGY's own schema and original conversation stores untouched; checkpoint
 * metadata lives in a sibling `.checkpoints` NDJSON sidecar, and rewinds/forks
 * operate exclusively on a fresh `VACUUM INTO` copy with a new UUID.
 */
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_APP_DATA_DIR } from '../config.mjs'
import { IMPORT_SCHEMA, projectionDigest, rebindHistory, verifyWorkspace, writeHistory } from './native-history.mjs'
import { stableStringify } from './reconcile.mjs'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DIGEST_RE = /^[0-9a-f]{64}$/
const FINGERPRINT_PREFIX = 'v2:'
const STORE_SIDECARS = ['-wal', '-shm']
// SHA-256 of SELECT sql FROM sqlite_schema ORDER BY name, JSON encoded,
// from a pristine AGY 1.5.28 session/new. No unknown triggers or tables.
const IMPORT_DDL = 'fad97cd379dc16d8a5ebb0805b040ab1ef2515789357786a009f016ce1c4c409'

export function assertImportSchema(db) {
  const ddl = db.prepare('SELECT sql FROM sqlite_schema ORDER BY name').all()
  if (db.prepare('PRAGMA user_version').get().user_version !== 1 ||
      createHash('sha256').update(JSON.stringify(ddl)).digest('hex') !== IMPORT_DDL) {
    throw new Error('Unsupported AGY SQLite schema for history import')
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Validated SQLite store path for one AGY ACP conversation UUID. */
export function conversationStorePath(geminiDir, id, appDataDir = DEFAULT_APP_DATA_DIR) {
  if (typeof id !== 'string' || !UUID_RE.test(id)) {
    throw new Error('Invalid Antigravity CLI conversation id')
  }
  return path.join(geminiDir, appDataDir, 'conversations', `${id}.db`)
}

function assertCheckpoint(value) {
  if (
    !value ||
    ![value.steps, value.generations, value.executions].every((n) => Number.isSafeInteger(n) && n > 0)
  ) {
    throw new Error('Antigravity CLI checkpoint must contain completed conversation rows')
  }
}

function assertIdentity(db, id) {
  const rows = db.prepare('SELECT cascade_id FROM trajectory_meta').all()
  if (rows.length !== 1 || rows[0]?.cascade_id !== id) {
    throw new Error('Antigravity CLI conversation identity mismatch')
  }
}

function nextIndex(db, table) {
  const row = db.prepare(`SELECT coalesce(max(idx) + 1, 0) AS next FROM ${table}`).get()
  return Number(row?.next ?? 0)
}

export function highWaterMarks(db) {
  return {
    steps: nextIndex(db, 'steps'),
    generations: nextIndex(db, 'gen_metadata'),
    executions: nextIndex(db, 'executor_metadata'),
  }
}

export function prefixFingerprint(db, checkpoint) {
  const hash = createHash('sha256')
  const tables = [
    ['steps', checkpoint.steps],
    ['parent_references', checkpoint.steps],
    ['gen_metadata', checkpoint.generations],
    ['executor_metadata', checkpoint.executions],
  ]
  for (const [table, end] of tables) {
    hash.update(table)
    // agy compacts generation blobs in place after recording later generations.
    const columns = table === 'gen_metadata' ? 'idx' : '*'
    const stmt = db.prepare(`SELECT ${columns} FROM ${table} WHERE idx < ? ORDER BY idx`)
    for (const row of stmt.iterate(end)) {
      for (const key of Object.keys(row).sort()) {
        hash.update(JSON.stringify(key))
        const value = row[key]
        if (value instanceof Uint8Array) {
          hash.update(`blob:${value.byteLength}:`)
          hash.update(value)
        } else {
          const text = value === null ? 'null' : String(value)
          hash.update(`${typeof value}:${text.length}:${text}`)
        }
      }
      hash.update('\n')
    }
  }
  return FINGERPRINT_PREFIX + hash.digest('hex')
}

// A pristine import has no generation or executor records. Keep its receipt
// distinct from a rewindable completed checkpoint, including for zero-row DBs.
function importReceipt(db, conversationId, digest, binding, projection) {
  assertImportSchema(db)
  assertIdentity(db, conversationId)
  const checkpoint = highWaterMarks(db)
  const { trajectory_id: trajectoryId } = db.prepare('SELECT trajectory_id FROM trajectory_meta').get()
  if (!DIGEST_RE.test(digest) || !UUID_RE.test(trajectoryId) || !checkpoint.steps ||
      ['parent_references', 'battle_mode_infos', 'gen_metadata', 'executor_metadata'].some(table =>
        db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) ||
      db.prepare('SELECT count(*) n FROM steps WHERE idx >= 0').get().n !== checkpoint.steps ||
      db.prepare('SELECT 1 FROM steps WHERE idx < 0 LIMIT 1').get()) {
    throw new Error('AGY import requires an intact ungenerated history')
  }
  const layout = projectionDigest(digest, projection)
  const fingerprint = createHash('sha256').update(prefixFingerprint(db, checkpoint)).update(layout)
    .update(JSON.stringify(db.prepare('SELECT * FROM trajectory_meta').all()))
    .update(JSON.stringify(db.prepare('SELECT * FROM trajectory_metadata_blob ORDER BY id').all())).digest('hex')
  return { kind: 'imported', schema: IMPORT_SCHEMA, conversationId, trajectoryId, digest, checkpoint,
    projection, projectionDigest: layout,
    binding: createHash('sha256').update(stableStringify(JSON.parse(JSON.stringify(binding)))).digest('hex'), fingerprint: `import:${fingerprint}` }
}

export function verifyImport({ geminiDir, appDataDir, cwd, binding }, receipt, digest, expectedProjectionDigest) {
  if (!receipt || receipt.kind !== 'imported' || receipt.schema !== IMPORT_SCHEMA || receipt.digest !== digest ||
      (expectedProjectionDigest !== undefined && receipt.projectionDigest !== expectedProjectionDigest)) {
    throw new Error('AGY import transcript or schema mismatch')
  }
  const store = conversationStorePath(geminiDir, receipt.conversationId, appDataDir)
  const recorded = JSON.parse(readFileSync(`${store}.checkpoints`, 'utf8').split('\n')[0])
  const actual = readStoreSnapshot(store, file => {
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      db.exec('BEGIN')
      return importReceipt(db, receipt.conversationId, digest, { cwd, binding }, receipt.projection)
    } finally { db.close() }
  })
  if (stableStringify(actual) !== stableStringify(receipt) || stableStringify(actual) !== stableStringify(recorded)) {
    throw new Error('AGY imported conversation no longer matches its receipt')
  }
  return actual
}

/** Clone the worker's own empty, closed session. The agent definition and
 * workspace metadata come from this invocation, never an old conversation. */
export function importConversation({ geminiDir, appDataDir, cwd, binding, agent }, history, seedId) {
  const id = randomUUID()
  const seed = conversationStorePath(geminiDir, seedId, appDataDir)
  const store = conversationStorePath(geminiDir, id, appDataDir)
  const tmp = `${store}.importing`
  mkdirSync(path.dirname(store), { recursive: true, mode: 0o700 })
  writeFileSync(tmp, '', { flag: 'wx', mode: 0o600 })
  try {
    readStoreSnapshot(seed, file => {
      const source = new DatabaseSync(file, { readOnly: true })
      try {
        assertImportSchema(source)
        source.prepare('VACUUM INTO ?').run(tmp)
      } finally { source.close() }
    })
    const db = new DatabaseSync(tmp)
    let receipt
    try {
      db.exec('PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE')
      assertImportSchema(db)
      assertIdentity(db, seedId)
      writeHistory(db, history, { cwd, agent }, id, randomUUID())
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('AGY import integrity check failed')
      receipt = importReceipt(db, id, history.digest, { cwd, binding }, history.projection)
      db.exec('COMMIT')
    } finally { db.close() } // SQLite rolls back any unfinished transaction.
    writeFileSync(`${tmp}.checkpoints`, JSON.stringify(receipt) + '\n', { mode: 0o600, flag: 'wx', flush: true })
    renameSync(`${tmp}.checkpoints`, `${store}.checkpoints`)
    try { renameSync(tmp, store) } catch (error) {
      rmSync(`${store}.checkpoints`, { force: true })
      throw error
    }
    return receipt
  } finally {
    for (const suffix of ['', '-journal', ...STORE_SIDECARS, '.checkpoints']) rmSync(tmp + suffix, { force: true })
  }
}

/** A worker may return an existing store. Only a new UUID can confer ownership. */
export function beforeSessionCreation({ geminiDir, appDataDir = DEFAULT_APP_DATA_DIR }) {
  const existing = new Set()
  for (const subdir of ['conversations', 'brain', 'annotations']) {
    try {
      for (const name of readdirSync(path.join(geminiDir, appDataDir, subdir))) existing.add(name.split('.')[0].toLowerCase())
    } catch (error) {
      if (error.code !== 'ENOENT') return () => false
    }
  }
  return id => typeof id === 'string' && UUID_RE.test(id) && !existing.has(id.toLowerCase())
}

export async function createImport(context, history, { create, close, currentId, signal, track, release }) {
  const fresh = beforeSessionCreation(context)
  const { sessionId } = await create()
  if (!fresh(sessionId) || sessionId === currentId) throw new Error('Expected a distinct AGY seed session')
  track?.(sessionId)
  await close(sessionId)
  try {
    signal?.throwIfAborted()
    const receipt = importConversation(context, history, sessionId)
    // Lease the copy before async cleanup can race a cancellation or disposal.
    track?.(receipt.conversationId)
    if (!release) await deleteConversation(context.geminiDir, sessionId, context.appDataDir).catch(() => {})
    return receipt
  } finally {
    // Failed session/close leaves the seed leased until process exit.
    await release?.(sessionId)
  }
}

// An ordinary read must pin a single WAL view before inspecting any rows.
// Never retain this handle or await a worker while holding the reader lock.
export function readConversationRows({ geminiDir, appDataDir, nativeId }, read) {
  const file = conversationStorePath(geminiDir, nativeId, appDataDir)
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN')
    assertImportSchema(db)
    assertIdentity(db, nativeId)
    const { trajectory_id: trajectoryId } = db.prepare('SELECT trajectory_id FROM trajectory_meta').get()
    if (!UUID_RE.test(trajectoryId)) throw new Error('Invalid AGY trajectory identity')
    return read(db, trajectoryId)
  } finally { db.close() }
}

const isStoreOpenFailure = (error) => {
  const primary = Number(error?.errcode) & 0xff
  if (primary === 14 || primary === 8) return true
  return /unable to open database file|attempt to write a readonly database/i.test(error?.message ?? '')
}

/**
 * Existing path-based consumers use BEGIN or VACUUM INTO on the read path.
 * A transient open failure permits one retry via SQLite's own coherent image.
 * If SQLite itself cannot read the WAL (including a missing inaccessible shm
 * index), fail without guessing whether loose sidecars belong to the same DB.
 */
export function readStoreSnapshot(store, read) {
  try {
    return read(store)
  } catch (error) {
    // A store that does not exist is reported as such; only an unreadable one
    // is worth a snapshot.
    if (!isStoreOpenFailure(error) || !existsSync(store)) throw error
    const dir = mkdtempSync(path.join(tmpdir(), 'agy2dsh-store-'))
    try {
      const snapshot = path.join(dir, path.basename(store))
      const source = new DatabaseSync(store, { readOnly: true })
      try { source.prepare('VACUUM INTO ?').run(snapshot) } finally { source.close() }
      const db = new DatabaseSync(snapshot, { readOnly: true })
      try {
        if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('Invalid AGY conversation snapshot')
      } finally { db.close() }
      return read(snapshot)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function inspectStore(file, id) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('BEGIN')
    try {
      assertIdentity(db, id)
      const checkpoint = highWaterMarks(db)
      assertCheckpoint(checkpoint)
      const fingerprint = prefixFingerprint(db, checkpoint)
      db.exec('COMMIT')
      return { checkpoint, fingerprint }
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw err
    }
  } finally {
    db.close()
  }
}

export function matchesConversationCheckpoint({ geminiDir, appDataDir, nativeId }, receipt, cold) {
  if (receipt?.conversationId !== nativeId || !receipt.checkpoint) return false
  const { checkpoint, digest } = receipt
  const file = conversationStorePath(geminiDir, nativeId, appDataDir)
  return readConversationRows({ geminiDir, appDataDir, nativeId }, db => {
    const marks = highWaterMarks(db)
    if (Object.keys(marks).some(k => marks[k] !== checkpoint[k])) return false
    return !cold || recordedFingerprint(file, checkpoint, digest) === prefixFingerprint(db, marks)
  })
}

function recordedFingerprint(store, checkpoint, digest) {
  let records
  try {
    records = readFileSync(`${store}.checkpoints`, 'utf8')
  } catch {
    return undefined
  }
  const lines = records.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line) continue
    try {
      const rec = JSON.parse(line)
      if (
        !isRecord(rec) ||
        rec.digest !== digest ||
        !isRecord(rec.checkpoint) ||
        typeof rec.fingerprint !== 'string' ||
        !rec.fingerprint.startsWith(FINGERPRINT_PREFIX)
      ) {
        continue
      }
      if (
        rec.checkpoint.steps === checkpoint.steps &&
        rec.checkpoint.generations === checkpoint.generations &&
        rec.checkpoint.executions === checkpoint.executions
      ) {
        return rec.fingerprint
      }
    } catch {
      /* ignore incomplete trailing line */
    }
  }
  return undefined
}

/**
 * Read and persist a turn-end checkpoint bound to the exact DSH transcript digest.
 */
export function readConversationCheckpoint(geminiDir, id, digest, appDataDir = DEFAULT_APP_DATA_DIR) {
  if (typeof digest !== 'string' || !DIGEST_RE.test(digest)) {
    throw new Error('Invalid Antigravity CLI transcript digest')
  }
  const store = conversationStorePath(geminiDir, id, appDataDir)
  const { checkpoint, fingerprint } = readStoreSnapshot(store, (file) => inspectStore(file, id))
  try {
    appendFileSync(
      `${store}.checkpoints`,
      `${JSON.stringify({ digest, checkpoint, fingerprint })}\n`,
      { mode: 0o600 },
    )
  } catch (error) {
    // The sidecar binds digest to fingerprint, and a fork cannot be verified
    // without it. Say so instead of failing later as an unexplained replay.
    throw Object.assign(
      new Error(`Antigravity CLI checkpoint sidecar is not writable: ${store}.checkpoints (${error.code ?? error.message})`),
      { cause: error },
    )
  }
  return checkpoint
}

/**
 * Copy-on-rewind fork of an AGY SQLite conversation store at a verified checkpoint.
 * `VACUUM INTO` captures the source WAL safely; all truncation happens strictly on the copy.
 */
export function forkConversation(geminiDir, sourceId, checkpoint, digest, appDataDir = DEFAULT_APP_DATA_DIR, expected) {
  assertCheckpoint(checkpoint)
  const store = conversationStorePath(geminiDir, sourceId, appDataDir)
  const fingerprint = recordedFingerprint(store, checkpoint, digest)
  if (typeof digest !== 'string' || !DIGEST_RE.test(digest) || !fingerprint) {
    throw new Error('Antigravity CLI checkpoint was not recorded for this transcript')
  }
  const forkId = randomUUID()
  const target = conversationStorePath(geminiDir, forkId, appDataDir)
  const tmp = `${target}.forking`
  let forkFingerprint = fingerprint
  writeFileSync(tmp, '', { flag: 'wx', mode: 0o600 })
  try {
    readStoreSnapshot(store, (file) => {
      const source = new DatabaseSync(file, { readOnly: true })
      try {
        assertIdentity(source, sourceId)
        source.prepare('VACUUM INTO ?').run(tmp)
      } finally {
        source.close()
      }
    })
    const fork = new DatabaseSync(tmp)
    try {
      fork.exec('PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE')
      try {
        assertIdentity(fork, sourceId)
        // A Native checkpoint can have built-in local tools. Never restore
        // that agent into a DSH bridge, even on a matching transcript digest.
        if (expected) {
          assertImportSchema(fork)
          verifyWorkspace(fork, expected)
        }
        const current = highWaterMarks(fork)
        if (
          checkpoint.steps > current.steps ||
          checkpoint.generations > current.generations ||
          checkpoint.executions > current.executions
        ) {
          throw new Error('Antigravity CLI checkpoint exceeds its conversation store')
        }
        if (prefixFingerprint(fork, checkpoint) !== fingerprint) {
          throw new Error('Antigravity CLI checkpoint history no longer matches its recorded state')
        }
        fork.prepare('DELETE FROM steps WHERE idx >= ?').run(checkpoint.steps)
        fork.prepare('DELETE FROM parent_references WHERE idx >= ?').run(checkpoint.steps)
        fork.prepare('DELETE FROM gen_metadata WHERE idx >= ?').run(checkpoint.generations)
        fork.prepare('DELETE FROM executor_metadata WHERE idx >= ?').run(checkpoint.executions)
        const trajectory = randomUUID()
        fork.prepare('UPDATE trajectory_meta SET cascade_id = ?, trajectory_id = ?').run(forkId, trajectory)
        // Rebind only verified 1.5.28 stores. Keep older formats opaque.
        if (expected || readFileSync(`${store}.checkpoints`, 'utf8').split('\n').some(line => {
          try { return JSON.parse(line).schema === IMPORT_SCHEMA } catch { return false }
        })) {
          rebindHistory(fork, trajectory, forkId)
          forkFingerprint = prefixFingerprint(fork, checkpoint)
        }
        fork.exec('COMMIT')
      } catch (err) {
        try { fork.exec('ROLLBACK') } catch { /* ignore */ }
        throw err
      }
    } finally {
      fork.close()
    }
    appendFileSync(
      `${target}.checkpoints`,
      `${JSON.stringify({ digest, checkpoint, fingerprint: forkFingerprint,
        ...(forkFingerprint !== fingerprint ? { schema: IMPORT_SCHEMA } : {}) })}\n`,
      { mode: 0o600 },
    )
    renameSync(tmp, target)
    return forkId
  } catch (err) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(`${tmp}${suffix}`, { force: true })
    rmSync(`${target}.checkpoints`, { force: true })
    throw err
  }
}

/** Remove only a host-owned conversation store and its per-conversation artifacts. */
export async function deleteConversation(geminiDir, id, appDataDir = DEFAULT_APP_DATA_DIR) {
  const store = conversationStorePath(geminiDir, id, appDataDir)
  const appDir = path.join(geminiDir, appDataDir)
  await Promise.all([
    ...['', '-wal', '-shm', '.checkpoints'].map((suffix) => fs.rm(`${store}${suffix}`, { force: true })),
    fs.rm(path.join(appDir, 'brain', id), { recursive: true, force: true }),
    fs.rm(path.join(appDir, 'annotations', `${id}.pbtxt`), { force: true }),
  ])
}
