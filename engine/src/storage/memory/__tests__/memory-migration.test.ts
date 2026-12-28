import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeMemoryDb, getMemoryDb, initMemoryDb, memoryDbUnavailable, peekMemoryDb, readyMemoryDb, resolveMemoryDbPath } from '../db.js'
import { SQLiteMemoryManager } from '../memory-manager.js'
import { MEMORY_SCHEMA } from '../schema.js'
import { getMemoryPreferences, getSessionMemorySettings } from '../settings.js'
import { seedLegacyMemoryDb } from './legacy-memory.fixture.js'

// Each test owns a fresh file below Vitest's isolated DATA_DIR, including the
// rollback exercise. Never restore a backup in place over a live database.
const root = path.dirname(process.env.DATA_DIR!)
let directory: string
let backup: string
const marker = "SELECT value,updated_at FROM memory_graph_meta WHERE key='memory_policy_schema_version'"

beforeEach(async () => {
  await closeMemoryDb()
  fs.mkdirSync(root, { recursive: true })
  directory = fs.mkdtempSync(path.join(root, 'migration-'))
  vi.stubEnv('DATA_DIR', path.join(directory, 'agent.db'))
  backup = resolveMemoryDbPath() + '.pre-policy-v1.bak'
})
afterEach(async () => {
  await closeMemoryDb()
  vi.unstubAllEnvs()
})

async function oldData() {
  const db = getMemoryDb()
  const queries = [
    'SELECT tenant_id,global_enabled,session_default_enabled,updated_at FROM memory_preferences ORDER BY tenant_id',
    'SELECT * FROM memory_session_preferences ORDER BY tenant_id,session_id',
    'SELECT * FROM memory_session_settings ORDER BY tenant_id,session_id',
    'SELECT id,tenant_id,scope,session_id,summary,detail,updated_at,embedding_json,embedding_space,hex(embedding) AS vector FROM memory_nodes ORDER BY id',
    'SELECT * FROM memory_edges ORDER BY id', 'SELECT * FROM memory_tags ORDER BY id',
    'SELECT * FROM memory_node_tags ORDER BY node_id,tag_id',
    "SELECT * FROM memory_graph_meta WHERE key='version'",
  ]
  return (await db.batch(queries, 'read')).map(result => result.rows)
}

async function seedGraph() {
  const db = getMemoryDb()
  await seedLegacyMemoryDb(db)
  // Independent of the new schema, including a graph version unrelated to policy v1.
  await db.batch([
    'CREATE TABLE memory_graph_meta (key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at INTEGER NOT NULL)',
    "INSERT INTO memory_graph_meta VALUES ('version','1.0',42)",
    `CREATE TABLE memory_edges (id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,scope TEXT NOT NULL,session_id TEXT NOT NULL,
      source_node_id TEXT, target_node_id TEXT, type TEXT, strength REAL, description TEXT, created_at INTEGER)`,
    'CREATE TABLE memory_tags (id INTEGER PRIMARY KEY,tenant_id TEXT,name TEXT,UNIQUE(tenant_id,name))',
    'CREATE TABLE memory_node_tags (node_id TEXT,tag_id INTEGER,PRIMARY KEY(node_id,tag_id))',
    "INSERT INTO memory_tags VALUES (7,'both','old-tag')",
    "INSERT INTO memory_node_tags VALUES ('private',7)",
    `INSERT INTO memory_nodes(id,tenant_id,scope,session_id,type,timestamp,summary,detail)
      VALUES ('neighbor','both','session','on','fact',400,'Related','original details')`,
    "INSERT INTO memory_edges VALUES ('e','both','session','on','private','neighbor','part_of',0.5,'old link',44)",
    "UPDATE memory_nodes SET embedding=zeroblob(6144),embedding_space='original-space' WHERE id='private'",
  ], 'write')
}

describe('memory policy v1 migration', () => {
  it('snapshots committed WAL data, preserves graph, settings and selectors, and reopens without DDL or another backup', async () => {
    await seedGraph()
    const before = await oldData()
    expect(fs.statSync(resolveMemoryDbPath() + '-wal').size).toBeGreaterThan(0)
    await initMemoryDb(MEMORY_SCHEMA)
    expect(await oldData()).toEqual(before)
    const db = getMemoryDb()
    const version = (await db.execute(marker)).rows
    expect(version).toMatchObject([{ value: '1' }])
    expect((await db.execute('SELECT DISTINCT origin,revision FROM memory_nodes')).rows).toEqual([{ origin: 'legacy', revision: 1 }])
    expect((await db.execute('SELECT DISTINCT mode FROM memory_preferences')).rows).toEqual([{ mode: null }])
    expect((await db.execute("SELECT * FROM memory_preferences WHERE tenant_id='missing'")).rows).toEqual([])
    const schemaVersion = (await db.execute('PRAGMA schema_version')).rows
    const originalBackup = fs.statSync(backup)
    await closeMemoryDb()
    await initMemoryDb(MEMORY_SCHEMA)
    expect((await getMemoryDb().execute('PRAGMA schema_version')).rows).toEqual(schemaVersion)
    expect((await getMemoryDb().execute(marker)).rows).toEqual(version)
    expect(fs.statSync(backup).mtimeMs).toBe(originalBackup.mtimeMs)
    expect(await oldData()).toEqual(before)

    await closeMemoryDb()
    vi.stubEnv('DATA_DIR', path.join(directory, 'restore', 'agent.db'))
    fs.copyFileSync(backup, resolveMemoryDbPath(), fs.constants.COPYFILE_EXCL)
    const restored = getMemoryDb()
    expect((await restored.execute('PRAGMA integrity_check')).rows[0].integrity_check).toBe('ok')
    expect((await restored.execute(marker)).rows).toHaveLength(0)
    expect((await restored.execute('PRAGMA table_info(memory_nodes)')).rows.map(row => row.name)).not.toContain('origin')
    expect(await oldData()).toEqual(before)
    await initMemoryDb(MEMORY_SCHEMA)
    expect(await oldData()).toEqual(before)
  })

  it('can use a native vector index in the upgraded database and its pre-upgrade snapshot', async () => {
    const db = getMemoryDb()
    await seedLegacyMemoryDb(db)
    const vector = JSON.stringify([1, ...Array(1535).fill(0)])
    await db.execute('CREATE INDEX idx_memory_nodes_embedding ON memory_nodes(libsql_vector_idx(embedding))')
    await db.execute({ sql: "UPDATE memory_nodes SET embedding=vector32(?) WHERE id='private'", args: [vector] })
    const nearest = () => getMemoryDb().execute({
      sql: `SELECT n.id FROM vector_top_k('idx_memory_nodes_embedding',vector32(?),1) v
            JOIN memory_nodes n ON n.rowid=v.id`, args: [vector],
    })
    expect((await nearest()).rows).toEqual([{ id: 'private' }])
    await initMemoryDb(MEMORY_SCHEMA)
    expect((await nearest()).rows).toEqual([{ id: 'private' }])
    await closeMemoryDb()
    vi.stubEnv('DATA_DIR', path.join(directory, 'restore-vector', 'agent.db'))
    fs.copyFileSync(backup, resolveMemoryDbPath(), fs.constants.COPYFILE_EXCL)
    expect((await nearest()).rows).toEqual([{ id: 'private' }])
    await initMemoryDb(MEMORY_SCHEMA)
    expect((await nearest()).rows).toEqual([{ id: 'private' }])
  })

  it('keeps JSON search available on old BLOB fallback databases that cannot build a native vector index', async () => {
    const db = getMemoryDb()
    await seedLegacyMemoryDb(db)
    await db.batch(['ALTER TABLE memory_nodes DROP COLUMN embedding', 'ALTER TABLE memory_nodes ADD COLUMN embedding BLOB'], 'write')
    await initMemoryDb(MEMORY_SCHEMA)
    expect((await db.execute(marker)).rows).toMatchObject([{ value: '1' }])
    const matches = await new SQLiteMemoryManager().recallSimilar([1, 0], 1, { tenantId: 'missing', scope: 'global', sessionId: '' })
    expect(matches).toMatchObject([{ id: 'old', origin: 'legacy', revision: 1, embedding: [1, 0] }])
  })

  it('upgrades a pre-scope database before building indexes, without inferring sharing from a session id', async () => {
    const db = getMemoryDb()
    await seedLegacyMemoryDb(db)
    await db.batch([
      'ALTER TABLE memory_nodes DROP COLUMN scope',
      'ALTER TABLE memory_nodes DROP COLUMN embedding_space',
      'CREATE TABLE memory_edges(id TEXT PRIMARY KEY,tenant_id TEXT,source_node_id TEXT,target_node_id TEXT,type TEXT)',
      "INSERT INTO memory_edges VALUES ('link','both','shared','private','part_of')",
    ], 'write')
    await initMemoryDb(MEMORY_SCHEMA)
    expect((await db.execute("SELECT scope,session_id,origin,revision,embedding_space FROM memory_nodes WHERE id='private'")).rows)
      .toEqual([{ scope: 'global', session_id: 'on', origin: 'legacy', revision: 1, embedding_space: null }])
    expect((await db.execute('SELECT scope,session_id FROM memory_edges')).rows).toEqual([{ scope: 'global', session_id: '' }])
    const indexes = (await db.execute("SELECT name FROM sqlite_schema WHERE type='index'")).rows.map(row => row.name)
    expect(indexes).toEqual(expect.arrayContaining(['idx_memory_nodes_scope', 'idx_memory_nodes_explicit_scope', 'idx_memory_edges_source_scope']))
    expect((await getSessionMemorySettings('missing', 'old-global')).effectiveScopes).toEqual([])
  })

  it('rolls back all DDL after a late failure, blocks ordinary reads and can retry explicitly', async () => {
    const db = getMemoryDb()
    await seedGraph()
    const before = await oldData()
    const schema = (await db.execute('SELECT name,sql FROM sqlite_schema ORDER BY name')).rows
    await expect(initMemoryDb([...MEMORY_SCHEMA, 'CREATE INDEX broken_index ON memory_nodes(no_such_column)'])).rejects.toThrow(/no_such_column/)
    expect((await db.execute('SELECT name,sql FROM sqlite_schema ORDER BY name')).rows).toEqual(schema)
    expect(memoryDbUnavailable()).toBe(true)
    expect(peekMemoryDb()).toBeUndefined()
    expect(() => getMemoryDb()).toThrow(/记忆库/)
    await expect(getMemoryPreferences('both')).rejects.toThrow(/暂不可用/)
    expect(await getSessionMemorySettings('both', 'on')).toMatchObject({ enabled: false, effectiveScope: 'off', effectiveScopes: [] })
    expect((await db.execute(marker)).rows).toHaveLength(0)
    expect(fs.existsSync(backup)).toBe(true)
    await initMemoryDb(MEMORY_SCHEMA)
    expect(memoryDbUnavailable()).toBe(false)
    expect(await oldData()).toEqual(before)
    expect((await getSessionMemorySettings('both', 'on')).effectiveScopes).toEqual(['global', 'session'])
  })

  it('aborts before changing the old schema if the completed backup cannot be published', async () => {
    const db = getMemoryDb()
    await seedLegacyMemoryDb(db)
    fs.mkdirSync(backup)
    await expect(initMemoryDb(MEMORY_SCHEMA)).rejects.toThrow()
    expect((await db.execute('PRAGMA table_info(memory_preferences)')).rows.map(row => row.name)).not.toContain('mode')
    expect((await db.execute("SELECT summary FROM memory_nodes WHERE id='old'")).rows[0].summary).toBe('Existing record')
    expect(fs.readdirSync(path.dirname(backup)).some(name => name.endsWith('.tmp'))).toBe(false)
  })

  it('refuses newer policy versions before writing anything, even if old switches are still on', async () => {
    const db = getMemoryDb()
    await seedGraph()
    await db.execute("INSERT INTO memory_graph_meta VALUES ('memory_policy_schema_version','2',123)")
    await expect(initMemoryDb(MEMORY_SCHEMA)).rejects.toThrow(/Unsupported memory policy schema/)
    expect((await db.execute(marker)).rows).toEqual([{ value: '2', updated_at: 123 }])
    expect((await db.execute('PRAGMA table_info(memory_nodes)')).rows.map(row => row.name)).not.toContain('origin')
    expect((await getSessionMemorySettings('both', 'on')).effectiveScopes).toEqual([])
    expect(fs.existsSync(backup)).toBe(false)
  })

  it('fails closed on the very first lazy settings lookup, without retrying on every turn', async () => {
    const db = getMemoryDb()
    await seedGraph()
    await db.execute("INSERT INTO memory_graph_meta VALUES ('memory_policy_schema_version','2',1)")
    expect(await getSessionMemorySettings('both', 'on')).toMatchObject({ enabled: false, effectiveScopes: [], effectiveScope: 'off' })
    await db.execute("DELETE FROM memory_graph_meta WHERE key='memory_policy_schema_version'")
    expect(await getSessionMemorySettings('both', 'on')).toMatchObject({ enabled: false, effectiveScopes: [] })
    expect(memoryDbUnavailable()).toBe(true)
    expect(fs.existsSync(backup)).toBe(false)
    await initMemoryDb(MEMORY_SCHEMA)
    expect((await getSessionMemorySettings('both', 'on')).effectiveScopes).toEqual(['global', 'session'])
  })

  it('does not open a replacement connection for a lazy lookup interrupted by shutdown', async () => {
    await initMemoryDb(MEMORY_SCHEMA)
    const lookup = readyMemoryDb()
    const closing = closeMemoryDb()
    expect(await lookup).toBeNull()
    await closing
    expect(peekMemoryDb()).toBeUndefined()
    expect(await readyMemoryDb()).toBe(getMemoryDb())
  })

  it('rejects a marked but broken policy database without resetting paused preferences', async () => {
    await initMemoryDb(MEMORY_SCHEMA)
    await getMemoryDb().execute('DROP TABLE memory_operations')
    await closeMemoryDb()
    await expect(initMemoryDb(MEMORY_SCHEMA)).rejects.toThrow(/memory_operations/)
    expect(memoryDbUnavailable()).toBe(true)
  })

  it('enforces modes, origins, integer revisions and metadata-only operation uniqueness per tenant', async () => {
    await initMemoryDb(MEMORY_SCHEMA)
    expect(fs.existsSync(backup)).toBe(false)
    const db = getMemoryDb()
    await expect(db.execute("INSERT INTO memory_preferences(tenant_id,mode) VALUES ('t','global')")).rejects.toThrow(/constraint/i)
    const insert = `INSERT INTO memory_nodes(id,session_id,type,summary,timestamp,origin,revision) VALUES ('n','','fact','x',1,?,?)`
    for (const args of [['manual', 1], ['legacy', 0], ['automatic', 1.1], ['explicit', 'oops']]) {
      await expect(db.execute({ sql: insert, args })).rejects.toThrow(/constraint/i)
    }
    const receipt = `INSERT INTO memory_operations(tenant_id,operation_id,action,node_id,scope,session_id,origin,revision)
      VALUES (?, 'op', 'forget', 'gone', 'session', ?, 'explicit', 2)`
    await db.execute({ sql: receipt, args: ['a', 'one'] })
    await expect(db.execute({ sql: receipt, args: ['a', 'two'] })).rejects.toThrow(/unique/i)
    await expect(db.execute({ sql: receipt, args: ['b', ''] })).rejects.toThrow(/constraint/i)
    await db.execute({ sql: receipt, args: ['b', 'one'] })
    expect((await db.execute('PRAGMA table_info(memory_operations)')).rows.map(row => row.name))
      .toEqual(['tenant_id', 'operation_id', 'action', 'node_id', 'scope', 'session_id', 'origin', 'revision', 'created_at'])
  })

  it('also migrates in-memory engines without writing a backup to disk', async () => {
    vi.stubEnv('AETHER_SQLITE_MODE', 'memory')
    await seedLegacyMemoryDb(getMemoryDb())
    await initMemoryDb(MEMORY_SCHEMA)
    expect((await getMemoryDb().execute(marker)).rows[0].value).toBe('1')
    expect(fs.existsSync(backup)).toBe(false)
  })
})
