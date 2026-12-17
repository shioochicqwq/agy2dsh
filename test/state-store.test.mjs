import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { AgyStateStore } from '../src/acp/state-store.mjs'

const conflict = { code: 'AGY_STATE_CONFLICT' }
const source = new URL('../src/acp/state-store.mjs', import.meta.url).href
const run = promisify(execFile)

function fixture(t, legacy) {
  const root = mkdtempSync(join(tmpdir(), 'agy-state-test-'))
  const path = join(root, 'sessions.json')
  if (legacy !== undefined) writeFileSync(path, legacy)
  const stores = []
  t.after(() => {
    for (const store of stores) store.close()
    assert.equal(dirname(resolve(root)), resolve(tmpdir()))
    assert.ok(root.startsWith(join(tmpdir(), 'agy-state-test-')))
    rmSync(root, { recursive: true, force: true })
  })
  const args = script => ['--input-type=module', '--eval', `
    import { AgyStateStore } from ${JSON.stringify(source)}
    const store = new AgyStateStore(${JSON.stringify(path)})
    ${script}
  `]
  return {
    path,
    open() {
      const store = new AgyStateStore(path)
      stores.push(store)
      return store
    },
    child: script => run(process.execPath, args(script), { timeout: 15_000 }),
    spawn: script => spawn(process.execPath, args(script), { timeout: 15_000 }),
    resource: (nativeId, kind = 'current') => ({ nativeId, kind, geminiDir: root, owned: true }),
  }
}

test('one-time migration preserves JSON bytes, old bindings and all legacy replay points', async t => {
  const legacy = JSON.stringify({ version: 1, sessions: { old: {
    nativeId: 'current', generation: 12, compacting: true, previousNativeIds: ['previous', { nativeId: 'earlier' }],
    nativeCheckpoint: { conversationId: 'checkpoint' }, nativeImport: { conversationId: 'import' },
    bridgeImport: { conversationId: 'bridge' }, nativeFork: { nativeId: 'fork' }, binding: { provider: 'test' },
  } } }, null, 2)
  const { open, resource, path } = fixture(t, legacy)
  const store = open()
  assert.equal(store.migration, 'imported')
  if (process.platform !== 'win32') assert.equal(statSync(store.databasePath).mode & 0o077, 0)
  const saved = store.get('old')
  assert.equal(saved.compacting, false)
  assert.equal(saved.generation, 12)
  assert.equal(saved.revision, 1)
  assert.deepEqual(saved.binding, { provider: 'test' })
  assert.deepEqual(store.listResources('old'), [], 'no deletion authority inferred from bare IDs')
  const ids = ['current', 'previous', 'earlier', 'checkpoint', 'import', 'bridge', 'fork']
  for (const id of ids) store.lease(resource(id))()
  assert.deepEqual(store.pendingResources(), [])
  store.set('old', { generation: 13 })
  store.close()
  const next = open()
  assert.equal(next.get('old').generation, 13)
  assert.equal(next.delete('old'), true)
  assert.equal(open().get('old'), undefined, 'a tombstone survives the old JSON and a restart')
  assert.equal(readFileSync(path, 'utf8'), legacy)
  const removed = []
  await next.collect(r => removed.push(r.nativeId))
  assert.deepEqual(removed.sort(), ids.sort())
})

test('malformed legacy input is reported and retained byte-for-byte while new writes use SQLite', t => {
  const legacy = Buffer.from('{"version":1,"sessions":{"incomplete":"not public')
  const { open, path } = fixture(t, legacy)
  const warnings = t.mock.method(process, 'emitWarning', () => {})
  const store = open()
  assert.equal(store.migration, 'invalid')
  assert.equal(warnings.mock.calls[0].arguments[1].code, 'AGY_STATE_MIGRATION')
  assert.doesNotMatch(warnings.mock.calls[0].arguments[0], /not public/)
  store.set('new', { nativeId: 'id' })
  assert.equal(open().get('new').nativeId, 'id')
  assert.deepEqual(readFileSync(path), legacy)
})

test('migration isolates invalid rows and refuses to replace a damaged SQLite database', t => {
  const legacy = JSON.stringify({ sessions: { valid: { nativeId: 'keep' }, bad: null, wrong: { dshSessionId: 'other' } } })
  const { open, path } = fixture(t, legacy)
  t.mock.method(process, 'emitWarning', () => {})
  const store = open()
  assert.equal(store.migration, 'partial')
  assert.deepEqual(store.list().map(s => s.nativeId), ['keep'])
  store.close()
  const damaged = 'damaged state DB'
  writeFileSync(store.databasePath, damaged)
  assert.throws(open, /not a database/)
  assert.equal(readFileSync(store.databasePath, 'utf8'), damaged)
  assert.equal(readFileSync(path, 'utf8'), legacy)
})

test('simultaneous processes import once, preserve disjoint sessions and elect one CAS writer', async t => {
  const { open, child } = fixture(t, JSON.stringify({ version: 1, sessions: { shared: { generation: 1 } } }))
  const replies = await Promise.all(['desktop', 'web', 'other'].map(name => child(`
    for (let i=0; i<20; i++) store.set('${name}-'+i, { generation: i + 1 })
    try {
      store.set('shared', { generation: 2, writer: '${name}' }, { expectedRevision: 1 })
      console.log('won')
    } catch (error) { console.log(error.code) }
    store.close()
  `)))
  assert.deepEqual(replies.map(r => r.stdout.trim()).sort(), ['AGY_STATE_CONFLICT', 'AGY_STATE_CONFLICT', 'won'])
  const store = open()
  assert.equal(store.count(), 61)
  assert.equal(store.list().length, 61)
  for (const name of ['desktop', 'web', 'other']) assert.equal(store.get(`${name}-19`).generation, 20)
  assert.equal(store.get('shared').revision, 2)
})

test('blind updates, stale snapshots, diagnostic rereads and delete ABA cannot replace a newer binding', t => {
  const { open, resource } = fixture(t)
  const a = open(), b = open(), blind = open()
  const first = a.set('a', { nativeId: 'one' })
  b.set('b', { nativeId: 'two' })
  const stale = b.get('a')
  assert.throws(() => blind.set('a', { generation: 0 }), conflict)
  const current = a.set('a', { generation: 3 }, { expectedRevision: first.revision })
  assert.equal(b.get('a').generation, 3)
  assert.throws(() => b.set('a', { nativeId: 'stale' }), conflict)
  assert.throws(() => b.delete('a'), conflict)
  assert.throws(() => a.set('a', stale), conflict)
  assert.throws(() => a.set('a', { nativeId: 'stale' }, { expectedRevision: stale.revision }), conflict)
  b.set('b', { generation: 4 })
  assert.deepEqual(open().get('a'), current)
  assert.equal(a.get('b').generation, 4)
  const updated = b.set('a', { nativeId: 'updated' }, { expectedRevision: current.revision })
  assert.throws(() => a.delete('a', { expectedRevision: current.revision }), conflict)
  b.delete('a', { expectedRevision: updated.revision })
  assert.equal(a.get('a'), undefined)
  assert.throws(() => a.set('a', current), conflict)
  assert.throws(() => a.set('a', {}, { expectedRevision: 0 }), conflict)
  assert.throws(() => open().retain('a', resource('late')), conflict)
  assert.equal(open().count(), 1)
})

test('commit failure and process exit roll back a binding together with its resources', async t => {
  const { open, resource, child } = fixture(t)
  const store = open(), observer = open()
  const old = store.set('a', { nativeId: 'original' }, { resources: [resource('original')] })
  const commit = store.save.bind(store)
  store.save = () => {
    assert.equal(store.get('a').nativeId, 'candidate')
    assert.deepEqual(observer.get('a'), old)
    throw new Error('simulated commit failure')
  }
  assert.throws(() => store.set('a', { nativeId: 'candidate' }, { resources: [resource('candidate')] }), /simulated commit failure/)
  store.save = commit
  assert.deepEqual(store.get('a'), old)
  await child(`
    store.save = () => process.exit(0)
    store.set('a', { nativeId: 'crash' }, { expectedRevision: 1, resources: [${JSON.stringify(resource('crash'))}] })
    process.exit(1)
  `)
  const reopened = open()
  assert.deepEqual(reopened.get('a'), old)
  assert.deepEqual(reopened.listResources('a').map(r => r.nativeId), ['original'])
  assert.deepEqual(reopened.pendingResources(), [])
  assert.equal(store.set('a', { generation: 2 }).revision, 2)
})

test('publishing a Bridge checkpoint and retiring its import share one revision and rollback boundary', t => {
  const { open, resource } = fixture(t)
  const a = open(), b = open()
  const initial = a.set('main', { bridgeImport: { conversationId: 'pending' } }, {
    scope: 'bridge', resources: [resource('pending', 'candidate')], retainHistory: [resource('old', 'checkpoint')],
  })
  const publish = (store, revision, id) => store.set('main', { bridgeImport: null }, {
    expectedRevision: revision, scope: 'bridge', resources: [], retainHistory: [resource(id, 'checkpoint')],
  })
  const history = () => b.listResources('main', { scope: 'history' }).map(r => r.nativeId).sort()
  const commit = a.save.bind(a)
  a.save = () => {
    assert.equal(a.get('main').bridgeImport, null)
    assert.equal(a.listResources('main', { scope: 'history' }).length, 2)
    assert.deepEqual(b.get('main'), initial)
    assert.deepEqual(history(), ['old'])
    throw Error('failed commit')
  }
  assert.throws(() => publish(a, initial.revision, 'pending'), /failed commit/)
  a.save = commit
  assert.deepEqual(a.get('main'), initial)
  assert.deepEqual(history(), ['old'])
  const saved = publish(a, initial.revision, 'pending')
  assert.equal(saved.revision, initial.revision + 1)
  assert.deepEqual(b.listResources('main', { scope: 'bridge' }), [])
  assert.equal(b.get('main').bridgeImport, null)
  assert.throws(() => publish(b, initial.revision, 'stale'), conflict)
  assert.deepEqual(history(), ['old', 'pending'])
  assert.deepEqual(b.pendingResources(), [])
  assert.equal(publish(b, saved.revision, 'ordinary').revision, saved.revision + 1)
  assert.deepEqual(history(), ['old', 'ordinary', 'pending'])
})

test('active handles, checkpoints, replay history and forks pin only their owned stores across restarts', async t => {
  const { open, resource } = fixture(t)
  const owner = open(), other = open()
  const main = resource('main'), checkpoint = resource('cp', 'checkpoint'), fork = resource('fork', 'fork')
  const bridge = resource('bridge', 'bridge'), external = { ...resource('external'), owned: false }
  const saved = owner.set('parent', { nativeId: 'main' }, { resources: [main, checkpoint, external] })
  owner.set('parent', { bridgeImport: { conversationId: 'bridge' } },
    { scope: 'bridge', resources: [bridge], expectedRevision: saved.revision })
  other.retain('branch', { ...checkpoint, owned: false }, { scope: 'history' })
  other.retain('branch', fork, { scope: 'history' })
  assert.equal(other.get('branch'), undefined, 'a branch pin can precede the first persisted turn')
  const releaseA = other.lease({ ...main, owned: false }), releaseB = owner.lease(main)
  assert.equal(owner.get('parent').revision, 2)
  assert.deepEqual(other.listResources('parent', { scope: 'bridge' }).map(r => r.nativeId), ['bridge'])
  assert.equal(other.listResources('parent', { scope: 'native' }).length, 3)
  owner.delete('parent')
  assert.equal(releaseB(), true)
  assert.equal(releaseB(), false)
  owner.close()
  const next = open()
  const removed = []
  const sweep = () => next.collect(r => removed.push(r.nativeId))
  assert.deepEqual(await sweep(), { collected: 1, failed: 0 })
  assert.deepEqual(removed, ['bridge'])
  releaseA()
  assert.equal(other.release('branch', fork, { scope: 'history' }), true)
  await sweep()
  assert.deepEqual(removed.sort(), ['bridge', 'fork', 'main'])
  assert.equal(other.delete('branch'), true)
  await sweep()
  assert.deepEqual(removed.sort(), ['bridge', 'cp', 'fork', 'main'])
})

test('a UUID replayed by a branch or active worker pins the original store across profile changes', async t => {
  const { open, resource } = fixture(t)
  const original = resource('dcbe4123-711f-4ce2-b9d7-5777adb47504')
  const alias = { ...original, geminiDir: join(original.geminiDir, 'new-profile'),
    nativeId: original.nativeId.toUpperCase(), owned: false, kind: 'checkpoint' }
  const a = open(), b = open()
  a.lease(original)()
  b.retain('seeded-branch', alias, { scope: 'history' })
  assert.deepEqual(a.pendingResources(), [])
  const release = b.lease(alias)
  b.delete('seeded-branch')
  assert.deepEqual(await a.collect(() => {}), { collected: 0, failed: 0 })
  release()
  const gate = Promise.withResolvers()
  const removed = []
  const sweeping = a.collect(r => { removed.push(r); return gate.promise })
  assert.throws(() => b.lease(alias), conflict)
  assert.throws(() => b.retain('other', alias), conflict)
  gate.resolve()
  assert.deepEqual(await sweeping, { collected: 1, failed: 0 })
  assert.deepEqual(removed, [{ nativeId: original.nativeId, geminiDir: original.geminiDir,
    appDataDir: 'antigravity-cli', owned: true }])
})

test('collection rejects concurrent opens, rechecks later pins and retries failed deletions', async t => {
  const { open, resource } = fixture(t)
  const owner = open(), other = open()
  const failed = resource('failed', 'candidate')
  owner.lease(failed)()
  const gate = Promise.withResolvers()
  const collection = owner.collect(async () => { await gate.promise; throw Error('disk busy') })
  assert.throws(() => other.lease(failed), conflict)
  assert.throws(() => other.set('a', { nativeId: 'failed' }), conflict)
  assert.equal(other.get('a'), undefined)
  assert.deepEqual(await other.collect(() => {}), { collected: 0, failed: 0 })
  gate.resolve()
  assert.deepEqual(await collection, { collected: 0, failed: 1 })
  assert.deepEqual(await other.collect(() => false), { collected: 0, failed: 1 })
  other.lease(resource('second'))()
  const removed = []
  const result = await owner.collect(({ nativeId }) => {
    removed.push(nativeId)
    other.retain('a', resource(nativeId === 'failed' ? 'second' : 'failed'))
  })
  assert.deepEqual(result, { collected: 1, failed: 0 })
  assert.equal(removed.length, 1)
  assert.deepEqual(owner.pendingResources(), [])
  assert.notEqual(owner.listResources('a')[0].nativeId, removed[0])
})

test('an active process pins its candidate until it exits even after closing its database', async t => {
  const { open, resource, spawn } = fixture(t)
  const store = open()
  const proc = spawn(`
    store.lease(${JSON.stringify(resource('orphan', 'candidate'))})
    store.close()
    process.stdout.write('ready')
    process.stdin.resume()
  `)
  const exit = once(proc, 'exit')
  try {
    const ready = await Promise.race([once(proc.stdout, 'data'), exit])
    assert.equal(String(ready[0]), 'ready')
    assert.deepEqual(await store.collect(() => {}), { collected: 0, failed: 0 })
  } finally { proc.stdin.end() }
  assert.equal((await exit)[0], 0)
  const removed = []
  assert.deepEqual(await store.collect(r => removed.push(r.nativeId)), { collected: 1, failed: 0 })
  assert.deepEqual(removed, ['orphan'])
})

test('closing a store during removal finishes the claim and a killed collector can be retried', async t => {
  const { open, resource, child } = fixture(t)
  const store = open()
  store.lease(resource('candidate', 'candidate'))()
  await child(`await store.collect(() => process.exit(0)); process.exit(1)`)
  const gate = Promise.withResolvers()
  const pending = store.collect(() => gate.promise)
  store.close()
  gate.resolve()
  assert.deepEqual(await pending, { collected: 1, failed: 0 })
  assert.deepEqual(open().pendingResources(), [])
})
