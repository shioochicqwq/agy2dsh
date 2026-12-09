/**
 * Atomic JSON state persistence mapping DSH Session IDs to AGY native ACP
 * sessions, harness group/mode, permission preset, and external compactor
 * rotation lineage.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export function defaultStateFile(dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  return join(dshHome, 'agy2dsh', 'sessions.json')
}

export class AgyStateStore {
  constructor(filePath = defaultStateFile()) {
    this.filePath = filePath
    this.sessions = new Map()
    this._load()
  }

  _load() {
    if (!existsSync(this.filePath)) return
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8'))
      const rows = raw && typeof raw === 'object' && raw.sessions && typeof raw.sessions === 'object'
        ? raw.sessions
        : {}
      for (const [id, entry] of Object.entries(rows)) {
        if (!entry || typeof entry !== 'object') continue
        this.sessions.set(id, {
          ...entry,
          // Never restore transient in-flight compaction markers across restarts.
          compacting: false,
        })
      }
    } catch {
      // Corrupt or empty state file stays isolated rather than crashing DSH boot.
    }
  }

  save() {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const serialized = {}
    for (const [id, entry] of this.sessions.entries()) {
      const { compacting: _transient, ...durable } = entry
      serialized[id] = durable
    }
    const payload = JSON.stringify({ version: 1, sessions: serialized }, null, 2) + '\n'
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, this.filePath)
  }

  get(dshSessionId) {
    return this.sessions.get(dshSessionId)
  }

  set(dshSessionId, record) {
    const now = new Date().toISOString()
    const prev = this.sessions.get(dshSessionId)
    const next = {
      createdAt: prev?.createdAt ?? now,
      generation: prev?.generation ?? 1,
      previousNativeIds: prev?.previousNativeIds ?? [],
      compactions: prev?.compactions ?? [],
      ...prev,
      ...record,
      dshSessionId,
      updatedAt: now,
    }
    this.sessions.set(dshSessionId, next)
    try { this.save() } catch (error) {
      if (prev) this.sessions.set(dshSessionId, prev)
      else this.sessions.delete(dshSessionId)
      throw error
    }
    return next
  }

  delete(dshSessionId) {
    const deleted = this.sessions.delete(dshSessionId)
    if (deleted) this.save()
    return deleted
  }

  list() {
    return [...this.sessions.values()]
  }
}
