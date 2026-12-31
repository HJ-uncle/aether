/**
 * storage/memory/db.ts — 独立记忆数据库（图谱 Schema）
 *
 * 兼容 libsql 本地 / Turso 云两种后端：
 * - F32_BLOB 在 Turso 和较新 libsql 本地客户端中可用
 * - 老旧 libsql 本地客户端不支持 F32_BLOB 时自动回退到 BLOB
 */
import { SqliteCloseLedger, type SqliteCloseableClient, type SqliteDatabaseCloseReceipt } from '../sqlite/local-process-client.js'
import { openEngineSqliteClient } from '../sqlite/shared-process-host.js'
import type { Client, Transaction } from '@libsql/client'
import { randomUUID } from 'node:crypto'
import { MEMORY_SCHEMA, POLICY_COLUMNS } from './schema.js'
import path from 'node:path'
import fs from 'node:fs'

let client: SqliteCloseableClient | null = null
let initialization: Promise<void> | null = null
let unavailable = false
let closingReceipt: Promise<SqliteDatabaseCloseReceipt | null> | null = null
const closeLedger = new SqliteCloseLedger()

export function resolveMemoryDbPath(): string {
  // DATA_DIR 语义与主 DB 对齐：始终视为 SQLite 数据库**文件**路径
  //   客户端传值：path.join(dataDir, 'agent.db') → /path/to/data/agent.db
  //   默认回退值：'./data/agent.db'
  // 通过 path.dirname 取出其所在目录，memory.db 写入同级 memory/ 子目录
  const dbFilePath = process.env.DATA_DIR ?? './data/agent.db'
  if (process.env.AETHER_SQLITE_MODE === 'memory') return 'file::memory:'
  const dataDir = path.dirname(path.resolve(dbFilePath))
  const memoryDir = path.join(dataDir, 'memory')
  fs.mkdirSync(memoryDir, { recursive: true })
  return path.join(memoryDir, 'memory.db')
}

const DEFAULT_AUX_SQLITE_IDLE_MS = 5 * 60 * 1000
function resolveAuxIdleTimeoutMs(): number {
  const raw = process.env.AETHER_SQLITE_AUX_IDLE_MS
  if (raw === undefined || raw.trim() === '') return DEFAULT_AUX_SQLITE_IDLE_MS
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_AUX_SQLITE_IDLE_MS
}

export function memoryDbUnavailable(): boolean { return unavailable }

export function getMemoryDb(): Client {
  if (unavailable) throw new Error('记忆库初始化失败，已暂停读写。请检查引擎日志并重启后重试。')
  return openMemoryDb()
}

function openMemoryDb(): Client {
  if (client && !client.closed) return client
  if (client?.closed) { closingReceipt = closeLedger.retire(client); client = null; initialization = null }
  const resolved = resolveMemoryDbPath()
  client = openEngineSqliteClient({ url: resolved.startsWith('file:') ? resolved : `file:${resolved}` }, {
    priority: 'aux', cacheKb: 2000, mmapBytes: 0, idleTimeoutMs: resolveAuxIdleTimeoutMs(), readyAfter: closingReceipt?.then(() => {}),
  })
  return client
}

/** Observe the current connection without opening a database or starting initialization. */
export function peekMemoryDb(): Client | undefined {
  return !unavailable && client && !client.closed ? client : undefined
}

export function initMemoryDb(schemaStatements: string[]): Promise<void> {
  // Only an explicit initialization/restart can retry a failed migration. Ordinary
  // reads must neither use a half-initialized database nor retry on every message.
  let db: Client
  try { db = openMemoryDb() }
  catch (error) { unavailable = true; return Promise.reject(error) }
  if (initialization) return initialization
  const pending = initializeMemorySchema(db, schemaStatements).then(() => {
    if (initialization === pending) unavailable = false
  }, error => {
    if (initialization === pending) { initialization = null; unavailable = true }
    throw error
  })
  initialization = pending
  return pending
}

/** Lazy consumers share startup's promise. Once a migration fails only an
 * explicit init or restart may retry; chat can keep using its own database. */
export async function readyMemoryDb(): Promise<Client | null> {
  if (unavailable) return null
  const pending = initMemoryDb(MEMORY_SCHEMA)
  try {
    await pending
  } catch (error) {
    console.error('[memory-db] 记忆库初始化失败，已暂停记忆读写。', error)
    return null
  }
  // A concurrent close must not reopen the file or hand a new client to an old caller.
  return initialization === pending ? peekMemoryDb() ?? null : null
}

const POLICY_VERSION = '1'
const VERSION_KEY = 'memory_policy_schema_version'

// VACUUM INTO snapshots committed WAL frames too. Publish only a finished, flushed
// file; never copy a live .db, replace the live database, or restore on startup.
async function snapshot(db: Client, temporary: string): Promise<void> {
  const file = await fs.promises.open(temporary, 'wx', 0o600)
  try {
    await db.execute({ sql: 'VACUUM INTO ?', args: [temporary] })
    if ((await file.stat()).size === 0) throw new Error('Empty memory database backup')
    await file.sync()
  } finally { await file.close() }
}

async function createSchemaObject(tx: Transaction, sql: string): Promise<void> {
  try { await tx.execute(sql) }
  catch (error) {
    const message = String((error as Error).message)
    if (sql.includes('F32_BLOB') && /F32_BLOB|syntax error/i.test(message)) {
      await tx.execute(sql.replace(/\bF32_BLOB\(\d+\)/gi, 'BLOB'))
    } else if (sql.includes('libsql_vector_idx(') && /libsql_vector_idx|no such function|vector.*not supported|unexpected vector column type:\s*BLOB\b/i.test(message)) {
      // Only this optional native index can be absent. JSON search stays available.
      console.warn('[memory-db] Native vector index unavailable; using JSON fallback')
    } else throw error
  }
}

async function addMissingColumns(tx: Transaction, table: string, definitions: string[]): Promise<void> {
  const { rows } = await tx.execute(`PRAGMA table_info(${table})`)
  const columns = new Set(rows.map(row => String(row.name)))
  for (const definition of definitions) {
    if (!columns.has(definition.split(' ', 1)[0])) await tx.execute(`ALTER TABLE ${table} ADD COLUMN ${definition}`)
  }
}

async function verifyPolicySchema(db: Client | Transaction): Promise<void> {
  // Check the critical shape without scanning memories, including on a marked DB.
  await db.execute(`SELECT p.mode, p.global_enabled, p.session_default_enabled, s.scope, sp.session_enabled,
    n.origin, n.revision, n.scope, n.session_id, n.embedding_space, e.scope, e.session_id,
    o.tenant_id, o.operation_id, o.action, o.node_id, o.scope, o.session_id, o.origin, o.revision, o.created_at
    FROM memory_preferences p, memory_session_settings s, memory_session_preferences sp,
      memory_nodes n, memory_edges e, memory_operations o LIMIT 0`)
}

async function initializeMemorySchema(db: Client, statements: string[]): Promise<void> {
  // The engine SQLite client already sets WAL, busy_timeout and foreign_keys.
  const tables = new Set((await db.execute("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'memory_*'")).rows.map(row => row.name))
  if (tables.has('memory_graph_meta')) {
    const version = (await db.execute({ sql: 'SELECT value FROM memory_graph_meta WHERE key=?', args: [VERSION_KEY] })).rows[0]?.value
    if (version === POLICY_VERSION) {
      try { await verifyPolicySchema(db) }
      catch (error) {
        // Preserve the older embedding-space repair without resetting any policy
        // fields: a missing mode/origin/revision is not safe to infer on a v1 DB.
        if (!/no such column: n\.embedding_space\b/i.test(String(error))) throw error
        await db.execute('ALTER TABLE memory_nodes ADD COLUMN embedding_space TEXT')
        await verifyPolicySchema(db)
      }
      return
    }
    if (version !== undefined) throw new Error(`Unsupported memory policy schema version: ${version}`)
  }

  const filename = tables.size ? (await db.execute('PRAGMA database_list')).rows.find(row => row.name === 'main')?.file : ''
  if (typeof filename !== 'string') throw new Error('Cannot determine memory database backup location')
  const backup = filename ? `${filename}.pre-policy-v1.bak` : null
  const before = backup ? (await db.execute('PRAGMA data_version')).rows[0].data_version : null
  let temporary = backup ? `${backup}.${randomUUID()}.tmp` : null
  try {
    if (temporary) await snapshot(db, temporary)
    const tx = await db.transaction('write')
    try {
      if (temporary && backup) {
        if ((await tx.execute('PRAGMA data_version')).rows[0].data_version !== before) {
          throw new Error('Memory database changed during backup; retry initialization')
        }
        await fs.promises.rename(temporary, backup)
        temporary = null
      }
      const isIndex = (sql: string) => /^\s*CREATE (?:UNIQUE )?INDEX/i.test(sql)
      for (const sql of statements) if (!isIndex(sql)) await createSchemaObject(tx, sql)
      // Pre-scope rows were global. Never infer sharing from session_id or promote
      // malformed existing scopes to global. No full-table rewrite on startup.
      if (tables.has('memory_nodes')) await addMissingColumns(tx, 'memory_nodes', [
        'embedding_space TEXT', "scope TEXT NOT NULL DEFAULT 'global'", POLICY_COLUMNS.origin, POLICY_COLUMNS.revision,
      ])
      if (tables.has('memory_edges')) await addMissingColumns(tx, 'memory_edges', [
        "scope TEXT NOT NULL DEFAULT 'global'", "session_id TEXT NOT NULL DEFAULT ''",
      ])
      if (tables.has('memory_preferences')) await addMissingColumns(tx, 'memory_preferences', [POLICY_COLUMNS.mode])
      for (const sql of statements) if (isIndex(sql)) await createSchemaObject(tx, sql)
      await verifyPolicySchema(tx)
      await tx.execute({ sql: 'INSERT INTO memory_graph_meta(key,value,updated_at) VALUES (?,?,unixepoch())', args: [VERSION_KEY, POLICY_VERSION] })
      await tx.commit()
    } catch (error) {
      if (!tx.closed) await tx.rollback()
      throw error
    }
  } finally {
    if (temporary) await fs.promises.rm(temporary, { force: true })
  }
}

/** Keep the exact native receipt after ownership is cleared; a replacement is a new epoch. */
export function closeMemoryDb(): Promise<SqliteDatabaseCloseReceipt | null> {
  initialization = null
  unavailable = false
  if (client) {
    const previous = client
    client = null
    closingReceipt = closeLedger.retire(previous)
  }
  return closingReceipt ?? Promise.resolve(null)
}
