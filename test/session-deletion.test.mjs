import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as immediate } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { DSH_PINNED_VERSION, isSupportedDshVersion } from '../src/config.mjs'
import { AgyStateStore } from '../src/acp/state-store.mjs'
import { fixture } from './fixtures/sqlite-seed.mjs'

const cli = process.env.AGY2DSH_DSH_DIR
  ? resolve(process.env.AGY2DSH_DSH_DIR, 'node_modules/@deepseek-ai/dsh')
  : [process.env.DSH_INSTALL_DIR, join(homedir(), `.local/lib/dsh-runtimes/${DSH_PINNED_VERSION}/app/node_modules/@deepseek-ai/dsh`)]
      .find(dir => dir && existsSync(join(dir, 'package.json')))

// Exercise both reserved deletion and external removal of verified artifacts
// under the private fixture root. No direct calls to retire a binding.
function integration(title, verify) {
  test(title, { timeout: 15_000 }, async t => {
    if (!cli) return t.skip('Pinned DSH runtime unavailable')
    const host = createRequire(join(cli, 'package.json'))
    assert.equal(isSupportedDshVersion(host('./package.json').version), true,
      `unsupported DSH ${host('./package.json').version}`)
    const load = name => import(pathToFileURL(host.resolve(`@deepseek-ai/${name}`)).href)
    const { Context } = await load('cordis')
    const { createUserMessage } = await load('dsh-llm')
    const jsonl = await load('dsh-session-persistence-jsonl')
    await using cleanup = new AsyncDisposableStack()
    const f = fixture({ after: fn => cleanup.defer(fn) })
    const stateFile = join(f.cwd, 'bindings.json')
    t.mock.timers.enable({ apis: ['setInterval'] })
    const open = async (name = 'sessions') => {
      const root = join(f.cwd, name)
      const ctx = new Context()
      const close = () => ctx.fiber.dispose()
      cleanup.defer(close)
      await ctx.plugin((await load('dsh-session-store')).SessionStore)
      await ctx.plugin(jsonl, { root })
      await ctx.plugin((await load('dsh-session-data-persisted')).PersistedSessionDataService)
      await ctx.plugin((await load('dsh-session-projection')).SessionProjectionRegistry)
      await ctx.plugin(await import('../src/index.mjs'), { stateFile, acp: { geminiDir: f.cwd } })
      const store = ctx.get('agy2dsh').stateStore
      const persistence = ctx.sessionPersistence
      const source = JSON.stringify(['jsonl', root, persistence.compression])
      const row = id => store.persistenceChecks(source, id)[0]
      const published = id => t.waitFor(() => assert.ok(row(id)?.artifact))
      const create = async (id, { detach = true, resume = false } = {}) => {
        const data = resume ? await ctx.sessionData.open(id, { mode: 'write' })
          : await ctx.sessionData.create(id, { cwd: f.cwd, agentPreset: 'agy-native' })
        const session = ctx.sessions.prepare(data, { mode: resume ? 'restore' : 'create' })
        await data.flush()
        const leave = ctx.sessions.enter(session)
        let closed = false
        const dispose = async () => {
          if (closed) return
          closed = true
          leave()
          await data.close()
        }
        cleanup.defer(dispose)
        ctx.sessions.announce(session)
        // 0.4 RC1 sessionData.flush() can leave a blank session unpublished.
        const flush = async () => {
          session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'fixture' }] }),
            { surfaceOp: 'append' })
          await ctx.sessions.flush(session)
        }
        if (detach) {
          await flush()
          await dispose()
        }
        return { dispose, flush }
      }
      function own(id) {
        const nativeId = f.seed()
        const ref = { nativeId, geminiDir: f.cwd, owned: true }
        store.set(id, { nativeId }, { resources: [ref] })
        return { ref, file: f.file(nativeId) }
      }
      const remove = async id => {
        const { location } = await persistence.stat(id)
        assert.equal(location.kind, 'jsonl')
        assert.equal(realpathSync(location.path), location.path)
        assert.ok(location.path.startsWith(realpathSync(root) + sep))
        assert.ok(realpathSync(root).startsWith(realpathSync(f.cwd) + sep))
        const bytes = readFileSync(location.path)
        unlinkSync(location.path)
        assert.equal(await persistence.stat(id), undefined)
        return () => writeFileSync(location.path, bytes, { flag: 'wx' })
      }
      await immediate()
      return { ctx, persistence, store, source, row, root, create, own, published, remove, close }
    }
    async function sweep(...stores) {
      const completions = stores.map(store => {
        const collect = store.collect.bind(store)
        const done = Promise.withResolvers()
        store.collect = async callback => {
          store.collect = collect
          const result = await collect(callback)
          done.resolve()
          return result
        }
        return done.promise
      })
      t.mock.timers.tick(60_000)
      await Promise.all(completions)
      await immediate()
    }
    await verify({ t, open, sweep, jsonl, stateFile, ...f })
  })
}

integration('workspace deletion checks physical evidence before releasing a detached binding', async ({ open, t }) => {
  const f = await open()
  const id = 'reserved'
  await f.create(id)
  const { file } = f.own(id)
  await f.published(id)
  const notify = () => f.ctx.parallel('workspace/session-deleted', { sessionIds: [id] })
  await notify()
  await immediate()
  assert.ok(f.store.get(id))
  assert.ok(existsSync(file))
  const reservation = await f.persistence.reserveDeletion(id)
  try { await reservation.delete() } finally { await reservation.release() }
  await notify()
  await t.waitFor(() => assert.equal(existsSync(file), false))
  assert.equal(f.store.get(id), undefined)
})

integration('0.4 RC1 detach preserves history, idle JSONL deletion releases a branch with no state row last', async ({ open, sweep }) => {
  const f = await open()
  const session = await f.create('parent', { detach: false })
  const { ref, file } = f.own('parent')
  await session.flush()
  await session.dispose()
  await f.create('history')
  await f.create('branch')
  f.store.retain('history', { ...ref, kind: 'history' }, { scope: 'history' })
  f.store.retain('branch', { ...ref, kind: 'fork' }, { scope: 'branch' })
  await Promise.all(['parent', 'history', 'branch'].map(f.published))
  assert.equal(f.store.count(), 1)
  await sweep(f.store)
  assert.ok(f.store.get('parent'))
  await f.remove('parent')
  await sweep(f.store)
  assert.equal(f.store.get('parent'), undefined)
  assert.ok(existsSync(file))
  await f.remove('history')
  await sweep(f.store)
  assert.deepEqual(f.store.listResources('history'), [])
  assert.ok(existsSync(file))
  await f.remove('branch')
  await sweep(f.store)
  assert.deepEqual(f.store.listResources('branch'), [])
  assert.equal(existsSync(file), false)
  assert.throws(() => f.store.retain('branch', ref), { code: 'AGY_STATE_CONFLICT' })
})

integration('automatic deletion waits for the last checkpoint, independent lease and native task', async ({ open, sweep, cwd }) => {
  const a = await open(), b = await open()
  await a.create('main')
  await b.create('checkpoint')
  const { ref, file } = a.own('main')
  b.store.retain('checkpoint', { ...ref, kind: 'checkpoint' })
  await Promise.all([a.published('main'), b.published('checkpoint')])
  await a.remove('main')
  await sweep(a.store, b.store)
  assert.equal(a.store.get('main'), undefined)
  assert.ok(existsSync(file))
  const release = b.store.lease(ref)
  await b.remove('checkpoint')
  await sweep(a.store, b.store)
  assert.deepEqual(a.store.listResources('checkpoint'), [])
  assert.ok(existsSync(file))
  const dir = join(cwd, 'antigravity-cli', 'brain', ref.nativeId, '.system_generated', 'tasks')
  mkdirSync(dir, { recursive: true })
  const task = join(dir, 'fixture.json')
  writeFileSync(task, JSON.stringify({ status: 'running' }))
  release()
  // Both observers run on each tick. Either can be the one to win the claim.
  await sweep(a.store, b.store)
  assert.ok(existsSync(file))
  writeFileSync(task, JSON.stringify({ status: 'completed' }))
  await sweep(a.store, b.store)
  assert.equal(existsSync(file), false)
})

integration('pending JSONL and never-published bindings survive another instance and a whole idle sweep', async ({ open, sweep }) => {
  const a = await open(), b = await open()
  await a.create('materialize-root')
  const live = await a.create('pending', { detach: false })
  const blank = await a.create('blank', { detach: false })
  const pending = a.own('pending'), absent = a.own('absent'), closedBlank = a.own('blank')
  await blank.dispose()
  assert.equal(await a.persistence.stat('blank'), undefined)
  assert.equal((await a.persistence.stat('pending')).location, undefined)
  assert.equal(await b.persistence.stat('pending'), undefined)
  await sweep(a.store, b.store)
  for (const id of ['pending', 'absent', 'blank']) {
    assert.equal(a.row(id).artifact, null)
    assert.ok(b.store.get(id))
  }
  await live.flush()
  await live.dispose()
  await a.published('pending')
  const reopened = await b.create('pending', { resume: true, detach: false })
  await a.remove('pending')
  await sweep(a.store, b.store)
  assert.ok(existsSync(pending.file))
  assert.ok(a.store.get('pending'))
  await reopened.dispose()
  await sweep(a.store, b.store)
  assert.equal(existsSync(pending.file), false)
  assert.ok(existsSync(closedBlank.file))
  assert.ok(existsSync(absent.file))
})

integration('upgrading v1 cannot authorize old bindings by guessing their persistence profile', async ({ stateFile, seed, cwd, file, open, sweep }) => {
  const nativeId = seed()
  const legacy = new AgyStateStore(stateFile)
  legacy.set('legacy', { nativeId }, { resources: [{ nativeId, geminiDir: cwd, owned: true }] })
  legacy.close()
  assert.equal(realpathSync(legacy.databasePath), join(realpathSync(cwd), 'bindings.json.sqlite'))
  const db = new DatabaseSync(legacy.databasePath)
  try {
    db.exec('DROP TABLE session_origins; DROP TABLE session_mounts; PRAGMA user_version=1')
  } finally { db.close() }
  const a = await open()
  assert.equal(a.store.get('legacy').revision, 1)
  await a.create('legacy')
  await sweep(a.store)
  assert.equal(a.row('legacy'), undefined)
  a.store.set('legacy', { generation: 2 }, { expectedRevision: 1 })
  await a.published('legacy')
  await a.remove('legacy')
  await sweep(a.store)
  assert.equal(existsSync(file(nativeId)), false)
})

integration('two persistence roots writing one id make automatic deletion ambiguous', async ({ open, sweep }) => {
  const a = await open(), b = await open('other')
  await a.create('alias')
  await b.create('alias')
  const { ref, file } = a.own('alias')
  await a.published('alias')
  b.store.retain('alias', { ...ref, kind: 'fork' }, { scope: 'branch' })
  assert.equal(a.row('alias'), undefined)
  assert.equal(b.row('alias'), undefined)
  await a.remove('alias')
  await b.remove('alias')
  await sweep(a.store, b.store)
  assert.equal(b.store.listResources('alias').length, 2)
  assert.ok(existsSync(file))
})

integration('evidence survives restart but cannot follow a changed profile or a replaced root', async ({ t, open, sweep }) => {
  const a = await open()
  await a.create('original')
  const { file } = a.own('original')
  await a.published('original')
  await a.remove('original')
  await a.close()
  const b = await open('other')
  await b.create('another')
  await sweep(b.store)
  assert.equal(b.row('original'), undefined)
  assert.ok(b.store.get('original'))
  assert.ok(existsSync(file))
  const moved = a.root + '-old'
  assert.equal(realpathSync(a.root), a.root)
  assert.equal(existsSync(moved), false)
  renameSync(a.root, moved)
  mkdirSync(a.root)
  const c = await open()
  await sweep(c.store)
  assert.ok(c.store.get('original'))
  assert.ok(existsSync(file))
  await c.close()
  assert.equal(realpathSync(a.root), a.root)
  assert.equal(realpathSync(moved), moved)
  assert.equal(existsSync(a.root + '-empty'), false)
  renameSync(a.root, a.root + '-empty')
  renameSync(moved, a.root)
  const restored = await open()
  await t.waitFor(() => assert.equal(existsSync(file), false))
  assert.equal(restored.store.get('original'), undefined)
})

integration('late JSONL misses cannot retire a concurrent CAS writer or newly retained history', async ({ t, open, sweep, jsonl }) => {
  const f = await open()
  const files = new Map()
  for (const id of ['writer', 'history', 'reappeared', 'io-error', 'new-handle']) {
    await f.create(id)
    const { ref, file } = f.own(id)
    await f.published(id)
    files.set(id, { ref, file, restore: await f.remove(id) })
  }
  const original = jsonl.JsonlSessionPersistence.prototype.hasStoredJsonl
  const visited = new Set()
  let pending
  const intercept = t.mock.method(jsonl.JsonlSessionPersistence.prototype, 'hasStoredJsonl', async function (id) {
    const result = await original.call(this, id)
    if (!files.has(id) || visited.has(id)) return result
    visited.add(id)
    if (id === 'writer') f.store.set(id, { generation: 2 }, { expectedRevision: 1 })
    if (id === 'history') f.store.retain(id, { ...files.get(id).ref, kind: 'history' }, { scope: 'history' })
    if (id === 'reappeared') files.get(id).restore()
    if (id === 'io-error') throw new Error('storage unavailable')
    if (id === 'new-handle') pending = await f.persistence.create({ id, version: 4, createdAt: Date.now(), isSeeded: false })
    return result
  })
  await sweep(f.store)
  intercept.mock.restore()
  assert.equal(visited.size, 5)
  assert.equal((await f.persistence.stat('new-handle')).location, undefined)
  await pending.close()
  for (const [id, { file }] of files) {
    assert.ok(f.store.get(id))
    assert.ok(existsSync(file))
  }
  assert.equal(f.row('writer').artifact, null)
  assert.equal(f.store.get('writer').revision, 2)
  assert.equal(f.row('history').artifact, null)
  assert.equal(f.store.listResources('history').length, 2)
  await sweep(f.store)
  assert.equal(f.store.get('io-error'), undefined)
  assert.ok(f.store.get('reappeared'))
  assert.ok(f.store.get('history'))
  assert.ok(f.store.get('writer'))
})
