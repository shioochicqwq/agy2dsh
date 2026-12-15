import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { conversationStorePath } from '../../src/acp/conversation-store.mjs'
import { proto } from '../../src/acp/protobuf.mjs'

// Exact empty DDL from session/new, AGY 1.5.28. No stored conversations.
export const ddl = [
  ...['battle_mode_infos', 'executor_metadata', 'parent_references'].map(name =>
    'CREATE TABLE `' + name + '` (`idx` integer,`data` blob,PRIMARY KEY (`idx`))'),
  'CREATE TABLE `gen_metadata` (`idx` integer,`data` blob,`size` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`))',
  'CREATE TABLE `steps` (`idx` integer,`step_type` integer NOT NULL DEFAULT 0,`status` integer NOT NULL DEFAULT 0,`has_subtrajectory` numeric NOT NULL DEFAULT false,`metadata` blob,`error_details` blob,`permissions` blob,`task_details` blob,`render_info` blob,`step_payload` blob,`step_format` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`))',
  'CREATE INDEX `idx_steps_status` ON `steps`(`status`)',
  'CREATE INDEX `idx_steps_step_type` ON `steps`(`step_type`)',
  'CREATE TABLE `trajectory_meta` (`trajectory_id` text,`cascade_id` text,`trajectory_type` integer,`source` integer,PRIMARY KEY (`trajectory_id`))',
  'CREATE TABLE `trajectory_metadata_blob` (`id` text DEFAULT "main",`data` blob,PRIMARY KEY (`id`))',
  'PRAGMA user_version=1',
].join(';')

export const hello = { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.28' },
  agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } }

export function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'agy-sqlite-test-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const context = { geminiDir: cwd, cwd, binding: { model: 'm', effort: undefined } }
  const file = id => conversationStorePath(cwd, id)
  const uri = pathToFileURL(cwd).href
  const dir = join(cwd, 'antigravity-cli', 'conversations')
  mkdirSync(dir, { recursive: true })
  function withDb(id, fn) {
    const db = new DatabaseSync(file(id))
    try { return fn(db) } finally { db.close() }
  }
  function seed(agent) {
    const id = randomUUID()
    withDb(id, db => {
      db.exec(ddl)
      db.prepare('INSERT INTO trajectory_meta VALUES(?,?,4,17)').run(randomUUID(), id)
      db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES(?)').run(proto(
        [1, proto([1, uri])], [3, randomUUID()], [4, proto([1, agent], [7, 'settings'])], [6, id], [7, uri], [88, 'opaque extension']))
    })
    return id
  }
  return { cwd, context, uri, dir, file, withDb, seed }
}
