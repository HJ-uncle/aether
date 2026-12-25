import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createClient, type Client } from '@libsql/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ChangeStore } from '../index.js'

let root: string
let db: Client

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'aether-dir-change-')))
  db = createClient({ url: ':memory:' })
})

afterEach(() => {
  db.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('ChangeStore directory delete records & migration', () => {
  it('migrates legacy created_directory_changes tables without a kind column as write records', async () => {
    await db.execute(`CREATE TABLE created_directory_changes (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT, run_id TEXT,
      path TEXT NOT NULL, identity_json TEXT NOT NULL, source TEXT, command_job_id TEXT,
      requires_explicit_revert INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL
    )`)
    const dir = path.join(root, 'legacy-dir')
    fs.mkdirSync(dir)
    const stat = fs.lstatSync(dir)
    await db.execute({
      sql: `INSERT INTO created_directory_changes
        (id,tenant_id,session_id,path,identity_json,status,created_at) VALUES (?,?,?,?,?,?,?)`,
      args: ['legacy-1', 't1', 's1', dir, JSON.stringify({ path: dir, dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs }), 'pending', Date.now()],
    })

    const store = new ChangeStore(db)
    const revert = await store.revertBatch('t1', { sessionId: 's1', ids: ['legacy-1'] })
    expect(revert.reverted).toBe(1)
    expect(fs.existsSync(dir)).toBe(false)
  })

  it('records deleted empty directories, restores nested dirs parent-first on revert, and refuses conflicts', async () => {
    const parent = path.join(root, 'parent')
    const child = path.join(parent, 'child')
    fs.mkdirSync(child, { recursive: true })
    const parentStat = fs.lstatSync(parent)
    const childStat = fs.lstatSync(child)
    fs.rmdirSync(child)
    fs.rmdirSync(parent)

    const store = new ChangeStore(db)
    const [childRec, parentRec] = await store.recordDeletedDirectories('t1', { sessionId: 's1' }, [
      { path: child, dev: childStat.dev, ino: childStat.ino, birthtimeMs: childStat.birthtimeMs },
      { path: parent, dev: parentStat.dev, ino: parentStat.ino, birthtimeMs: parentStat.birthtimeMs },
    ])
    expect(childRec.kind).toBe('delete')
    expect(parentRec.kind).toBe('delete')

    const revert = await store.revertBatch('t1', { sessionId: 's1', ids: [childRec.id, parentRec.id] })
    expect(revert.reverted).toBe(2)
    expect(fs.existsSync(child)).toBe(true)

    // Conflict protection: reverting a deleted directory when a file now occupies the path must not overwrite it.
    const conflictPath = path.join(root, 'occupied')
    fs.mkdirSync(conflictPath)
    const occupiedStat = fs.lstatSync(conflictPath)
    fs.rmdirSync(conflictPath)
    const [occupiedRec] = await store.recordDeletedDirectories('t1', { sessionId: 's1' }, [
      { path: conflictPath, dev: occupiedStat.dev, ino: occupiedStat.ino, birthtimeMs: occupiedStat.birthtimeMs },
    ])
    fs.writeFileSync(conflictPath, 'user-data', 'utf8')
    const conflictRevert = await store.revertBatch('t1', { sessionId: 's1', ids: [occupiedRec.id] })
    expect(conflictRevert.conflicts).toBe(1)
    expect(fs.readFileSync(conflictPath, 'utf8')).toBe('user-data')
  })
})
