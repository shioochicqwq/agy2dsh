/**
 * Legacy format: Atomic JSON state persistence mapping DSH Session IDs to AGY native ACP
 * sessions, harness group/mode, permission preset, and ACP rotation lineage.
 * The former atomic JSON state file is now a read-only migration source.
 */
import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_APP_DATA_DIR } from './agy-auth.mjs'

export function defaultStateFile(dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(dshHome, 'agy2dsh', 'sessions.json')
}

const APP_ID = 0x41475932 // AGY2
const SESSION_EVIDENCE = `
  -- A branch can own history bindings without a corresponding sessions row.
  -- Its evidence therefore needs a separate compare-and-swap generation.
  CREATE TABLE session_origins (
    id TEXT PRIMARY KEY, source TEXT, serial INTEGER NOT NULL,
    createdAt INTEGER, rootIdentity TEXT, artifact TEXT
  );
  CREATE INDEX by_origin ON session_origins(source);
  CREATE TABLE session_mounts (
    id TEXT NOT NULL, instance TEXT NOT NULL, pid INTEGER NOT NULL,
    PRIMARY KEY(id, instance)
  );
  PRAGMA user_version = 2;
`
const MODEL_LIMITS = `
  CREATE TABLE IF NOT EXISTS model_limits (
    model TEXT PRIMARY KEY,
    localMaxContextTokens INTEGER NOT NULL,
    updatedAt TEXT NOT NULL
  );
  PRAGMA user_version = 3;
`
const IMPORTED_SOURCES = `
  CREATE TABLE IF NOT EXISTS imported_sources (
    sourceNativeId TEXT PRIMARY KEY COLLATE NOCASE,
    dshSessionId TEXT NOT NULL,
    presetId TEXT NOT NULL,
    importedAt TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS by_imported_session ON imported_sources(dshSessionId);
`
const AGY_RUNTIME_CHECKS = `
  CREATE TABLE IF NOT EXISTS agy_runtime_checks (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version TEXT NOT NULL,
    verifiedAt TEXT NOT NULL
  );
  PRAGMA user_version = 5;
`
const MIGRATE_IMPORTED_SOURCES_V5 = `
  CREATE TABLE imported_sources_v5 (
    sourceNativeId TEXT PRIMARY KEY COLLATE NOCASE,
    dshSessionId TEXT NOT NULL,
    presetId TEXT NOT NULL,
    importedAt TEXT NOT NULL
  );
  INSERT INTO imported_sources_v5 (sourceNativeId, dshSessionId, presetId, importedAt)
    SELECT sourceNativeId, dshSessionId, presetId, importedAt FROM imported_sources;
  DROP TABLE imported_sources;
  ALTER TABLE imported_sources_v5 RENAME TO imported_sources;
  CREATE INDEX IF NOT EXISTS by_imported_session ON imported_sources(dshSessionId);
`
const SCHEMA = `
  CREATE TABLE metadata (migration TEXT NOT NULL);
  -- A NULL body is a tombstone. A late writer must not resurrect a deleted session.
  CREATE TABLE sessions (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT);
  CREATE TABLE resources (
    key TEXT PRIMARY KEY, nativeId TEXT NOT NULL COLLATE NOCASE, geminiDir TEXT NOT NULL, appDataDir TEXT NOT NULL,
    owned INTEGER NOT NULL, collector INTEGER
  );
  CREATE INDEX by_native ON resources(nativeId);
  CREATE TABLE bindings (
    session TEXT NOT NULL, scope TEXT NOT NULL, kind TEXT NOT NULL,
    resource TEXT NOT NULL REFERENCES resources(key), PRIMARY KEY(session, scope, kind, resource)
  );
  CREATE INDEX by_resource ON bindings(resource);
  -- Old bindings may not have a trustworthy directory. Protect their IDs
  -- conservatively without asserting ownership or inventing filesystem paths.
  CREATE TABLE history (session TEXT NOT NULL, nativeId TEXT NOT NULL COLLATE NOCASE, PRIMARY KEY(session, nativeId));
  CREATE INDEX by_history ON history(nativeId);
  CREATE TABLE leases (
    token TEXT PRIMARY KEY, pid INTEGER NOT NULL, kind TEXT NOT NULL,
    resource TEXT NOT NULL REFERENCES resources(key)
  );
  CREATE INDEX by_lease ON leases(resource);
  PRAGMA application_id = ${APP_ID};
  ${SESSION_EVIDENCE}
  ${MODEL_LIMITS}
  ${IMPORTED_SOURCES}
  ${AGY_RUNTIME_CHECKS}
`

function isRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
}

function requireId(id) {
  if (typeof id !== 'string' || !id || id.includes('\0')) throw new TypeError('Invalid AGY session ID')
  return id
}

function conflict() {
  return Object.assign(new Error('AGY session state changed or was deleted. Reopen the session before retrying.'),
    { code: 'AGY_STATE_CONFLICT' })
}

function encode(record) {
  const { compacting: _transient, revision: _revision, ...durable } = record
  return JSON.stringify(durable)
}

function decode(row) {
  // Never restore transient in-flight compaction markers across restarts.
  return row?.body ? { ...JSON.parse(row.body), revision: row.revision, compacting: false } : undefined
}

function legacyRows(path) {
  let text
  try { text = readFileSync(path, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return { migration: 'absent', rows: [] }
    throw error
  }
  let raw
  try { raw = JSON.parse(text) } catch { /* report without including the original data */ }
  if (!isRecord(raw) || (raw.version !== undefined && raw.version !== 1) || !isRecord(raw.sessions)) {
    return { migration: 'invalid', rows: [] }
  }
  const entries = Object.entries(raw.sessions)
  const rows = entries.filter(([id, item]) => id && !id.includes('\0') && isRecord(item) &&
    (item.dshSessionId === undefined || item.dshSessionId === id))
  return { migration: rows.length === entries.length ? 'imported' : 'partial', rows }
}

function identify({ nativeId, geminiDir, appDataDir = DEFAULT_APP_DATA_DIR }) {
  const root = resolve(requireId(geminiDir))
  const dir = join(root, requireId(appDataDir))
  const subdir = relative(root, dir)
  if (!subdir || isAbsolute(subdir) || subdir === '..' || subdir.startsWith(`..${sep}`) ||
      /[/\\]/.test(requireId(nativeId)) || ['.', '..'].includes(nativeId)) {
    throw new TypeError('Invalid AGY conversation location')
  }
  const path = join(dir, nativeId)
  return { key: process.platform === 'win32' ? path.toLowerCase() : path,
    nativeId, geminiDir: root, appDataDir: subdir }
}

function descriptor({ nativeId, geminiDir, appDataDir, owned }) {
  return { nativeId, geminiDir, appDataDir, owned: Boolean(owned) }
}

// A seeded branch's replay data contains a UUID, but no reliable storage path.
// Protect every alias of that UUID. Ownership still applies to one path only.
const UNREFERENCED = `NOT EXISTS (SELECT 1 FROM history WHERE nativeId=r.nativeId)
  AND NOT EXISTS (SELECT 1 FROM resources p WHERE p.nativeId=r.nativeId AND (
    p.collector IS NOT NULL OR EXISTS (SELECT 1 FROM bindings WHERE resource=p.key)
    OR EXISTS (SELECT 1 FROM leases WHERE resource=p.key)))`

const REMOVING = 'SELECT 1 FROM resources WHERE nativeId=? AND collector IS NOT NULL'

export class AgyStateStore {
  #db
  #seen = new Map()
  #instance = randomUUID()
  #persistence
  #collecting = 0
  #closing = false

  constructor(filePath = defaultStateFile()) {
    this.filePath = filePath
    this.databasePath = `${filePath}.sqlite`
    mkdirSync(dirname(this.databasePath), { recursive: true, mode: 0o700 })
    // Give the database (and hence SQLite's rollback journal) private permissions
    // even when the caller selected an already-existing shared directory.
    closeSync(openSync(this.databasePath, 'a', 0o600))
    this.#db = new DatabaseSync(this.databasePath, { timeout: 5000 })
    try {
      this.#write(() => {
        const { user_version: version } = this.#db.prepare('PRAGMA user_version').get()
        const { application_id: app } = this.#db.prepare('PRAGMA application_id').get()
        if (version === 5 && app === APP_ID) return
        if (version === 4 && app === APP_ID) {
          this.#db.exec(MIGRATE_IMPORTED_SOURCES_V5)
          this.#db.exec(AGY_RUNTIME_CHECKS)
          return
        }
        if (version === 3 && app === APP_ID) {
          this.#db.exec(IMPORTED_SOURCES)
          this.#db.exec(AGY_RUNTIME_CHECKS)
          return
        }
        if (version === 2 && app === APP_ID) {
          this.#db.exec(MODEL_LIMITS)
          this.#db.exec(IMPORTED_SOURCES)
          this.#db.exec(AGY_RUNTIME_CHECKS)
          return
        }
        // A pre-existing binding alone cannot prove which persistence root
        // owns it. Leave it unobserved until its host writes it again.
        if (version === 1 && app === APP_ID) {
          this.#db.exec(SESSION_EVIDENCE)
          this.#db.exec(MODEL_LIMITS)
          this.#db.exec(IMPORTED_SOURCES)
          this.#db.exec(AGY_RUNTIME_CHECKS)
          return
        }
        if (version || app || this.#db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
          throw new Error('Unrecognized AGY state database. No migration was performed.')
        }
        // The migration marker and all imported sessions commit together, even
        // if Desktop and Web initialize their shared DSH_HOME concurrently.
        const { migration, rows } = legacyRows(filePath)
        this.#db.exec(SCHEMA)
        this.#db.prepare('INSERT INTO metadata VALUES (?)').run(migration)
        const insert = this.#db.prepare('INSERT INTO sessions VALUES (?, 1, ?)')
        for (const [id, item] of rows) {
          insert.run(id, encode({ ...item, dshSessionId: id }))
          this.#recordHistory(id, item)
        }
      })
      this.migration = this.#db.prepare('SELECT migration FROM metadata').get().migration
      // Corrupt or empty state file stays isolated rather than crashing DSH boot.
      if (['invalid', 'partial'].includes(this.migration)) {
        process.emitWarning(`Legacy AGY state in ${filePath} could not be fully imported. The original file is preserved.`,
          { code: 'AGY_STATE_MIGRATION' })
      }
    } catch (error) {
      this.#db.close()
      throw error
    }
  }

  #write(operation) {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      this.save()
      return result
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
      throw error
    }
  }

  // Keep the synchronous commit boundary available to existing callers.
  save() {
    if (this.#db.isTransaction) this.#db.exec('COMMIT')
  }

  #recordHistory(id, record) {
    this.#db.prepare('DELETE FROM history WHERE session=?').run(id)
    const ids = [record.nativeId, record.nativeCheckpoint?.conversationId, record.nativeImport?.conversationId,
      record.bridgeImport?.conversationId, record.nativeFork?.nativeId]
    if (Array.isArray(record.previousNativeIds)) {
      for (const item of record.previousNativeIds) ids.push(typeof item === 'string' ? item : item?.nativeId)
    }
    if (Array.isArray(record.nativeReferences)) {
      for (const ref of record.nativeReferences) ids.push(ref.nativeId, ref.parentNativeId)
    }
    const insert = this.#db.prepare('INSERT OR IGNORE INTO history VALUES (?, ?)')
    const deleting = this.#db.prepare(REMOVING)
    for (const nativeId of new Set(ids)) {
      if (typeof nativeId !== 'string' || !nativeId) continue
      if (deleting.get(nativeId)) throw conflict()
      insert.run(id, nativeId)
    }
  }

  #row(id) {
    return this.#db.prepare('SELECT revision, body FROM sessions WHERE id=?').get(requireId(id))
  }

  referencesFor(nativeId, messages) {
    if (!messages.size) return []
    const rows = this.#db.prepare('SELECT s.body, s.revision FROM sessions s JOIN history h ON s.id=h.session WHERE h.nativeId=? AND s.body IS NOT NULL')
    return rows.all(nativeId).flatMap(row => (decode(row).nativeReferences ?? []).filter(ref =>
      ref.nativeId === nativeId && ref.callId && messages.get(ref.messageId) === ref.callId))
  }

  get(id) {
    const row = this.#row(id)
    // A diagnostic read must never authorize a stale writer sharing this store.
    // Explicit CAS is required when multiple writers share one store instance.
    if (!this.#db.isTransaction && !this.#seen.has(id)) this.#seen.set(id, row?.revision ?? 0)
    return decode(row)
  }

  set(id, patch, { expectedRevision, resources, scope = 'native', retainHistory = [] } = {}) {
    if (!isRecord(patch)) throw new TypeError('Expected AGY state record')
    if (!Array.isArray(retainHistory)) throw new TypeError('Expected AGY history resources array')
    const expected = expectedRevision ?? patch.revision ?? this.#seen.get(id) ?? 0
    const result = this.#write(() => {
      const row = this.#row(id)
      if (row?.body === null || (row?.revision ?? 0) !== expected ||
          (patch.revision !== undefined && patch.revision !== expected)) throw conflict()
      const prev = decode(row)
      const now = new Date().toISOString()
      const next = {
        createdAt: prev?.createdAt ?? now,
        generation: prev?.generation ?? 1,
        previousNativeIds: prev?.previousNativeIds ?? [],
        ...prev,
        ...patch,
        dshSessionId: id,
        updatedAt: now,
      }
      const revision = expected + 1
      const body = encode(next)
      this.#db.prepare(`INSERT INTO sessions VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET
        revision=excluded.revision, body=excluded.body`).run(id, revision, body)
      this.#recordHistory(id, next)
      if (resources !== undefined) {
        if (!Array.isArray(resources)) throw new TypeError('Expected AGY resources array')
        this.#db.prepare('DELETE FROM bindings WHERE session=? AND scope=?').run(id, scope)
        for (const resource of resources) this.#bind(id, resource, scope)
      }
      // Publish new replay points in the same transaction that retires their
      // pending import. Older checkpoints and seeded branches remain pinned.
      for (const resource of retainHistory) this.#bind(id, resource, 'history')
      this.#trackBinding(id)
      return decode({ revision, body })
    })
    this.#seen.set(id, result.revision)
    this.#persistence?.changed(id)
    return result
  }

  delete(id, { expectedRevision, evidence, stillMissing } = {}) {
    const deleted = this.#write(() => {
      if (evidence) {
        this.#reapExitedProcesses()
        if (!this.#db.prepare(`SELECT 1 FROM session_origins WHERE id=? AND source=? AND serial=?
          AND artifact IS NOT NULL AND NOT EXISTS (SELECT 1 FROM session_mounts WHERE id=?)`)
          .get(id, evidence.source, evidence.serial, id) || !stillMissing()) return false
      }
      const row = this.#row(id)
      if (row?.body === null) return false
      if ((row?.revision ?? 0) !== (expectedRevision ?? this.#seen.get(id) ?? 0)) throw conflict()
      this.#db.prepare(`INSERT INTO sessions VALUES (?, 1, NULL) ON CONFLICT(id) DO UPDATE SET
        revision=revision+1, body=NULL`).run(id)
      this.#db.prepare('DELETE FROM history WHERE session=?').run(id)
      this.#db.prepare('DELETE FROM session_origins WHERE id=?').run(id)
      const refs = this.#db.prepare('DELETE FROM bindings WHERE session=?').run(id)
      const imported = this.#db.prepare('DELETE FROM imported_sources WHERE dshSessionId=?').run(id)
      return Boolean(row || refs.changes || imported.changes)
    })
    if (deleted) this.#seen.delete(id)
    return deleted
  }

  list() {
    return this.#db.prepare('SELECT revision, body FROM sessions WHERE body IS NOT NULL').all().map(decode)
  }

  count() {
    return this.#db.prepare('SELECT count(*) AS n FROM sessions WHERE body IS NOT NULL').get().n
  }

  getModelLocalMax(model) {
    if (!this.#db.isOpen || typeof model !== 'string' || !model.trim()) return undefined
    const row = this.#db.prepare('SELECT localMaxContextTokens FROM model_limits WHERE model=?').get(model.trim())
    return Number.isSafeInteger(row?.localMaxContextTokens) && row.localMaxContextTokens > 0
      ? row.localMaxContextTokens
      : undefined
  }

  setModelLocalMax(model, maxTokens) {
    if (!this.#db.isOpen || typeof model !== 'string' || !model.trim() || !Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
      return false
    }
    const key = model.trim()
    const now = new Date().toISOString()
    this.#write(() => {
      this.#db.prepare(`INSERT INTO model_limits (model, localMaxContextTokens, updatedAt) VALUES (?, ?, ?)
        ON CONFLICT(model) DO UPDATE SET localMaxContextTokens=excluded.localMaxContextTokens, updatedAt=excluded.updatedAt`)
        .run(key, maxTokens, now)
    })
    return true
  }

  listModelLocalMax() {
    const out = new Map()
    if (!this.#db.isOpen) return out
    for (const row of this.#db.prepare('SELECT model, localMaxContextTokens FROM model_limits').all()) {
      if (typeof row?.model === 'string' && row.model && Number.isSafeInteger(row.localMaxContextTokens) && row.localMaxContextTokens > 0) {
        out.set(row.model, row.localMaxContextTokens)
      }
    }
    return out
  }

  getImportedSource(sourceNativeId) {
    if (!this.#db.isOpen || typeof sourceNativeId !== 'string' || !sourceNativeId) return undefined
    const row = this.#db.prepare(
      'SELECT sourceNativeId, dshSessionId, presetId, importedAt FROM imported_sources WHERE sourceNativeId=?',
    ).get(sourceNativeId)
    return row ? {
      sourceNativeId: row.sourceNativeId,
      dshSessionId: row.dshSessionId,
      presetId: row.presetId,
      importedAt: row.importedAt,
    } : undefined
  }

  listImportedSources() {
    const out = new Map()
    if (!this.#db.isOpen) return out
    const rows = this.#db.prepare(
      'SELECT sourceNativeId, dshSessionId, presetId, importedAt FROM imported_sources',
    ).all()
    for (const row of rows) {
      out.set(row.sourceNativeId.toLowerCase(), {
        sourceNativeId: row.sourceNativeId,
        dshSessionId: row.dshSessionId,
        presetId: row.presetId,
        importedAt: row.importedAt,
      })
    }
    return out
  }

  markImportedSource({ sourceNativeId, dshSessionId, presetId, importedAt = new Date().toISOString() }) {
    requireId(sourceNativeId)
    requireId(dshSessionId)
    requireId(presetId)
    return this.#write(() => {
      const existing = this.getImportedSource(sourceNativeId)
      if (existing) {
        throw Object.assign(new Error(`Native AGY session "${sourceNativeId}" was already imported`), {
          code: 'AGY_ALREADY_IMPORTED',
          existing,
        })
      }
      this.#db.prepare(
        'INSERT INTO imported_sources (sourceNativeId, dshSessionId, presetId, importedAt) VALUES (?, ?, ?, ?)',
      ).run(sourceNativeId, dshSessionId, presetId, importedAt)
      return { sourceNativeId, dshSessionId, presetId, importedAt }
    })
  }

  unmarkImportedSource(sourceNativeId) {
    if (!this.#db.isOpen || typeof sourceNativeId !== 'string' || !sourceNativeId) return false
    return this.#write(() => Boolean(this.#db.prepare('DELETE FROM imported_sources WHERE sourceNativeId=?').run(sourceNativeId).changes))
  }

  getVerifiedAgyVersion() {
    if (!this.#db.isOpen) return undefined
    const row = this.#db.prepare('SELECT version FROM agy_runtime_checks WHERE id=1').get()
    return typeof row?.version === 'string' && row.version ? row.version : undefined
  }

  setVerifiedAgyVersion(version) {
    if (!this.#db.isOpen || typeof version !== 'string' || !version.trim()) return false
    const key = version.trim()
    this.#write(() => {
      this.#db.prepare(`INSERT INTO agy_runtime_checks (id, version, verifiedAt) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET version=excluded.version, verifiedAt=excluded.verifiedAt`)
        .run(key, new Date().toISOString())
    })
    return true
  }

  #register(resource) {
    const { key, nativeId, geminiDir, appDataDir } = identify(resource)
    if (this.#db.prepare(REMOVING).get(nativeId)) throw conflict()
    this.#db.prepare(`INSERT INTO resources VALUES (?,?,?,?,?,NULL)
      ON CONFLICT(key) DO UPDATE SET owned=max(resources.owned,excluded.owned)`)
      .run(key, nativeId, geminiDir, appDataDir, resource.owned === true ? 1 : 0)
    return key
  }

  #bind(id, resource, scope) {
    const key = this.#register(resource)
    this.#db.prepare('INSERT OR IGNORE INTO bindings VALUES (?,?,?,?)')
      .run(id, requireId(scope), requireId(resource.kind ?? 'current'), key)
  }

  // A branch can refer to a parent store before its first durable native turn.
  // Only the owner of a scope replaces all its references during session CAS.
  retain(id, resource, { scope = 'native' } = {}) {
    this.#write(() => {
      if (this.#row(id)?.body === null) throw conflict()
      this.#bind(id, resource, scope)
      this.#trackBinding(id)
    })
    this.#persistence?.changed(id)
  }

  watchPersistence(observer) {
    this.#persistence = observer
    return () => {
      if (this.#persistence !== observer) return
      this.#persistence = undefined
      if (this.#db.isOpen) this.#db.prepare('DELETE FROM session_mounts WHERE instance=?').run(this.#instance)
    }
  }

  #trackBinding(id) {
    // Invalidate any earlier stat result in the same transaction as the
    // write. Two roots writing the same id make its provenance ambiguous.
    const observed = this.#persistence?.origin(id)
    if (!observed) {
      this.#db.prepare('UPDATE session_origins SET source=NULL, artifact=NULL, serial=serial+1 WHERE id=?').run(id)
      return
    }
    this.#db.prepare(`INSERT INTO session_origins (id, source, serial, createdAt) VALUES (?,?,1,?)
      ON CONFLICT(id) DO UPDATE SET serial=serial+1, artifact=NULL,
        source=CASE WHEN source=excluded.source AND
          (createdAt IS NULL OR excluded.createdAt IS NULL OR createdAt=excluded.createdAt) THEN source END,
        createdAt=coalesce(createdAt,excluded.createdAt)`).run(id, observed.source, observed.createdAt ?? null)
  }

  // An open DSH session need not have an ACP worker (e.g. a seeded branch).
  // Separate instances in one process own distinct mounts, even for one id.
  setMounted(id, active) {
    this.#write(() => {
      if (active) {
        this.#db.prepare('INSERT OR IGNORE INTO session_mounts VALUES (?,?,?)').run(id, this.#instance, process.pid)
        this.#db.prepare('UPDATE session_origins SET serial=serial+1 WHERE id=?').run(id)
      } else {
        this.#db.prepare('DELETE FROM session_mounts WHERE id=? AND instance=?').run(id, this.#instance)
      }
    })
  }

  persistenceChecks(source, id) {
    return this.#db.prepare(`SELECT o.*, coalesce(s.revision,0) AS revision
      FROM session_origins o LEFT JOIN sessions s USING(id)
      WHERE o.source=? ${id === undefined ? '' : 'AND o.id=?'}`).all(source, ...(id === undefined ? [] : [id]))
  }

  confirmPublication({ id, source, serial }, createdAt, rootIdentity, artifact) {
    return Boolean(this.#db.prepare(`UPDATE session_origins SET createdAt=?, rootIdentity=?, artifact=?, serial=serial+1
      WHERE id=? AND source=? AND serial=? AND (createdAt IS NULL OR createdAt=?)
      AND (rootIdentity IS NULL OR rootIdentity=?)`)
      .run(createdAt, rootIdentity, artifact, id, source, serial, createdAt, rootIdentity).changes)
  }

  release(id, resource, { scope = 'native' } = {}) {
    return Boolean(this.#db.prepare('DELETE FROM bindings WHERE session=? AND scope=? AND resource=? AND kind=?')
      .run(requireId(id), scope, identify(resource).key, resource.kind ?? 'current').changes)
  }

  listResources(id, { scope } = {}) {
    const rows = this.#db.prepare(`SELECT r.*, b.kind, b.scope FROM bindings b JOIN resources r ON b.resource=r.key
      WHERE b.session=? AND (? IS NULL OR b.scope=?)`).all(requireId(id), scope ?? null, scope ?? null)
    return rows.map(row => ({ ...descriptor(row), kind: row.kind, scope: row.scope }))
  }

  // Each active handle owns an independent token. Releasing one handle cannot
  // unpin another process or the second use of the same ID in this process.
  lease(resource) {
    const token = randomUUID()
    this.#write(() => {
      const key = this.#register(resource)
      this.#db.prepare('INSERT INTO leases VALUES (?,?,?,?)').run(token, process.pid, resource.kind ?? 'active', key)
    })
    return () => this.#db.isOpen && Boolean(this.#db.prepare('DELETE FROM leases WHERE token=?').run(token).changes)
  }

  #reapExitedProcesses() {
    // A suspended or busy worker is not abandoned. Only a missing PID is proof
    // that this host process no longer owns a live lease or deletion claim.
    const pids = this.#db.prepare(`SELECT pid FROM leases UNION SELECT pid FROM session_mounts UNION SELECT collector AS pid FROM resources
      WHERE collector IS NOT NULL`).all()
    for (const { pid } of pids) {
      if (pid === process.pid || pid <= 0) continue
      try { process.kill(pid, 0) } catch (error) {
        if (error.code !== 'ESRCH') continue
        this.#db.prepare('DELETE FROM leases WHERE pid=?').run(pid)
        this.#db.prepare('DELETE FROM session_mounts WHERE pid=?').run(pid)
        this.#db.prepare('UPDATE resources SET collector=NULL WHERE collector=?').run(pid)
      }
    }
  }

  pendingResources() {
    return this.#db.prepare(`SELECT * FROM resources r WHERE r.owned=1 AND ${UNREFERENCED}`).all().map(descriptor)
  }

  /**
   * Conservatively report whether a conversation UUID is referenced anywhere in
   * this store (durable history, active session bindings, live worker leases, or
   * an in-flight collector claim). Exited worker PIDs are reaped first.
   */
  isReferenced(nativeId) {
    if (!this.#db.isOpen || typeof nativeId !== 'string' || !nativeId) return true
    this.#write(() => this.#reapExitedProcesses())
    return Boolean(this.#db.prepare(`SELECT 1 WHERE
      EXISTS (SELECT 1 FROM history WHERE nativeId=?)
      OR EXISTS (SELECT 1 FROM resources r WHERE r.nativeId=? AND (
        r.collector IS NOT NULL
        OR EXISTS (SELECT 1 FROM bindings WHERE resource=r.key)
        OR EXISTS (SELECT 1 FROM leases WHERE resource=r.key)
      ))`).get(nativeId, nativeId))
  }

  async collect(remove) {
    if (typeof remove !== 'function') throw new TypeError('Expected an AGY resource cleanup function')
    if (this.#closing) return { collected: 0, failed: 0 }
    this.#collecting++
    try { return await this.#sweep(remove) } finally {
      this.#collecting--
      if (this.#closing) this.close()
    }
  }

  async #sweep(remove) {
    const rows = this.#write(() => {
      this.#reapExitedProcesses()
      // Forget idle external stores. Never pass their paths to the file remover.
      this.#db.exec(`DELETE FROM resources AS r WHERE r.owned=0 AND ${UNREFERENCED}`)
      return this.#db.prepare(`SELECT * FROM resources r WHERE r.owned=1 AND ${UNREFERENCED}`).all()
    })
    let collected = 0, failed = 0
    for (const row of rows) {
      // Recheck all pins atomically immediately before each claim, then do the
      // slow filesystem work outside the SQLite transaction. Concurrent binds
      // and leases refuse to open a conversation during removal.
      const claim = this.#db.prepare(`UPDATE resources AS r SET collector=?
        WHERE r.key=? AND r.owned=1 AND ${UNREFERENCED}`).run(process.pid, row.key)
      if (!claim.changes) continue
      let removed = false
      try { removed = await remove(descriptor(row)) !== false } catch { /* retry on the next collection */ }
      if (removed) {
        this.#db.prepare('DELETE FROM resources WHERE key=? AND collector=?').run(row.key, process.pid)
        collected++
      } else {
        this.#db.prepare('UPDATE resources SET collector=NULL WHERE key=? AND collector=?').run(row.key, process.pid)
        failed++
      }
    }
    return { collected, failed }
  }

  close() {
    // A closing adapter cannot attest that every native worker has stopped.
    // Outstanding leases therefore survive until release or proven process exit.
    // In-flight filesystem callbacks still need to commit their claim results.
    this.#closing = true
    if (!this.#collecting && this.#db.isOpen) {
      this.#db.prepare('DELETE FROM session_mounts WHERE instance=?').run(this.#instance)
      this.#db.close()
    }
  }
}
