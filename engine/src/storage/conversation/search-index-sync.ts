import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { Client, Transaction } from '@libsql/client'
import type { ConversationHistory, Message } from '../../core/agent-context/types.js'
import {
  deleteSessionIndex,
  deleteWatermark,
  upsertSessionMessages,
  getWatermark,
  upsertWatermark,
  getWatermarks,
  type IndexedMessage,
  type ConversationSearchWatermark,
  type SearchIndexBackend,
  type SearchIndexCompleteness,
} from './search-index-repo.js'
import { ensureDisplayHistoryRevision } from './sqlite-display-revision.js'
import { HistoryBlobStore } from './history-blobs.js'
import { hydrateSearchRow, searchDocument } from './search-document.js'
import { parseStoredContent } from './search-text.js'

/** Prefix rows that invalidate a byte-offset incremental pass and force a rebuild. */
const REBUILD_ROW_TYPES = new Set(['update', 'tombstone', 'summary', 'clear'])

/**
 * Resolve the JSONL archive location the same way JSONLConversationHistory does.
 * Kept as a helper so the indexer can stat files without constructing a history.
 */
export function resolveHistoryDataDir(): string {
  const dataDir = process.env.AETHER_HISTORY_DATA_DIR ?? process.env.AETHER_ASSOCIATED_DB ?? process.env.DATA_DIR ?? './data/agent.db'
  return path.resolve(dataDir)
}

export function jsonlSessionsRoot(): string {
  return path.join(path.dirname(resolveHistoryDataDir()), 'sessions')
}

export function jsonlSessionFilePath(tenantId: string, sessionId: string): string {
  return path.join(jsonlSessionsRoot(), tenantId, `${sessionId}.jsonl`)
}

export function historySearchBackend(history: ConversationHistory): SearchIndexBackend {
  return (history as { retainsArchive?: boolean }).retainsArchive === true ? 'jsonl' : 'sqlite'
}

function messageCompleteness(messages: Message[]): SearchIndexCompleteness {
  return messages.some(message => message.role === 'system' && message.metadata?.isCompactSummary)
    ? 'sqlite_compacted'
    : 'complete'
}

export interface SyncSessionResult {
  status: 'indexed' | 'rebuilt' | 'skipped' | 'removed'
  indexedMessages: number
  watermark?: ConversationSearchWatermark
}

type Scope = { tenantId: string; sessionId: string }
type Executor = Pick<Client, 'execute'>

// Legacy 044 databases have no source revision. Readers ignore their markers;
// only an explicit index writer can upgrade them. Never alter the schema on search.
async function ensureRevisionColumn(tx: Transaction): Promise<void> {
  const columns = await tx.execute('PRAGMA table_info(conversation_search_watermark)')
  if (!columns.rows.some(row => row.name === 'source_revision')) {
    await tx.execute('ALTER TABLE conversation_search_watermark ADD COLUMN source_revision TEXT')
  }
}

function assertUnchanged(ok: boolean): asserts ok {
  if (!ok) throw new Error('Conversation changed during search index synchronization')
}

async function publish(
  db: Client, scope: Scope, prior: ConversationSearchWatermark | null,
  watermark: ConversationSearchWatermark | null, documents: IndexedMessage[], replace: boolean,
  verify: (tx: Transaction) => Promise<void>,
): Promise<SyncSessionResult> {
  const { tenantId, sessionId } = scope
  const tx = await db.transaction('write')
  try {
    await ensureRevisionColumn(tx)
    // Another writer may have rebuilt the same session while we decoded its history.
    const current = (await tx.execute({
      sql: 'SELECT source_revision, indexed_at FROM conversation_search_watermark WHERE tenant_id=? AND session_id=?',
      args: [tenantId, sessionId],
    })).rows[0]
    assertUnchanged((current?.source_revision ?? undefined) === prior?.sourceRevision &&
      (current ? Number(current.indexed_at) : undefined) === prior?.indexedAt)
    await verify(tx)
    if (replace) await deleteSessionIndex(tx, tenantId, sessionId)
    if (watermark) {
      await upsertSessionMessages(tx, tenantId, sessionId, documents, replace)
      await upsertWatermark(tx, watermark)
    } else await deleteWatermark(tx, tenantId, sessionId)
    // SQLite holds the source write lock; JSONL can still be edited during insertion.
    if (watermark?.backend !== 'sqlite') await verify(tx)
    await tx.commit()
  } catch (error) {
    if (!tx.closed) await tx.rollback()
    throw error
  } finally { tx.close() }
  if (!watermark) return { status: 'removed', indexedMessages: 0 }
  return { status: replace ? 'rebuilt' : 'indexed', indexedMessages: documents.length, watermark }
}

async function readArchive(history: ConversationHistory, scope: Scope): Promise<Message[]> {
  // A failed archive must not publish a compacted fallback as a complete index.
  if (!history.getArchive) return history.getFullHistory(scope)
  return (await history.getArchive(scope, {
    offset: 0, limit: Number.MAX_SAFE_INTEGER, roles: ['user', 'assistant', 'system'], searchTextOnly: true,
  })).messages
}

function project(messages: Message[]): IndexedMessage[] {
  const documents: IndexedMessage[] = []
  for (const [index, message] of messages.entries()) {
    const doc = searchDocument(message, `row-${index}`)
    if (doc) documents.push(doc)
  }
  return documents
}

function jsonlIdentity(stat: fs.Stats): string {
  return `v2:${stat.dev}:${stat.ino}:${stat.birthtimeMs}:`
}

function jsonlVersion(stat: fs.Stats): string {
  return `${jsonlIdentity(stat)}${stat.ctimeMs}:${stat.mtimeMs}:${stat.size}:`
}

export function jsonlIndexMatches(wm: ConversationSearchWatermark, stat: fs.Stats): boolean {
  return wm.backend === 'jsonl' && wm.status === 'ok' && wm.completeness !== 'partial_read'
    && wm.byteOffset === wm.fileSize && stat.size === wm.fileSize && stat.mtimeMs === wm.mtimeMs
    && !!wm.sourceRevision?.startsWith(jsonlVersion(stat))
}

function statArchive(file: string): fs.Stats | undefined {
  try { return fs.statSync(file) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

// A larger file can also be an in-place rewrite. Check the indexed prefix before
// treating growth as append-only; hash bounded chunks without reparsing old rows.
async function inspectTranscript(file: string, stat: fs.Stats, prior: ConversationSearchWatermark | null) {
  const offset = prior?.backend === 'jsonl' && prior.status === 'ok' && prior.completeness !== 'partial_read'
    && prior.sourceRevision?.startsWith(jsonlIdentity(stat)) && prior.byteOffset === prior.fileSize
    && prior.byteOffset < stat.size && stat.size - prior.byteOffset <= 4 * 1024 * 1024 ? prior.byteOffset : 0
  const hash = createHash('sha256')
  const handle = await fs.promises.open(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(Math.min(512 * 1024, stat.size))
    let pos = 0, last = 10
    const readTo = async (end: number) => {
      while (pos < end) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(end - pos, buffer.length), pos)
        assertUnchanged(bytesRead > 0)
        hash.update(buffer.subarray(0, bytesRead))
        pos += bytesRead
        last = buffer[bytesRead - 1]
      }
    }
    await readTo(offset)
    let tail: string | undefined
    if (offset && last === 10 && prior?.sourceRevision?.endsWith(':' + hash.copy().digest('hex'))) {
      const bytes = Buffer.allocUnsafe(stat.size - offset)
      const result = await handle.read(bytes, 0, bytes.length, offset)
      assertUnchanged(result.bytesRead === bytes.length)
      hash.update(bytes)
      last = bytes[bytes.length - 1]
      tail = bytes.toString('utf8')
    } else await readTo(stat.size)
    if (last !== 10) throw new Error('Incomplete JSONL search index source')
    return { tail, revision: jsonlVersion(stat) + hash.digest('hex') }
  } finally { await handle.close() }
}

function appendedMessages(tail: string, scope: Scope): Message[] | undefined {
  const blobs = new HistoryBlobStore(resolveHistoryDataDir())
  const messages: Message[] = []
  for (const line of tail.split('\n')) {
    if (!line.trim()) continue
    const row = JSON.parse(line) as Scope & { uuid: string; type: string; payload?: Message }
    if (row.tenantId !== scope.tenantId || row.sessionId !== scope.sessionId) continue
    if (REBUILD_ROW_TYPES.has(row.type)) return undefined
    if (!row.payload || !['user', 'assistant', 'system'].includes(row.type)) continue
    const { payload } = hydrateSearchRow(blobs, row, scope.tenantId)
    if (!payload) continue
    messages.push({ ...payload, role: payload.role ?? row.type as Message['role'], id: payload.id ?? row.uuid })
  }
  return messages
}

async function syncJsonlSession(db: Client, history: ConversationHistory, scope: Scope, force: boolean): Promise<SyncSessionResult> {
  const { tenantId, sessionId } = scope
  const file = jsonlSessionFilePath(tenantId, sessionId)
  const prior = await getWatermark(db, tenantId, sessionId)
  const stat = statArchive(file)
  const verify = async () => {
    const current = statArchive(file)
    assertUnchanged(stat ? !!current && jsonlVersion(stat) === jsonlVersion(current) : !current)
  }
  if (!stat) return publish(db, scope, prior, null, [], true, verify)
  if (!force && prior && jsonlIndexMatches(prior, stat)) return { status: 'skipped', indexedMessages: 0, watermark: prior }
  const { tail, revision } = await inspectTranscript(file, stat, force ? null : prior)
  const appended = tail === undefined ? undefined : appendedMessages(tail, scope)
  const messages = appended ?? await readArchive(history, scope)
  const watermark: ConversationSearchWatermark = {
    ...scope, backend: 'jsonl', fileSize: stat.size, byteOffset: stat.size, mtimeMs: stat.mtimeMs, lastSeq: 0,
    completeness: appended && prior?.completeness === 'sqlite_compacted' ? prior.completeness : messageCompleteness(messages),
    indexedAt: Date.now(), status: 'ok', sourceRevision: revision,
  }
  return publish(db, scope, prior, watermark, project(messages), !appended, verify)
}

// The display counter observes UPDATE/DELETE (including legacy writers). Count
// also detects rows moved into this scope without advancing its maximum id.
async function sqliteVersion(db: Executor, { tenantId, sessionId }: Scope) {
  const row = (await db.execute({
    sql: `SELECT COALESCE(MAX(id),0) AS last_id, COUNT(*) AS n,
      (SELECT identity || ':' || revision FROM conversation_display_revisions WHERE tenant_id=? AND session_id=?) AS mutation
      FROM conversations WHERE tenant_id=? AND session_id=?`,
    args: [tenantId, sessionId, tenantId, sessionId],
  })).rows[0]
  const lastSeq = Number(row.last_id), count = Number(row.n)
  const mutation = `v2:${row.mutation ?? 'initial'}:`
  return { mutation, lastSeq, count, revision: `${mutation}${count}:${lastSeq}` }
}

async function syncSqliteSession(db: Client, history: ConversationHistory, scope: Scope, force: boolean): Promise<SyncSessionResult> {
  const { tenantId, sessionId } = scope
  await ensureDisplayHistoryRevision(db)
  const prior = await getWatermark(db, tenantId, sessionId)
  const source = await sqliteVersion(db, scope)
  let appended: Message[] | undefined
  if (!force && prior?.backend === 'sqlite' && prior.status === 'ok' && prior.completeness !== 'partial_read') {
    if (prior.lastSeq === source.lastSeq && prior.sourceRevision === source.revision) {
      return { status: 'skipped', indexedMessages: 0, watermark: prior }
    }
    if (prior.lastSeq < source.lastSeq && prior.sourceRevision?.startsWith(source.mutation)) {
      const { rows } = await db.execute({
        sql: `SELECT id, message_id, role, content, created_at, metadata, conversation_id FROM conversations
          WHERE tenant_id=? AND session_id=? AND id>? ORDER BY created_at,id`,
        args: [tenantId, sessionId, prior.lastSeq],
      })
      if (prior.sourceRevision === `${source.mutation}${source.count - rows.length}:${prior.lastSeq}` && rows.every(row => row.message_id)) {
        appended = rows.map(row => ({
          id: String(row.message_id), role: row.role as Message['role'],
          content: parseStoredContent(String(row.role), row.content) as Message['content'],
          createdAt: Number(row.created_at ?? 0) * 1000,
          metadata: row.metadata ? JSON.parse(String(row.metadata)) : undefined,
          conversationId: row.conversation_id,
        }))
      }
    }
  }
  const messages = appended ?? await readArchive(history, scope)
  const watermark: ConversationSearchWatermark = {
    ...scope, backend: 'sqlite', fileSize: 0, byteOffset: 0, mtimeMs: 0, lastSeq: source.lastSeq,
    completeness: appended && prior?.completeness === 'sqlite_compacted' ? prior.completeness : messageCompleteness(messages),
    indexedAt: Date.now(), status: 'ok', sourceRevision: source.revision,
  }
  return publish(db, scope, prior, watermark, project(messages), !appended, async tx => {
    assertUnchanged((await sqliteVersion(tx, scope)).revision === source.revision)
  })
}

const writers = new WeakMap<Client, Map<string, Promise<SyncSessionResult>>>()

/** Serialize index tasks only, never block normal history mutations on extraction. */
export async function syncSessionIndex(
  db: Client, history: ConversationHistory, tenantId: string, sessionId: string, options: { force?: boolean } = {},
): Promise<SyncSessionResult> {
  let queue = writers.get(db)
  if (!queue) { queue = new Map(); writers.set(db, queue) }
  const key = JSON.stringify([tenantId, sessionId])
  const sync = historySearchBackend(history) === 'jsonl' ? syncJsonlSession : syncSqliteSession
  const task = (queue.get(key) ?? Promise.resolve()).catch(() => {}).then(() => sync(db, history, { tenantId, sessionId }, !!options.force))
  queue.set(key, task)
  try { return await task } finally { if (queue.get(key) === task) queue.delete(key) }
}

/** Read-only: uncertain revisions, including pre-upgrade markers, require live history. */
export async function isSessionIndexFresh(
  db: Client, history: ConversationHistory, tenantId: string, sessionId: string,
  watermark?: ConversationSearchWatermark | null,
): Promise<boolean> {
  const wm = watermark === undefined ? await getWatermark(db, tenantId, sessionId) : watermark
  if (!wm?.sourceRevision || wm.tenantId !== tenantId || wm.sessionId !== sessionId || wm.status !== 'ok'
    || wm.completeness === 'partial_read' || wm.backend !== historySearchBackend(history)) return false
  try {
    if (wm.backend === 'jsonl') return jsonlIndexMatches(wm, fs.statSync(jsonlSessionFilePath(tenantId, sessionId)))
    const source = await sqliteVersion(db, { tenantId, sessionId })
    return wm.lastSeq === source.lastSeq && wm.sourceRevision === source.revision
  } catch { return false }
}

/** Returns the session ids whose index is currently fresh for this tenant. */
export async function listFreshIndexedSessions(
  db: Client,
  history: ConversationHistory,
  tenantId: string,
  sessionIds: string[],
): Promise<Set<string>> {
  const fresh = new Set<string>()
  if (!sessionIds.length) return fresh
  const watermarks = await getWatermarks(db, tenantId, sessionIds)
  for (const sessionId of sessionIds) {
    const wm = watermarks.get(sessionId)
    if (!wm) continue
    if (await isSessionIndexFresh(db, history, tenantId, sessionId, wm)) fresh.add(sessionId)
  }
  return fresh
}

export interface ColdBuildOptions {
  batchSize?: number
  signal?: AbortSignal
  onProgress?: (progress: {
    scannedSessions: number
    totalSessions: number
    indexedSessions: number
    skippedSessions: number
  }) => void
}

export interface ColdBuildResult {
  totalSessions: number
  scannedSessions: number
  indexedSessions: number
  skippedSessions: number
  aborted: boolean
}

export interface ColdBuildHandle {
  stop: () => void
  done: Promise<ColdBuildResult>
}

/**
 * Background cold build: indexes sessions in batches and yields to the event
 * loop between batches so interactive requests stay responsive.
 */
export function startColdBuild(
  db: Client,
  history: ConversationHistory,
  tenantId: string,
  options: ColdBuildOptions = {},
): ColdBuildHandle {
  const internal = new AbortController()
  if (options.signal) {
    if (options.signal.aborted) internal.abort()
    else options.signal.addEventListener('abort', () => internal.abort(), { once: true })
  }
  const stop = () => internal.abort()
  const batchSize = Math.max(1, options.batchSize ?? 20)
  const done = (async (): Promise<ColdBuildResult> => {
    const sessions = (await history.listSessions(tenantId)).map(item => item.sessionId)
    const totalSessions = sessions.length
    let scannedSessions = 0
    let indexedSessions = 0
    let skippedSessions = 0
    const snapshot = (aborted: boolean): ColdBuildResult => ({
      totalSessions, scannedSessions, indexedSessions, skippedSessions, aborted,
    })
    for (let offset = 0; offset < sessions.length; offset += batchSize) {
      if (internal.signal.aborted) return snapshot(true)
      const batch = sessions.slice(offset, offset + batchSize)
      for (const sessionId of batch) {
        if (internal.signal.aborted) return snapshot(true)
        try {
          const result = await syncSessionIndex(db, history, tenantId, sessionId)
          if (result.status === 'indexed' || result.status === 'rebuilt') indexedSessions++
          else if (result.status === 'skipped') skippedSessions++
        } catch {
          // One unreadable session must not abort the whole cold build.
        }
        scannedSessions++
        options.onProgress?.({ scannedSessions, totalSessions, indexedSessions, skippedSessions })
      }
      await new Promise<void>(resolve => setImmediate(resolve))
    }
    return snapshot(false)
  })()
  return { stop, done }
}

export async function runColdBuild(
  db: Client,
  history: ConversationHistory,
  tenantId: string,
  options: ColdBuildOptions = {},
): Promise<ColdBuildResult> {
  return startColdBuild(db, history, tenantId, options).done
}

/** Schema preflight used before preferring the hybrid search path. */
export async function isSearchIndexAvailable(db: Client): Promise<boolean> {
  try {
    const result = await db.execute(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('conversation_messages_fts', 'conversation_search_watermark', 'conversation_search_meta')",
    )
    const names = new Set(result.rows.map(row => String(row.name)))
    return names.has('conversation_messages_fts') && names.has('conversation_search_watermark') && names.has('conversation_search_meta')
  } catch {
    return false
  }
}