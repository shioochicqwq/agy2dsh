import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { ddl, fixture, hello } from './fixtures/sqlite-seed.mjs'
import {
  assertImportSchema,
  deleteConversation,
  importConversation,
  verifyImport,
} from '../src/acp/conversation-store.mjs'
import { IMPORT_SCHEMA, isImportSchema, prepareHistory, verifyStep } from '../src/acp/native-history.mjs'
import { BRIDGE_AGENT_NAME, selfCheckAgySqlite } from '../src/acp/agy-bridge-host.mjs'
import { importNativeSession } from '../src/acp/native-import.mjs'
import { proto, replace } from '../src/acp/protobuf.mjs'
import { AgyStateStore } from '../src/acp/state-store.mjs'
import { normalizeConfig } from '../src/config.mjs'

const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] })

function writeSeedDatabase(file, { id, cwd, agent = BRIDGE_AGENT_NAME, schema = ddl }) {
  const db = new DatabaseSync(file)
  try {
    db.exec(schema)
    if (schema === ddl) {
      const trajectoryId = randomUUID()
      const uri = cwd ? pathToFileURL(cwd).href : null
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 17)').run(trajectoryId, id)
      const blob = proto(
        [1, proto([1, uri ?? pathToFileURL(process.cwd()).href])],
        [3, randomUUID()],
        [4, proto([1, agent])],
        [6, id],
        [7, uri ?? pathToFileURL(process.cwd()).href],
      )
      db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', blob)
    }
  } finally {
    db.close()
  }
}

test('assertImportSchema enforces the verified DDL whitelist and reports detailed AGY_SQLITE_SCHEMA_INCOMPATIBLE', (t) => {
  const f = fixture(t)
  const valid = f.seed('')
  f.withDb(valid, db => assertImportSchema(db, { agyVersion: '1.5.28' }))

  const wrongVersion = f.seed('')
  f.withDb(wrongVersion, db => db.exec('PRAGMA user_version=2'))
  assert.throws(() => f.withDb(wrongVersion, db => assertImportSchema(db, { agyVersion: '9.9.9' })), (err) => {
    assert.equal(err.code, 'AGY_SQLITE_SCHEMA_INCOMPATIBLE')
    assert.equal(err.stage, 'schema')
    assert.equal(err.agyVersion, '9.9.9')
    assert.equal(err.details.userVersion, 2)
    assert.match(err.details.ddlHash, /^[0-9a-f]{64}$/)
    assert.ok(err.details.differences.some((d) => d.kind === 'user_version' && d.actual === 2))
    assert.match(err.message, /agy 9\.9\.9/)
    assert.match(err.message, /user_version 2/)
    assert.match(err.message, new RegExp(err.details.ddlHash))
    return true
  })

  const badDdlFile = join(f.cwd, 'bad-ddl.db')
  const changed = ddl.replace('`status` integer NOT NULL DEFAULT 0', '`status` integer DEFAULT 0')
  assert.notEqual(changed, ddl)
  writeSeedDatabase(badDdlFile, { id: randomUUID(), cwd: f.cwd, schema: changed })
  const changedDb = new DatabaseSync(badDdlFile, { readOnly: true })
  try {
    assert.throws(() => assertImportSchema(changedDb, { agyVersion: '9.9.9' }), (err) => {
      assert.equal(err.code, 'AGY_SQLITE_SCHEMA_INCOMPATIBLE')
      assert.ok(err.details.differences.some((d) => d.kind === 'notnull' && d.table === 'steps' && d.column === 'status'))
      assert.match(err.message, /steps\.status/)
      assert.match(err.message, /agy 9\.9\.9/)
      return true
    })
  } finally {
    changedDb.close()
  }

  const withTrigger = f.seed('')
  f.withDb(withTrigger, db => db.exec('CREATE TRIGGER evil AFTER INSERT ON steps BEGIN SELECT 1; END'))
  assert.throws(() => f.withDb(withTrigger, db => assertImportSchema(db, { agyVersion: '1.5.28' })), (err) => {
    assert.equal(err.code, 'AGY_SQLITE_SCHEMA_INCOMPATIBLE')
    assert.ok(err.details.differences.some((d) => d.kind === 'trigger' && d.trigger === 'evil' && d.table === 'steps'))
    assert.match(err.message, /trigger evil on steps/)
    return true
  })

  const withTable = f.seed('')
  f.withDb(withTable, db => db.exec('CREATE TABLE evil_table (x INTEGER)'))
  assert.throws(() => f.withDb(withTable, db => assertImportSchema(db, { agyVersion: '1.5.28' })), (err) => {
    assert.equal(err.code, 'AGY_SQLITE_SCHEMA_INCOMPATIBLE')
    assert.ok(err.details.differences.some((d) => d.kind === 'table' && d.table === 'evil_table'))
    assert.match(err.message, /table evil_table/)
    return true
  })
})

test('semantic import schema receipts remain compatible with legacy .checkpoints schema strings', async (t) => {
  const f = fixture(t)
  const history = await prepareHistory([user('hello'), { role: 'assistant', content: 'ack' }])
  const seedId = f.seed('')
  const receipt = importConversation({ ...f.context, agyVersion: '1.6.0' }, history, seedId)
  assert.equal(receipt.schema, IMPORT_SCHEMA)
  assert.equal(isImportSchema('agy-1.5.28/steps-2'), true)
  assert.equal(isImportSchema('unknown/schema'), false)
  assert.deepEqual(verifyImport({ ...f.context, agyVersion: '1.6.0' }, receipt, history.digest), receipt)

  const sidecar = `${f.file(receipt.conversationId)}.checkpoints`
  const recorded = JSON.parse(readFileSync(sidecar, 'utf8').split('\n')[0])
  recorded.schema = 'agy-1.5.28/steps-2'
  writeFileSync(sidecar, JSON.stringify(recorded) + '\n')
  const legacyReceipt = { ...receipt, schema: 'agy-1.5.28/steps-2' }
  const verified = verifyImport({ ...f.context, agyVersion: '1.6.0' }, legacyReceipt, history.digest)
  assert.equal(verified.schema, IMPORT_SCHEMA)
  assert.deepEqual(verified, receipt)
  assert.throws(
    () => verifyImport({ ...f.context, agyVersion: '1.6.0' }, { ...receipt, schema: 'bogus/schema' }, history.digest),
    /mismatch/,
  )
})

test('verifyWorkspace and protobuf read/write verification failures raise AGY_SQLITE_PROTOBUF_INCOMPATIBLE with version and field', async (t) => {
  const f = fixture(t)
  const history = await prepareHistory([user('hello'), { role: 'assistant', content: 'ok' }])
  const brokenSeed = f.seed('')
  f.withDb(brokenSeed, db => db.prepare('UPDATE trajectory_metadata_blob SET data=?').run(Buffer.from([0xff])))
  assert.throws(
    () => importConversation({ ...f.context, agyVersion: '9.9.9' }, history, brokenSeed),
    (err) => {
      assert.equal(err.code, 'AGY_SQLITE_PROTOBUF_INCOMPATIBLE')
      assert.equal(err.stage, 'protobuf')
      assert.equal(err.agyVersion, '9.9.9')
      assert.match(err.field, /trajectory_metadata_blob/)
      assert.match(err.message, /agy 9\.9\.9/)
      assert.match(err.message, /field trajectory_metadata_blob/)
      assert.equal(err.details.stage, 'protobuf')
      assert.equal(err.details.agyVersion, '9.9.9')
      return true
    },
  )

  const seedId = f.seed('')
  const receipt = importConversation({ ...f.context, agyVersion: '9.9.9' }, history, seedId)
  f.withDb(receipt.conversationId, db => {
    const row = db.prepare('SELECT * FROM steps WHERE idx=1').get()
    const payload = replace(row.step_payload, [20, 1], 'cut')
    assert.throws(
      () => verifyStep({ ...row, step_payload: payload }, history.steps[1], 1, receipt.trajectoryId, receipt.conversationId,
        pathToFileURL(f.cwd).href, { agyVersion: '9.9.9' }),
      (err) => {
        assert.equal(err.code, 'AGY_SQLITE_PROTOBUF_INCOMPATIBLE')
        assert.equal(err.stage, 'protobuf')
        assert.equal(err.agyVersion, '9.9.9')
        assert.match(err.field, /step_payload/)
        assert.match(err.message, /assistant text/)
        return true
      },
    )
  })
})

test('AgyStateStore migrates v4 imported_sources, removes adoptedNativeId and persists the verified AGY version', (t) => {
  const f = fixture(t)
  const stateFile = join(f.cwd, 'legacy-v4', 'sessions.json')
  mkdirSync(join(f.cwd, 'legacy-v4'), { recursive: true })
  const dbPath = `${stateFile}.sqlite`
  const legacy = new DatabaseSync(dbPath)
  legacy.exec(`
    CREATE TABLE metadata (migration TEXT NOT NULL);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT);
    CREATE TABLE resources (key TEXT PRIMARY KEY, nativeId TEXT NOT NULL COLLATE NOCASE, geminiDir TEXT NOT NULL, appDataDir TEXT NOT NULL, owned INTEGER NOT NULL, collector INTEGER);
    CREATE TABLE bindings (session TEXT NOT NULL, scope TEXT NOT NULL, kind TEXT NOT NULL, resource TEXT NOT NULL REFERENCES resources(key), PRIMARY KEY(session, scope, kind, resource));
    CREATE TABLE history (session TEXT NOT NULL, nativeId TEXT NOT NULL COLLATE NOCASE, PRIMARY KEY(session, nativeId));
    CREATE TABLE leases (token TEXT PRIMARY KEY, pid INTEGER NOT NULL, kind TEXT NOT NULL, resource TEXT NOT NULL REFERENCES resources(key));
    CREATE TABLE session_origins (id TEXT PRIMARY KEY, source TEXT, serial INTEGER NOT NULL, createdAt INTEGER, rootIdentity TEXT, artifact TEXT);
    CREATE TABLE session_mounts (id TEXT NOT NULL, instance TEXT NOT NULL, pid INTEGER NOT NULL, PRIMARY KEY(id, instance));
    CREATE TABLE model_limits (model TEXT PRIMARY KEY, localMaxContextTokens INTEGER NOT NULL, updatedAt TEXT NOT NULL);
    CREATE TABLE imported_sources (
      sourceNativeId TEXT PRIMARY KEY COLLATE NOCASE,
      dshSessionId TEXT NOT NULL,
      adoptedNativeId TEXT NOT NULL COLLATE NOCASE,
      presetId TEXT NOT NULL,
      importedAt TEXT NOT NULL
    );
    CREATE INDEX by_imported_session ON imported_sources(dshSessionId);
    INSERT INTO metadata VALUES ('absent');
    INSERT INTO imported_sources VALUES ('src-id', 'ses-id', 'adopted-id', 'standard', '2026-01-01T00:00:00.000Z');
    PRAGMA application_id = ${0x41475932};
    PRAGMA user_version = 4;
  `)
  legacy.close()

  const store = new AgyStateStore(stateFile)
  t.after(() => store.close())
  assert.equal(store.getVerifiedAgyVersion(), undefined)
  const imported = store.getImportedSource('src-id')
  assert.deepEqual(imported, {
    sourceNativeId: 'src-id', dshSessionId: 'ses-id', presetId: 'standard', importedAt: '2026-01-01T00:00:00.000Z',
  })
  assert.equal('adoptedNativeId' in imported, false)
  assert.equal(store.setVerifiedAgyVersion('1.5.28'), true)
  assert.equal(store.getVerifiedAgyVersion(), '1.5.28')
  store.close()
  const reopened = new AgyStateStore(stateFile)
  t.after(() => reopened.close())
  assert.equal(reopened.getVerifiedAgyVersion(), '1.5.28')
  const raw = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 5)
  } finally { raw.close() }
})

test('selfCheckAgySqlite validates a fresh seed session, deletes it immediately, and reports incompatible schemas', async (t) => {
  const f = fixture(t)
  let createdId
  let seedCwd
  const connect = ({ cwd }) => ({
    request: async (method, params) => {
      if (method === 'initialize') return hello
      if (method === 'session/new') {
        seedCwd = cwd
        createdId = randomUUID()
        writeSeedDatabase(f.file(createdId), { id: createdId, cwd, agent: BRIDGE_AGENT_NAME })
        mkdirSync(join(f.cwd, 'brain', createdId), { recursive: true })
        return { sessionId: createdId }
      }
      if (method === 'session/close') return {}
      throw new Error(`unexpected ${method} ${JSON.stringify(params)}`)
    },
    shutdown: async () => {},
    close: () => {},
    finished: Promise.resolve(),
  })
  const result = await selfCheckAgySqlite({
    executable: '/fake/agy',
    agyVersion: '1.5.28',
    geminiDir: f.cwd,
    connect,
  })
  assert.equal(result.version, '1.5.28')
  assert.equal(createdId, result.sessionId)
  assert.equal(existsSync(f.file(createdId)), false, 'seed conversation store must be deleted')
  assert.equal(existsSync(result.cwd), false, 'temporary seed workspace must be deleted')
  assert.equal(seedCwd, result.cwd)

  let badId
  const badConnect = ({ cwd }) => ({
    request: async (method) => {
      if (method === 'initialize') return { ...hello, agentInfo: { ...hello.agentInfo, version: '1.6.0' } }
      if (method === 'session/new') {
        badId = randomUUID()
        writeSeedDatabase(f.file(badId), { id: badId, cwd, schema: 'CREATE TABLE foo (x INTEGER); PRAGMA user_version = 99;' })
        return { sessionId: badId }
      }
      if (method === 'session/close') return {}
      throw new Error(`unexpected ${method}`)
    },
    shutdown: async () => {},
    close: () => {},
    finished: Promise.resolve(),
  })
  await assert.rejects(
    selfCheckAgySqlite({
      executable: '/fake/agy',
      agyVersion: '1.6.0',
      geminiDir: f.cwd,
      connect: badConnect,
    }),
    (err) => {
      assert.equal(err.code, 'AGY_SQLITE_SCHEMA_INCOMPATIBLE')
      assert.equal(err.stage, 'schema')
      assert.equal(err.agyVersion, '1.6.0')
      assert.equal(err.details.userVersion, 99)
      assert.match(err.message, /agy 1\.6\.0/)
      return true
    },
  )
  assert.equal(existsSync(f.file(badId)), false, 'incompatible seed conversation store must still be deleted')
})

test('selfCheckAgySqlite never closes or deletes an existing conversation returned as a seed', async t => {
  const f = fixture(t)
  const sessionId = f.seed(BRIDGE_AGENT_NAME)
  const methods = []
  const deletes = []
  await assert.rejects(selfCheckAgySqlite({
    executable: '/fake/agy', geminiDir: f.cwd, agyVersion: '1.6.0',
    connect: () => ({
      async request(method) {
        methods.push(method)
        if (method === 'initialize') return hello
        return { sessionId }
      },
      async shutdown() {},
    }),
    async deleteStore(...args) { deletes.push(args) },
  }), { code: 'AGY_SQLITE_CHECK_FAILED' })
  assert.deepEqual(methods, ['initialize', 'session/new'])
  assert.deepEqual(deletes, [])
  assert.ok(existsSync(f.file(sessionId)))
})

test('native import reports corrupted source protobuf as AGY_SQLITE_PROTOBUF_INCOMPATIBLE with the current agy version', async (t) => {
  const f = fixture(t)
  const sourceId = f.seed('')
  f.withDb(sourceId, db => db.prepare('UPDATE trajectory_metadata_blob SET data=?').run(Buffer.from([0xff])))
  const stateFile = join(f.cwd, 'state.json')
  const store = new AgyStateStore(stateFile)
  t.after(() => store.close())
  await assert.rejects(
    () => importNativeSession({
      config: normalizeConfig({ stateFile, acp: { geminiDir: f.cwd } }),
      stateStore: store,
      sourceNativeId: sourceId,
      agyVersion: '9.9.9',
    }),
    (err) => {
      assert.equal(err.code, 'AGY_SQLITE_PROTOBUF_INCOMPATIBLE')
      assert.equal(err.stage, 'protobuf')
      assert.equal(err.agyVersion, '9.9.9')
      assert.match(err.field, /trajectory_metadata_blob/)
      assert.match(err.message, /agy 9\.9\.9/)
      return true
    },
  )
})
