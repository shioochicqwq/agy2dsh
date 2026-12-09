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
import { appendFileSync, readFileSync, rmSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_APP_DATA_DIR } from './agy-auth.mjs'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DIGEST_RE = /^[0-9a-f]{64}$/
const FINGERPRINT_PREFIX = 'v2:'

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

function highWaterMarks(db) {
  return {
    steps: nextIndex(db, 'steps'),
    generations: nextIndex(db, 'gen_metadata'),
    executions: nextIndex(db, 'executor_metadata'),
  }
}

function prefixFingerprint(db, checkpoint) {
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
  const db = new DatabaseSync(store, { readOnly: true })
  let checkpoint
  let fingerprint
  try {
    db.exec('BEGIN')
    try {
      assertIdentity(db, id)
      checkpoint = highWaterMarks(db)
      assertCheckpoint(checkpoint)
      fingerprint = prefixFingerprint(db, checkpoint)
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw err
    }
  } finally {
    db.close()
  }
  appendFileSync(
    `${store}.checkpoints`,
    `${JSON.stringify({ digest, checkpoint, fingerprint })}\n`,
    { mode: 0o600 },
  )
  return checkpoint
}

/**
 * Copy-on-rewind fork of an AGY SQLite conversation store at a verified checkpoint.
 * `VACUUM INTO` captures the source WAL safely; all truncation happens strictly on the copy.
 */
export function forkConversation(geminiDir, sourceId, checkpoint, digest, appDataDir = DEFAULT_APP_DATA_DIR) {
  assertCheckpoint(checkpoint)
  const store = conversationStorePath(geminiDir, sourceId, appDataDir)
  const fingerprint = recordedFingerprint(store, checkpoint, digest)
  if (typeof digest !== 'string' || !DIGEST_RE.test(digest) || !fingerprint) {
    throw new Error('Antigravity CLI checkpoint was not recorded for this transcript')
  }
  const forkId = randomUUID()
  const target = conversationStorePath(geminiDir, forkId, appDataDir)
  try {
    const source = new DatabaseSync(store, { readOnly: true })
    try {
      assertIdentity(source, sourceId)
      source.prepare('VACUUM INTO ?').run(target)
    } finally {
      source.close()
    }
    const fork = new DatabaseSync(target)
    try {
      fork.exec('BEGIN IMMEDIATE')
      try {
        assertIdentity(fork, sourceId)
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
        fork.prepare('UPDATE trajectory_meta SET cascade_id = ?, trajectory_id = ?').run(forkId, randomUUID())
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
      `${JSON.stringify({ digest, checkpoint, fingerprint })}\n`,
      { mode: 0o600 },
    )
    return forkId
  } catch (err) {
    for (const suffix of ['', '-wal', '-shm', '.checkpoints']) {
      rmSync(`${target}${suffix}`, { force: true })
    }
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
