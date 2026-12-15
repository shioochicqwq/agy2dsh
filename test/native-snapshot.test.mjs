import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { matchesConversationCheckpoint, readConversationCheckpoint, readConversationRows, readStoreSnapshot } from '../src/acp/conversation-store.mjs'
import { transcriptDigest } from '../src/acp/reconcile.mjs'
import { fixture } from './fixtures/sqlite-seed.mjs'

test('live AGY inspection holds one read-only transaction across concurrent WAL commits', t => {
  const f = fixture(t), nativeId = f.seed(), context = { ...f.context, nativeId }
  f.withDb(nativeId, writer => {
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
    const insert = writer.prepare('INSERT INTO steps (idx) VALUES (?), (?)')
    const count = db => db.prepare('SELECT count(*) AS n FROM steps').get().n
    for (let i = 0; i < 12; i++) {
      readConversationRows(context, db => {
        assert.equal(count(db), i * 2)
        assert.throws(() => db.exec('INSERT INTO steps (idx) VALUES (1000)'), /readonly/i)
        insert.run(i * 2, i * 2 + 1)
        writer.exec('PRAGMA wal_checkpoint(PASSIVE)')
        assert.equal(count(db), i * 2)
      })
    }
    assert.equal(readConversationRows(context, count), 24)
    let copy
    const result = readStoreSnapshot(f.file(nativeId), file => {
      if (file === f.file(nativeId)) throw Object.assign(new Error('transient refusal'), { errcode: 14 })
      copy = file
      assert.equal(existsSync(file + '-wal'), false)
      assert.equal(existsSync(file + '-shm'), false)
      insert.run(24, 25)
      const db = new DatabaseSync(file, { readOnly: true })
      try {
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
        return count(db)
      } finally { db.close() }
    })
    assert.equal(result, 24)
    assert.equal(count(writer), 26)
    assert.equal(existsSync(copy), false)
  })
})

test('cold reopen checks native bytes, warm reuse checks row boundaries and identity', t => {
  const f = fixture(t), nativeId = f.seed(), ctx = { ...f.context, nativeId }
  f.withDb(nativeId, db => db.exec(`INSERT INTO steps(idx,step_type,status) VALUES(0,14,3);
    INSERT INTO gen_metadata(idx) VALUES(0); INSERT INTO executor_metadata(idx) VALUES(0)`))
  const digest = transcriptDigest([{ role: 'user', content: 'selected' }])
  const checkpoint = readConversationCheckpoint(f.cwd, nativeId, digest)
  const receipt = { checkpoint, digest, conversationId: nativeId }
  assert.ok(matchesConversationCheckpoint(ctx, receipt, true))
  assert.equal(matchesConversationCheckpoint(ctx, { ...receipt, digest: transcriptDigest([]) }, true), false)
  f.withDb(nativeId, db => db.exec('UPDATE steps SET status=7 WHERE idx=0'))
  assert.equal(matchesConversationCheckpoint(ctx, receipt, true), false)
  f.withDb(nativeId, db => db.exec('INSERT INTO steps(idx) VALUES(1)'))
  assert.equal(matchesConversationCheckpoint(ctx, receipt, false), false)
})

test('a failed SQLite snapshot cannot retry with an arbitrary collection of DB and WAL bytes', t => {
  const f = fixture(t), file = join(f.cwd, 'invalid.db')
  writeFileSync(file, Buffer.alloc(4096, 0xab), { flag: 'wx' })
  let attempts = 0
  assert.throws(() => readStoreSnapshot(file, () => {
    if (++attempts === 1) throw Object.assign(new Error('read-only WAL'), { errcode: 8 })
  }), /not a database/)
  assert.equal(attempts, 1)
  assert.equal(existsSync(file), true)
})
