import fs from 'node:fs'
import path from 'node:path'
import { INLINE_CHANGE_CONTENT_BYTES, MAX_CHANGE_CONTENT_BYTES } from './limits.js'
import { v4 as uuidv4 } from 'uuid'
import type { Client, InValue } from '@libsql/client'
import { getDb } from '../sqlite/db.js'
import { rootRunStore } from '../root-runs/index.js'
import {
  canonicalFilePathSync,
  hashFileContent,
  probeFilePresenceAsync,
  readFileHashAsync,
  readFileVersionSync,
  withFileLocks,
  withFileLocksAsync,
} from '../../shared/file-version.js'
import { hasTrustedVersions, partitionChangeHistory, projectSegment, type NetFileChange, type ProjectionIssue } from './net-projection.js'
import { removeCreatedEmptyDirectories, type CreatedDirectory } from './directories.js'
import { CreatedDirectoryStore, type DirectoryChange, type DirectoryChangeInput } from './directory-store.js'

export type { NetFileChange, ProjectionIssue } from './net-projection.js'

export type ChangeKind = 'write' | 'delete'
export type ChangeStatus = 'pending' | 'kept' | 'reverted'

export interface FileChange {
  id: string
  /** Stable insertion order; timestamps are only for display and filtering. */
  seq: number
  tenantId: string
  sessionId: string
  toolCallId?: string
  turnId?: string
  runId?: string
  producerChildSessionId?: string
  producerRunId?: string
  path: string
  kind: ChangeKind
  /** Large/binary contents may be null while their exact bytes live in a snapshotRef. */
  oldContent: string | null
  newContent: string | null
  oldHash: string | null
  newHash: string | null
  oldSnapshotRef?: string
  newSnapshotRef?: string
  truncated: boolean
  status: ChangeStatus
  createdAt: number
  /** Observation is not proof that the command was the only writer. */
  source?: 'command-observation'
  commandJobId?: string
  requiresExplicitRevert?: boolean
  createdDirectories?: CreatedDirectory[]
}

export interface RecordChangeInput {
  sessionId: string
  toolCallId?: string
  turnId?: string
  runId?: string
  producerChildSessionId?: string
  producerRunId?: string
  path: string
  kind: ChangeKind
  oldContent: string | null
  newContent: string | null
  oldHash?: string | null
  newHash?: string | null
  oldSnapshotRef?: string
  newSnapshotRef?: string
  truncated?: boolean
  source?: 'command-observation'
  commandJobId?: string
  requiresExplicitRevert?: boolean
  createdDirectories?: CreatedDirectory[]
}

export interface RevertBatchInput {
  sessionId: string
  ids?: string[]
  createdAfter?: number
  scope?: 'pending' | 'all'
  fromTurnId?: string
  /** Only command observations explicitly shown and confirmed by the caller. */
  reviewedCommandChangeIds?: string[]
}

export interface RevertResult {
  id: string
  path: string
  status: 'reverted' | 'already_reverted' | 'conflict' | 'unavailable' | 'failed'
  message?: string
  expectedHash?: string
  actualHash?: string
  entryType?: 'directory'
}

export interface RevertBatchResult {
  results: RevertResult[]
  total: number
  reverted: number
  conflicts: number
  unavailable: number
  failed: number
  removedDirectories?: string[]
}

export interface RevertPreviewResult {
  total: number
  changes: Array<Pick<FileChange, 'id' | 'path' | 'status' | 'turnId' | 'source' | 'requiresExplicitRevert'> & { entryType?: 'directory' }>
}

export interface ListForDisplayOptions {
  status?: ChangeStatus
  createdAfter?: number
}

export interface ListNetOptions {
  initialDisplay?: boolean
  inlineBytes?: number
}

const schemas = new WeakMap<Client, Promise<void>>()
const persistentDbCache = new WeakMap<Client, Promise<boolean>>()
const NET_DISK_CONCURRENCY = 16
const METADATA_COLUMNS = `seq,id,tenant_id,session_id,turn_id,run_id,tool_call_id,
  producer_child_session_id,producer_run_id,path,path_key,kind,old_hash,new_hash,
  old_snapshot_ref,new_snapshot_ref,truncated,status,created_at,source,command_job_id,
  requires_explicit_revert,created_directories`

/** Durable byte snapshots live beside the configured database, not in SQLite text cells. */
function snapshotRoot(): string {
  const dataDir = process.env.DATA_DIR ? path.dirname(path.resolve(process.env.DATA_DIR)) : path.resolve('data')
  return path.join(dataDir, 'change-snapshots')
}

function readSnapshot(ref: string): Buffer {
  if (!/^[a-zA-Z0-9:_-]+\.bin$/.test(ref)) throw new Error('Invalid change snapshot reference')
  return fs.readFileSync(path.join(snapshotRoot(), ref))
}

const MAX_PREVIEW_BYTES = 16 * 1024 * 1024
type PreviewBytes = { base64: string; size: number }

/** A discarded, oversized or corrupt snapshot only disables its own side. Never
 * read the workspace path: even an unchanged name may now point elsewhere. */
async function previewBytes(hash: string | null, content: string | null, ref?: string): Promise<PreviewBytes | undefined> {
  if (!hash || hash === 'missing') return
  let bytes: Buffer
  if (content !== null) {
    if (Buffer.byteLength(content) > MAX_PREVIEW_BYTES) return
    bytes = Buffer.from(content)
  } else {
    if (!ref || !/^[a-zA-Z0-9_-]+\.bin$/.test(ref)) return
    try {
      const handle = await fs.promises.open(path.join(snapshotRoot(), ref), 'r')
      try {
        const stat = await handle.stat()
        if (!stat.isFile() || !stat.size || stat.size > MAX_PREVIEW_BYTES) return
        bytes = Buffer.allocUnsafe(stat.size)
        let offset = 0
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset)
          if (!bytesRead) return
          offset += bytesRead
        }
      } finally { await handle.close() }
    } catch { return }
  }
  if (!bytes.length || hashFileContent(bytes) !== hash) return
  return { base64: bytes.toString('base64'), size: bytes.length }
}

function writeTextSnapshot(content: string, hash: string): string {
  const root = snapshotRoot()
  fs.mkdirSync(root, { recursive: true })
  const ref = `${hash.replace(/[^a-zA-Z0-9_-]/g, '_')}-${uuidv4()}.bin`
  const destination = path.join(root, ref)
  const temporary = `${destination}.${process.pid}.tmp`
  fs.writeFileSync(temporary, Buffer.from(content, 'utf8'), { flag: 'wx' })
  fs.renameSync(temporary, destination)
  return ref
}

function discardSnapshot(ref: string | undefined): void {
  if (!ref || !/^[a-zA-Z0-9_-]+\.bin$/.test(ref)) return
  try { fs.unlinkSync(path.join(snapshotRoot(), ref)) } catch { /* best effort cleanup */ }
}

/** Reclaim huge/binary snapshots on revert while preserving externalized text
 * snapshots so historical operation records remain inspectable. */
function discardChangeSnapshots(change: Pick<FileChange, 'oldSnapshotRef' | 'newSnapshotRef' | 'truncated'>): void {
  if (!change.truncated) return
  discardSnapshot(change.oldSnapshotRef)
  discardSnapshot(change.newSnapshotRef)
}

function hydrateExternalizedText(change: FileChange): FileChange {
  if (change.truncated) return change
  let oldContent = change.oldContent
  let newContent = change.newContent
  let missing = false
  if (oldContent === null && change.oldSnapshotRef) {
    try { oldContent = readSnapshot(change.oldSnapshotRef).toString('utf8') }
    catch { missing = true }
  }
  if (newContent === null && change.newSnapshotRef) {
    try { newContent = readSnapshot(change.newSnapshotRef).toString('utf8') }
    catch { missing = true }
  }
  if (oldContent === change.oldContent && newContent === change.newContent && !missing) return change
  return { ...change, oldContent, newContent, ...(missing ? { truncated: true } : {}) }
}

async function mapWithConcurrency<T, R>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return []
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const results = new Array<R>(items.length)
  let nextIndex = 0
  await Promise.all(Array.from({ length: limit }, async () => {
    for (;;) {
      const index = nextIndex++
      if (index >= items.length) return
      results[index] = await worker(items[index])
    }
  }))
  return results
}

function rowToChange(row: Record<string, unknown>): FileChange {
  return {
    id: String(row.id), seq: Number(row.seq), tenantId: String(row.tenant_id), sessionId: String(row.session_id),
    turnId: row.turn_id == null ? undefined : String(row.turn_id), runId: row.run_id == null ? undefined : String(row.run_id),
    ...(row.tool_call_id == null ? {} : { toolCallId: String(row.tool_call_id) }),
    ...(row.producer_child_session_id == null ? {} : { producerChildSessionId: String(row.producer_child_session_id) }),
    ...(row.producer_run_id == null ? {} : { producerRunId: String(row.producer_run_id) }),
    path: String(row.path), kind: row.kind as ChangeKind,
    oldContent: row.old_content == null ? null : String(row.old_content),
    newContent: row.new_content == null ? null : String(row.new_content),
    oldHash: row.old_hash == null ? null : String(row.old_hash),
    newHash: row.new_hash == null ? null : String(row.new_hash),
    oldSnapshotRef: row.old_snapshot_ref == null ? undefined : String(row.old_snapshot_ref),
    newSnapshotRef: row.new_snapshot_ref == null ? undefined : String(row.new_snapshot_ref),
    truncated: Number(row.truncated) === 1, status: row.status as ChangeStatus, createdAt: Number(row.created_at),
    ...(row.source === 'command-observation' ? { source: 'command-observation' as const } : {}),
    ...(row.command_job_id == null ? {} : { commandJobId: String(row.command_job_id) }),
    ...(Number(row.requires_explicit_revert) === 1 ? { requiresExplicitRevert: true } : {}),
    ...(row.created_directories ? { createdDirectories: JSON.parse(String(row.created_directories)) as CreatedDirectory[] } : {}),
  }
}

function summarize(results: RevertResult[]): RevertBatchResult {
  return {
    results, total: results.length,
    reverted: results.filter(item => item.status === 'reverted').length,
    conflicts: results.filter(item => item.status === 'conflict').length,
    unavailable: results.filter(item => item.status === 'unavailable').length,
    failed: results.filter(item => item.status === 'failed').length
  }
}

function storedPathIdentity(filePath: string): string {
  const absolute = path.resolve(filePath)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

function isDirectoryChange(change: FileChange): change is DirectoryChange {
  return 'entryType' in change && change.entryType === 'directory'
}

export class ChangeStore {
  constructor(private readonly boundDb?: Client) {}
  private get db() { return this.boundDb ?? getDb() }
  private get directories() { return new CreatedDirectoryStore(this.db) }

  async recordCreatedDirectories(tenantId: string, input: DirectoryChangeInput, directories: readonly CreatedDirectory[]): Promise<DirectoryChange[]> {
    return this.directories.record(tenantId, input, directories, 'write')
  }
  async recordDeletedDirectories(tenantId: string, input: DirectoryChangeInput, directories: readonly CreatedDirectory[]): Promise<DirectoryChange[]> {
    return this.directories.record(tenantId, input, directories, 'delete')
  }
  async latestDirectorySequence(): Promise<number> { return this.directories.latestSequence() }
  async hasDirectoryChangesAfter(directory: string, sequence: number, fileSequence?: number): Promise<boolean> {
    if (await this.directories.hasPathChangesAfter(directory, sequence)) return true
    if (fileSequence === undefined) return false
    await this.ensureTable()
    // File/office writers own the parent directories captured before their
    // mkdir as well; a concurrent command must not claim those directories.
    const rows = await this.db.execute({ sql: 'SELECT created_directories FROM file_changes WHERE seq>? AND created_directories IS NOT NULL', args: [fileSequence] })
    const identity = storedPathIdentity(directory)
    return rows.rows.some(row => (JSON.parse(String(row.created_directories)) as CreatedDirectory[]).some(item => storedPathIdentity(item.path) === identity))
  }

  private async ensureTable(): Promise<void> {
    const db = this.db
    let pending = schemas.get(db)
    if (!pending) {
      pending = (async () => {
        await db.execute(`CREATE TABLE IF NOT EXISTS file_changes (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE, tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT, run_id TEXT,
          path TEXT NOT NULL, kind TEXT NOT NULL, old_content TEXT, new_content TEXT,
          old_hash TEXT, new_hash TEXT, old_snapshot_ref TEXT, new_snapshot_ref TEXT,
          truncated INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL
        )`)
        const columns = new Set((await db.execute('PRAGMA table_info(file_changes)')).rows.map(row => String(row.name)))
        // Old development snapshots lack trustworthy byte versions: visible, but unavailable.
        if (!columns.has('seq')) {
          await db.execute('ALTER TABLE file_changes ADD COLUMN seq INTEGER')
          await db.execute('UPDATE file_changes SET seq=rowid WHERE seq IS NULL')
        }
        if (!columns.has('old_hash')) await db.execute('ALTER TABLE file_changes ADD COLUMN old_hash TEXT')
        if (!columns.has('new_hash')) await db.execute('ALTER TABLE file_changes ADD COLUMN new_hash TEXT')
        if (!columns.has('turn_id')) await db.execute('ALTER TABLE file_changes ADD COLUMN turn_id TEXT')
        if (!columns.has('run_id')) await db.execute('ALTER TABLE file_changes ADD COLUMN run_id TEXT')
        if (!columns.has('tool_call_id')) await db.execute('ALTER TABLE file_changes ADD COLUMN tool_call_id TEXT')
        if (!columns.has('producer_child_session_id')) await db.execute('ALTER TABLE file_changes ADD COLUMN producer_child_session_id TEXT')
        if (!columns.has('producer_run_id')) await db.execute('ALTER TABLE file_changes ADD COLUMN producer_run_id TEXT')
        if (!columns.has('old_snapshot_ref')) await db.execute('ALTER TABLE file_changes ADD COLUMN old_snapshot_ref TEXT')
        if (!columns.has('new_snapshot_ref')) await db.execute('ALTER TABLE file_changes ADD COLUMN new_snapshot_ref TEXT')
        if (!columns.has('source')) await db.execute('ALTER TABLE file_changes ADD COLUMN source TEXT')
        if (!columns.has('command_job_id')) await db.execute('ALTER TABLE file_changes ADD COLUMN command_job_id TEXT')
        if (!columns.has('requires_explicit_revert')) await db.execute('ALTER TABLE file_changes ADD COLUMN requires_explicit_revert INTEGER NOT NULL DEFAULT 0')
        if (!columns.has('created_directories')) await db.execute('ALTER TABLE file_changes ADD COLUMN created_directories TEXT')
        if (!columns.has('path_key')) await db.execute('ALTER TABLE file_changes ADD COLUMN path_key TEXT')
        await db.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_file_changes_seq ON file_changes(seq)')
        await db.execute('CREATE INDEX IF NOT EXISTS idx_file_changes_session ON file_changes(tenant_id, session_id, seq)')
        await db.execute('CREATE INDEX IF NOT EXISTS idx_file_changes_session_status ON file_changes(tenant_id, session_id, status, seq)')
        await db.execute('CREATE INDEX IF NOT EXISTS idx_file_changes_path_key ON file_changes(path_key, seq)')
        await db.execute(`CREATE TRIGGER IF NOT EXISTS trg_file_changes_path_key_invalidate
          AFTER UPDATE OF path ON file_changes
          WHEN NEW.path != OLD.path AND NEW.path_key IS OLD.path_key
          BEGIN
            UPDATE file_changes SET path_key = NULL WHERE seq = NEW.seq;
          END`)
      })()
      schemas.set(db, pending)
      pending.catch(() => { if (schemas.get(db) === pending) schemas.delete(db) })
    }
    await pending
  }

  private async canExternalizeSnapshots(): Promise<boolean> {
    if (process.env.DATA_DIR?.trim()) return true
    const db = this.db
    let cached = persistentDbCache.get(db)
    if (!cached) {
      cached = db.execute('PRAGMA database_list')
        .then(res => {
          const main = res.rows.find(row => String(row.name) === 'main')
          const file = typeof main?.file === 'string' ? main.file.trim() : ''
          return Boolean(file && file !== ':memory:')
        })
        .catch(() => false)
      persistentDbCache.set(db, cached)
    }
    return cached
  }

  /** Heal rows inserted without path_key (legacy DBs or raw SQL updates).
   * Uses an O(1) index seek on idx_file_changes_path_key when no rows are NULL,
   * and updates by PRIMARY KEY (seq) so backfilling large legacy tables stays fast. */
  private async backfillMissingPathKeys(): Promise<void> {
    const missing = await this.db.execute('SELECT seq, path FROM file_changes WHERE path_key IS NULL')
    if (missing.rows.length === 0) return
    const statements = missing.rows.map(row => ({
      sql: 'UPDATE file_changes SET path_key=? WHERE seq=?',
      args: [storedPathIdentity(String(row.path)), Number(row.seq)] as InValue[],
    }))
    for (let i = 0; i < statements.length; i += 500) {
      await this.db.batch(statements.slice(i, i + 500), 'write')
    }
  }

  /** Call inside the shared file lock, after the actual filesystem mutation succeeded. */
  async record(tenantId: string, input: RecordChangeInput): Promise<FileChange> {
    await this.ensureTable()
    const oldBytes = input.oldContent !== null ? Buffer.byteLength(input.oldContent) : 0
    const newBytes = input.newContent !== null ? Buffer.byteLength(input.newContent) : 0
    const oldTooLarge = oldBytes > MAX_CHANGE_CONTENT_BYTES
    const newTooLarge = newBytes > MAX_CHANGE_CONTENT_BYTES
    const truncated = Boolean(input.truncated || oldTooLarge || newTooLarge)
    const oldHash = input.oldHash === undefined ? (input.truncated ? null : hashFileContent(input.oldContent)) : input.oldHash
    const newHash = input.newHash === undefined ? (input.truncated ? null : hashFileContent(input.newContent)) : input.newHash
    if (!truncated && (oldHash !== hashFileContent(input.oldContent) || newHash !== hashFileContent(input.newContent))) {
      throw new Error('File snapshot does not match the recorded byte version')
    }
    const canonicalPath = canonicalFilePathSync(input.path)
    const pathKey = storedPathIdentity(canonicalPath)
    let storedOldContent: string | null = oldTooLarge ? null : input.oldContent
    let storedNewContent: string | null = newTooLarge ? null : input.newContent
    let storedOldSnapshotRef = input.oldSnapshotRef ?? null
    let storedNewSnapshotRef = input.newSnapshotRef ?? null
    const writtenSnapshots: string[] = []
    if (!truncated && (oldBytes > INLINE_CHANGE_CONTENT_BYTES || newBytes > INLINE_CHANGE_CONTENT_BYTES) && await this.canExternalizeSnapshots()) {
      try {
        if (!storedOldSnapshotRef && storedOldContent !== null && oldBytes > INLINE_CHANGE_CONTENT_BYTES && oldHash) {
          storedOldSnapshotRef = writeTextSnapshot(storedOldContent, oldHash)
          writtenSnapshots.push(storedOldSnapshotRef)
          storedOldContent = null
        }
        if (!storedNewSnapshotRef && storedNewContent !== null && newBytes > INLINE_CHANGE_CONTENT_BYTES && newHash) {
          storedNewSnapshotRef = writeTextSnapshot(storedNewContent, newHash)
          writtenSnapshots.push(storedNewSnapshotRef)
          storedNewContent = null
        }
      } catch (error) {
        for (const ref of writtenSnapshots) discardSnapshot(ref)
        throw error
      }
    }
    try {
      const result = await this.db.execute({
        // One SQL statement allocates order, including in old development tables.
        sql: `INSERT INTO file_changes (seq, id, tenant_id, session_id, turn_id, run_id, path, path_key, kind, old_content, new_content, old_hash, new_hash, old_snapshot_ref, new_snapshot_ref, truncated, status, created_at, source, command_job_id, requires_explicit_revert, producer_child_session_id, producer_run_id, created_directories, tool_call_id)
          SELECT COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ? FROM file_changes RETURNING *`,
        args: [uuidv4(), tenantId, input.sessionId, input.turnId ?? null, input.runId ?? null, canonicalPath, pathKey, input.kind,
          storedOldContent, storedNewContent,
          oldHash, newHash, storedOldSnapshotRef, storedNewSnapshotRef, truncated ? 1 : 0, Date.now(),
          input.source ?? null, input.commandJobId ?? null, input.requiresExplicitRevert ? 1 : 0, input.producerChildSessionId ?? null, input.producerRunId ?? null,
          input.createdDirectories?.length ? JSON.stringify(input.createdDirectories) : null, input.toolCallId ?? null]
      })
      const recorded = rowToChange(result.rows[0])
      return {
        ...recorded,
        oldContent: oldTooLarge ? null : input.oldContent,
        newContent: newTooLarge ? null : input.newContent,
      }
    } catch (error) {
      for (const ref of writtenSnapshots) discardSnapshot(ref)
      throw error
    }
  }

  /** Externalize legacy inline text snapshots (> inlineBytes) to change-snapshots/
   * in bounded batches so existing databases can shrink on demand without blocking startup. */
  async externalizeInlineContents(options: { batchSize?: number; inlineBytes?: number } = {}): Promise<{ migratedRows: number; externalizedBytes: number }> {
    await this.ensureTable()
    if (!await this.canExternalizeSnapshots()) return { migratedRows: 0, externalizedBytes: 0 }
    const batchSize = Math.max(1, Math.min(options.batchSize ?? 200, 1000))
    const inlineBytes = options.inlineBytes ?? INLINE_CHANGE_CONTENT_BYTES
    let migratedRows = 0
    let externalizedBytes = 0
    for (;;) {
      const res = await this.db.execute({
        sql: `SELECT id, old_content, new_content, old_hash, new_hash, old_snapshot_ref, new_snapshot_ref
          FROM file_changes
          WHERE truncated = 0 AND (
            (old_content IS NOT NULL AND old_snapshot_ref IS NULL AND length(CAST(old_content AS BLOB)) > ?)
            OR (new_content IS NOT NULL AND new_snapshot_ref IS NULL AND length(CAST(new_content AS BLOB)) > ?)
          )
          ORDER BY seq ASC LIMIT ?`,
        args: [inlineBytes, inlineBytes, batchSize],
      })
      if (res.rows.length === 0) break
      const written: string[] = []
      const updates: Array<{ sql: string; args: InValue[] }> = []
      let batchBytes = 0
      try {
        for (const row of res.rows) {
          const id = String(row.id)
          let nextOldContent = row.old_content == null ? null : String(row.old_content)
          let nextNewContent = row.new_content == null ? null : String(row.new_content)
          let nextOldRef = row.old_snapshot_ref == null ? null : String(row.old_snapshot_ref)
          let nextNewRef = row.new_snapshot_ref == null ? null : String(row.new_snapshot_ref)
          let changed = false
          if (nextOldContent !== null && !nextOldRef) {
            const bytes = Buffer.byteLength(nextOldContent)
            if (bytes > inlineBytes) {
              const hash = row.old_hash == null ? hashFileContent(nextOldContent) : String(row.old_hash)
              nextOldRef = writeTextSnapshot(nextOldContent, hash)
              written.push(nextOldRef)
              nextOldContent = null
              batchBytes += bytes
              changed = true
            }
          }
          if (nextNewContent !== null && !nextNewRef) {
            const bytes = Buffer.byteLength(nextNewContent)
            if (bytes > inlineBytes) {
              const hash = row.new_hash == null ? hashFileContent(nextNewContent) : String(row.new_hash)
              nextNewRef = writeTextSnapshot(nextNewContent, hash)
              written.push(nextNewRef)
              nextNewContent = null
              batchBytes += bytes
              changed = true
            }
          }
          if (changed) {
            updates.push({
              sql: 'UPDATE file_changes SET old_content=?, new_content=?, old_snapshot_ref=?, new_snapshot_ref=? WHERE id=?',
              args: [nextOldContent, nextNewContent, nextOldRef, nextNewRef, id],
            })
          }
        }
        if (updates.length === 0) break
        await this.db.batch(updates, 'write')
        migratedRows += updates.length
        externalizedBytes += batchBytes
      } catch (error) {
        for (const ref of written) discardSnapshot(ref)
        throw error
      }
    }
    return { migratedRows, externalizedBytes }
  }

  async getById(id: string, tenantId: string): Promise<FileChange | null> {
    await this.ensureTable()
    const result = await this.db.execute({ sql: 'SELECT * FROM file_changes WHERE id=? AND tenant_id=?', args: [id, tenantId] })
    return result.rows[0] ? hydrateExternalizedText(rowToChange(result.rows[0])) : null
  }

  /** Only the selected history endpoints need bytes. Scope the lookup before
   * opening any snapshot, and don't duplicate text in the preview response. */
  async getPreviewById(id: string, tenantId: string, sessionId: string, side: 'before' | 'after' | 'both') {
    await this.ensureTable()
    const result = await this.db.execute({
      sql: `SELECT ${METADATA_COLUMNS},
        CASE WHEN length(CAST(old_content AS BLOB)) <= ? THEN old_content END AS old_content,
        CASE WHEN length(CAST(new_content AS BLOB)) <= ? THEN new_content END AS new_content
        FROM file_changes WHERE id=? AND tenant_id=? AND session_id=?`,
      args: [side === 'after' ? 0 : MAX_PREVIEW_BYTES, side === 'before' ? 0 : MAX_PREVIEW_BYTES, id, tenantId, sessionId],
    })
    if (!result.rows[0]) return null
    const change = rowToChange(result.rows[0])
    const before = side === 'after' ? undefined : await previewBytes(change.oldHash, change.oldContent, change.oldSnapshotRef)
    const after = side === 'before' || change.kind === 'delete' ? undefined : await previewBytes(change.newHash, change.newContent, change.newSnapshotRef)
    return { ...change, oldContent: null, newContent: null, snapshotPreview: { before, after } }
  }

  /** A watermark does not disclose another session's changes; it only prevents
   * a command observation from taking ownership of a cooperating writer's edit. */
  async latestSequence(): Promise<number> {
    await this.ensureTable()
    return Number((await this.db.execute('SELECT COALESCE(MAX(seq),0) AS seq FROM file_changes')).rows[0].seq)
  }

  async hasPathChangesAfter(filePath: string, sequence: number): Promise<boolean> {
    await this.ensureTable()
    await this.backfillMissingPathKeys()
    const identity = storedPathIdentity(filePath)
    const rows = await this.db.execute({ sql: 'SELECT 1 FROM file_changes WHERE path_key=? AND seq>? LIMIT 1', args: [identity, sequence] })
    return rows.rows.length > 0
  }

  /** Indexed metadata-only count for lock-free session status reconciliation. */
  async count(tenantId: string, sessionId: string): Promise<number> {
    await this.ensureTable()
    const res = await this.db.execute({
      sql: 'SELECT COUNT(*) AS n FROM file_changes WHERE tenant_id=? AND session_id=?',
      args: [tenantId, sessionId],
    })
    return Number(res.rows[0]?.n ?? 0)
  }

  /** Complete server-side scope; UI pagination must never define what "all" means. */
  async list(tenantId: string, sessionId: string, status?: ChangeStatus, createdAfter?: number): Promise<FileChange[]> {
    await this.ensureTable()
    let sql = 'SELECT * FROM file_changes WHERE tenant_id=? AND session_id=?'
    const args: InValue[] = [tenantId, sessionId]
    if (status) { sql += ' AND status=?'; args.push(status) }
    if (createdAfter !== undefined && Number.isFinite(createdAfter)) { sql += ' AND created_at > ?'; args.push(createdAfter) }
    sql += ' ORDER BY seq DESC'
    return (await this.db.execute({ sql, args })).rows.map(row => hydrateExternalizedText(rowToChange(row)))
  }

  /** Project before crossing the SQLite worker boundary: a single session may
   * include hundreds of file versions. Keep full reads for diff and rollback. */
  async listForDisplay(
    tenantId: string,
    sessionId: string,
    inlineBytes: number,
    options: ListForDisplayOptions = {},
  ): Promise<Array<FileChange & { deferredContent?: true }>> {
    await this.ensureTable()
    let where = 'tenant_id=? AND session_id=?'
    const args: InValue[] = [inlineBytes, tenantId, sessionId]
    if (options.status) { where += ' AND status=?'; args.push(options.status) }
    if (options.createdAfter !== undefined && Number.isFinite(options.createdAfter)) { where += ' AND created_at > ?'; args.push(options.createdAfter) }
    const rows = await this.db.execute({
      sql: `SELECT seq,id,tenant_id,session_id,turn_id,run_id,tool_call_id,
        producer_child_session_id,producer_run_id,path,kind,old_hash,new_hash,old_snapshot_ref,new_snapshot_ref,
        truncated,status,created_at,source,command_job_id,requires_explicit_revert,created_directories,deferred,
        CASE WHEN NOT deferred THEN old_content END AS old_content,
        CASE WHEN NOT deferred THEN new_content END AS new_content
        FROM (SELECT *, (
          (truncated = 0 AND (
            (old_content IS NULL AND old_snapshot_ref IS NOT NULL)
            OR (new_content IS NULL AND new_snapshot_ref IS NOT NULL)
          ))
          OR (coalesce(length(CAST(old_content AS BLOB)),0) + coalesce(length(CAST(new_content AS BLOB)),0) > ?)
        ) AS deferred
          FROM file_changes WHERE ${where}) ORDER BY seq DESC`,
      args,
    })
    return rows.rows.map(row => Number(row.deferred) ? { ...rowToChange(row), oldContent: null, newContent: null, deferredContent: true } : rowToChange(row))
  }

  private async batchPathMetadataHistory(pathKeys: readonly string[]): Promise<Map<string, Array<FileChange & { deferredContent: true }>>> {
    const grouped = new Map<string, Array<FileChange & { deferredContent: true }>>()
    if (pathKeys.length === 0) return grouped
    const res = await this.db.execute({
      sql: `SELECT ${METADATA_COLUMNS} FROM file_changes
        WHERE path_key IN (SELECT value FROM json_each(?))
        ORDER BY path_key ASC, seq ASC`,
      args: [JSON.stringify(pathKeys)],
    })
    for (const row of res.rows) {
      const key = String(row.path_key)
      let bucket = grouped.get(key)
      if (!bucket) { bucket = []; grouped.set(key, bucket) }
      bucket.push({ ...rowToChange(row), oldContent: null, newContent: null, deferredContent: true })
    }
    return grouped
  }

  private async pathMetadataHistory(pathKey: string): Promise<Array<FileChange & { deferredContent: true }>> {
    const res = await this.db.execute({
      sql: `SELECT ${METADATA_COLUMNS} FROM file_changes WHERE path_key=? ORDER BY seq ASC`,
      args: [pathKey],
    })
    return res.rows.map(row => ({ ...rowToChange(row), oldContent: null, newContent: null, deferredContent: true }))
  }

  /** Complete pending-file projection, independent of operation-log pagination. */
  async listNet(
    tenantId: string,
    sessionId: string,
    createdAfter?: number,
    options: ListNetOptions = {},
  ): Promise<Array<NetFileChange & { deferredContent?: true }>> {
    await this.ensureTable()
    await this.backfillMissingPathKeys()
    let pendingSql = `SELECT ${METADATA_COLUMNS} FROM file_changes WHERE tenant_id=? AND session_id=? AND status='pending'`
    const pendingArgs: InValue[] = [tenantId, sessionId]
    if (createdAfter !== undefined && Number.isFinite(createdAfter)) {
      pendingSql += ' AND created_at > ?'
      pendingArgs.push(createdAfter)
    }
    pendingSql += ' ORDER BY seq DESC'
    const selectedRows = (await this.db.execute({ sql: pendingSql, args: pendingArgs })).rows
    if (selectedRows.length === 0) return []

    const pathEntries: Array<{ pathKey: string; representativePath: string }> = []
    const seenKeys = new Set<string>()
    for (const row of selectedRows) {
      const rawPath = String(row.path)
      const pathKey = row.path_key == null ? storedPathIdentity(rawPath) : String(row.path_key)
      if (seenKeys.has(pathKey)) continue
      seenKeys.add(pathKey)
      pathEntries.push({ pathKey, representativePath: rawPath })
    }

    const historyByPathKey = await this.batchPathMetadataHistory(pathEntries.map(item => item.pathKey))

    type ProjectedEntry = { projected: NetFileChange; firstId: string; lastId: string }
    const nested = await mapWithConcurrency(pathEntries, NET_DISK_CONCURRENCY, async ({ pathKey, representativePath }): Promise<ProjectedEntry[]> => {
      const project = async (canonical?: string, lockIssue?: ProjectionIssue, contended = false): Promise<ProjectedEntry[]> => {
        const history = contended ? await this.pathMetadataHistory(pathKey) : (historyByPathKey.get(pathKey) ?? [])
        const ids = new Set(history.filter(change => change.tenantId === tenantId && change.sessionId === sessionId &&
          change.status === 'pending' && (createdAfter === undefined || change.createdAt > createdAfter)).map(change => change.id))
        const segments = partitionChangeHistory(history, ids)
        if (segments.length === 0) return []
        let fileIssue = lockIssue
        let currentHash: string | undefined
        if (!fileIssue) {
          try {
            // `canonicalFilePathAsync` preserves the on-disk casing on Windows so
            // it can still be used for actual I/O. Path identity comparisons,
            // however, are case-insensitive on Windows; compare normalized
            // identities here to avoid marking every file as changed solely
            // because the casing differs.
            if (!canonical || storedPathIdentity(canonical) !== pathKey) {
              fileIssue = 'path-changed'
            } else {
              const needsHash = segments.some(segment => {
                const last = segment.changes.at(-1)!
                const trusted = segment.changes.every(hasTrustedVersions)
                const later = history.some(change => change.seq > last.seq && change.status !== 'reverted')
                return trusted && !later
              })
              if (!needsHash) {
                await probeFilePresenceAsync(canonical)
              } else if (segments.every(segment => segment.changes.at(-1)!.newHash === 'missing')) {
                currentHash = (await probeFilePresenceAsync(canonical)) === 'missing' ? 'missing' : 'present-non-missing'
              } else {
                currentHash = await readFileHashAsync(canonical)
              }
            }
          } catch { fileIssue = 'unreadable' }
        }
        const entries: ProjectedEntry[] = []
        for (const segment of segments) {
          const first = segment.changes[0]
          const last = segment.changes.at(-1)!
          const trusted = segment.changes.every(hasTrustedVersions)
          const later = history.some(change => change.seq > last.seq && change.status !== 'reverted')
          const issue: ProjectionIssue | undefined = fileIssue ?? (!trusted ? 'snapshot-unavailable' : later ? 'later-change' :
            currentHash !== last.newHash ? 'disk-diverged' : segment.discontinuous ? 'discontinuous-history' : undefined)
          // Equality includes existence (missing != empty), and only a verified live
          // endpoint can disappear. Keep untrusted or broken chains reviewable.
          if (!issue && first.oldHash === last.newHash) continue
          const finalIssue = issue ?? (segment.changes.some(change => change.truncated && !change.oldSnapshotRef && !change.newSnapshotRef) ? 'snapshot-unavailable' : undefined)
          entries.push({ projected: projectSegment(segment, finalIssue), firstId: first.id, lastId: last.id })
        }
        return entries
      }
      try {
        return await withFileLocksAsync([representativePath], async ([canonical], { contended }) => project(canonical, undefined, contended))
      } catch (error) {
        // A retargeted/dangling/unreadable path must remain visible, not fail the panel.
        return await project(undefined, error instanceof Error && /target|symbolic link/.test(error.message) ? 'path-changed' : 'unreadable')
      }
    })

    const entries = nested.flat()
    if (entries.length === 0) return []
    entries.sort((a, b) => b.projected.seq - a.projected.seq)
    const endpointIds = [...new Set(entries.flatMap(entry => [entry.firstId, entry.lastId]))]

    if (options.initialDisplay) {
      const inlineBytes = options.inlineBytes ?? INLINE_CHANGE_CONTENT_BYTES
      const res = await this.db.execute({
        sql: `SELECT id, truncated, old_snapshot_ref, new_snapshot_ref,
          coalesce(length(CAST(old_content AS BLOB)), 0) AS old_bytes,
          coalesce(length(CAST(new_content AS BLOB)), 0) AS new_bytes,
          CASE WHEN old_content IS NOT NULL AND coalesce(length(CAST(old_content AS BLOB)), 0) <= ? THEN old_content END AS old_content,
          CASE WHEN new_content IS NOT NULL AND coalesce(length(CAST(new_content AS BLOB)), 0) <= ? THEN new_content END AS new_content
          FROM file_changes WHERE id IN (SELECT value FROM json_each(?))`,
        args: [inlineBytes, inlineBytes, JSON.stringify(endpointIds)],
      })
      const endpoints = new Map(res.rows.map(row => [String(row.id), row]))
      return entries.map(({ projected, firstId, lastId }) => {
        const firstRow = endpoints.get(firstId)
        const lastRow = endpoints.get(lastId)
        const firstTruncated = Number(firstRow?.truncated ?? 0) === 1
        const lastTruncated = Number(lastRow?.truncated ?? 0) === 1
        const oldBytes = Number(firstRow?.old_bytes ?? 0)
        const newBytes = Number(lastRow?.new_bytes ?? 0)
        const oldExternal = !firstTruncated && oldBytes === 0 && firstRow?.old_snapshot_ref != null
        const newExternal = !lastTruncated && newBytes === 0 && lastRow?.new_snapshot_ref != null
        const deferred = oldExternal || newExternal || (oldBytes + newBytes) > inlineBytes
        const { deferredContent: _ignored, ...base } = projected as NetFileChange & { deferredContent?: boolean }
        if (deferred) {
          return { ...base, oldContent: null, newContent: null, deferredContent: true as const }
        }
        return {
          ...base,
          oldContent: firstRow?.old_content == null ? null : String(firstRow.old_content),
          newContent: lastRow?.new_content == null ? null : String(lastRow.new_content),
        }
      })
    }

    const res = await this.db.execute({
      sql: `SELECT id, truncated, old_content, new_content, old_snapshot_ref, new_snapshot_ref
        FROM file_changes WHERE id IN (SELECT value FROM json_each(?))`,
      args: [JSON.stringify(endpointIds)],
    })
    const endpoints = new Map(res.rows.map(row => [String(row.id), row]))
    return entries.map(({ projected, firstId, lastId }) => {
      const firstRow = endpoints.get(firstId)
      const lastRow = endpoints.get(lastId)
      let oldContent = firstRow?.old_content == null ? null : String(firstRow.old_content)
      let newContent = lastRow?.new_content == null ? null : String(lastRow.new_content)
      let missing = false
      if (oldContent === null && Number(firstRow?.truncated ?? 0) !== 1 && firstRow?.old_snapshot_ref != null) {
        try { oldContent = readSnapshot(String(firstRow.old_snapshot_ref)).toString('utf8') }
        catch { missing = true }
      }
      if (newContent === null && Number(lastRow?.truncated ?? 0) !== 1 && lastRow?.new_snapshot_ref != null) {
        try { newContent = readSnapshot(String(lastRow.new_snapshot_ref)).toString('utf8') }
        catch { missing = true }
      }
      const { deferredContent: _ignored, ...base } = projected as NetFileChange & { deferredContent?: boolean }
      return { ...base, oldContent, newContent, ...(missing ? { truncated: true } : {}) }
    })
  }

  /** Validate the entire request before changing any row, and serialize with reverts. */
  async keepMany(tenantId: string, ids: readonly string[], sessionId?: string): Promise<number> {
    await this.ensureTable()
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length === 0) return 0
    const selected = await Promise.all(uniqueIds.map(id => this.getById(id, tenantId)))
    const invalid = () => Object.assign(new Error('改动不存在、不属于同一会话或已经撤回；未保留任何改动'), { statusCode: 409 })
    const expectedSession = sessionId ?? selected.find(change => change !== null)?.sessionId
    if (selected.some(change => !change || change.sessionId !== expectedSession || change.status === 'reverted')) throw invalid()
    return withFileLocks(selected.map(change => change!.path), async () => {
      // One atomic statement validates the full scope and updates it together.
      // JSON avoids SQLite's parameter limit without partial-update chunks.
      const result = await this.db.execute({
        sql: `WITH requested AS MATERIALIZED (SELECT value AS id FROM json_each(?)),
          eligible AS MATERIALIZED (SELECT id FROM file_changes WHERE tenant_id=? AND session_id=? AND status IN ('pending','kept') AND id IN (SELECT id FROM requested))
          UPDATE file_changes SET status='kept' WHERE id IN (SELECT id FROM eligible)
          AND (SELECT COUNT(*) FROM eligible)=(SELECT COUNT(*) FROM requested) RETURNING id`,
        args: [JSON.stringify(uniqueIds), tenantId, expectedSession!]
      })
      if (result.rows.length !== uniqueIds.length) throw invalid()
      return uniqueIds.length
    })
  }

  async markStatus(id: string, tenantId: string, status: ChangeStatus): Promise<FileChange | null> {
    await this.ensureTable()
    if (status === 'kept') {
      const existing = await this.getById(id, tenantId)
      if (!existing || existing.status === 'reverted') return existing
      await this.keepMany(tenantId, [id], existing.sessionId)
      return this.getById(id, tenantId)
    }
    const existing = await this.getById(id, tenantId)
    await this.db.execute({ sql: `UPDATE file_changes SET status=? WHERE id=? AND tenant_id=? AND status!='reverted'`, args: [status, id, tenantId] })
    if (status === 'reverted' && existing) discardChangeSnapshots(existing)
    return this.getById(id, tenantId)
  }

  async keepAll(tenantId: string, sessionId: string): Promise<number> {
    await this.ensureTable()
    const rows = await this.db.execute({
      sql: "SELECT id FROM file_changes WHERE tenant_id=? AND session_id=? AND status='pending'",
      args: [tenantId, sessionId],
    })
    return this.keepMany(tenantId, rows.rows.map(row => String(row.id)), sessionId)
  }

  private async markNetZeroReverted(tenantId: string, changes: readonly FileChange[]): Promise<void> {
    const result = await this.db.execute({
      sql: `WITH requested AS MATERIALIZED (SELECT value AS id FROM json_each(?)),
        eligible AS MATERIALIZED (SELECT id FROM file_changes WHERE tenant_id=? AND status!='reverted' AND id IN (SELECT id FROM requested))
        UPDATE file_changes SET status='reverted' WHERE id IN (SELECT id FROM eligible)
        AND (SELECT COUNT(*) FROM eligible)=(SELECT COUNT(*) FROM requested) RETURNING id`,
      args: [JSON.stringify(changes.map(change => change.id)), tenantId]
    })
    if (result.rows.length !== changes.length) throw new Error('改动状态已变化，零净变化回退未保存')
    for (const change of changes) discardChangeSnapshots(change)
  }

  private async selectRevertScope(tenantId: string, input: RevertBatchInput): Promise<{ ids?: string[]; selected: Array<FileChange | DirectoryChange | null> }> {
    let turns: Set<string> | undefined
    if (input.fromTurnId !== undefined) {
      if (input.ids !== undefined || input.createdAfter !== undefined) throw Object.assign(new Error('fromTurnId 不能与 ids 或 createdAfter 混用'), { statusCode: 400 })
      const runs = await rootRunStore.list(tenantId, input.sessionId)
      const first = runs.find(run => run.turnId === input.fromTurnId)
      if (!first) throw Object.assign(new Error('当前会话中不存在该轮次，不能按时间猜测回退范围'), { statusCode: 400 })
      turns = new Set(runs.filter(run => run.seq >= first.seq).map(run => run.turnId))
    }
    const ids = input.ids === undefined ? undefined : [...new Set(input.ids)]
    let selected: Array<FileChange | DirectoryChange | null> = ids === undefined
      ? [...await this.list(tenantId, input.sessionId, input.scope === 'all' ? undefined : 'pending', input.createdAfter),
        ...await this.directories.list(tenantId, input.sessionId, input.scope === 'all' ? undefined : 'pending', input.createdAfter)]
      : await Promise.all(ids.map(async id => await this.getById(id, tenantId) ?? await this.directories.get(id, tenantId)))
    if (turns) selected = selected.filter(change => change?.turnId && turns!.has(change.turnId))
    return { ids, selected }
  }

  async previewRevert(tenantId: string, input: RevertBatchInput): Promise<RevertPreviewResult> {
    const { selected } = await this.selectRevertScope(tenantId, input)
    return { total: selected.length, changes: selected.flatMap(change => !change || change.sessionId !== input.sessionId ? [] : [{
      id: change.id, path: change.path, status: change.status, turnId: change.turnId,
      source: change.source, requiresExplicitRevert: change.requiresExplicitRevert,
      ...('entryType' in change ? { entryType: change.entryType } : {}),
    }]) }
  }

  async revertBatch(tenantId: string, input: RevertBatchInput, options: { completeScope?: boolean } = {}): Promise<RevertBatchResult> {
    const { ids, selected } = await this.selectRevertScope(tenantId, input)
    const reviewedCommands = new Set(input.reviewedCommandChangeIds ?? [])
    const results: RevertResult[] = []
    const targets: Array<FileChange | DirectoryChange> = []
    const removedDirectories: string[] = []
    const unreviewedPaths = new Set<string>()
    selected.forEach((change, index) => {
      if (!change || change.sessionId !== input.sessionId) {
        results.push({ id: ids![index], path: '', status: 'unavailable', message: '改动不存在或不属于当前会话' })
      } else if (change.requiresExplicitRevert && (ids === undefined || options.completeScope) && !reviewedCommands.has(change.id) && change.status !== 'reverted') {
        results.push({ id: change.id, path: change.path, status: 'unavailable',
          ...('entryType' in change ? { entryType: change.entryType } : {}),
          message: '这是命令运行期间观察到的文件变化，可能包含并发编辑；请在改动面板审阅并明确选择后撤回' })
        unreviewedPaths.add(storedPathIdentity(change.path))
      } else targets.push(change)
    })
    if (targets.length === 0) return summarize(results)
    try {
      await withFileLocks(targets.map(change => change.path), async (canonicalPaths) => {
        const bucketOf = (change: FileChange | DirectoryChange) => {
          if (!('entryType' in change)) return 0
          return change.kind === 'delete' ? 2 : 1
        }
        const ordered = targets.map((change, index) => ({ change, canonical: canonicalPaths[index] }))
          .sort((a, b) => {
            const ba = bucketOf(a.change)
            const bb = bucketOf(b.change)
            if (ba !== bb) return ba - bb
            if (ba === 1) return b.canonical.length - a.canonical.length || a.canonical.localeCompare(b.canonical) || b.change.seq - a.change.seq
            if (ba === 2) return a.canonical.length - b.canonical.length || a.canonical.localeCompare(b.canonical) || b.change.seq - a.change.seq
            return a.canonical.localeCompare(b.canonical) || b.change.seq - a.change.seq
          })
        const blocked = new Set<string>()
        const selectedIds = new Set(targets.map(change => change.id))
        await this.backfillMissingPathKeys()
        const pendingScope = ids === undefined && input.scope !== 'all'
        const noOpChains = new Map<string, FileChange[]>()
        // Only whole, selected, globally contiguous chains can be marked reverted
        // without replaying temporary creates/deletes. Partial historical scopes
        // continue to restore their actual boundary snapshot.
        const filePathKeys = [...new Set(targets.filter(change => !('entryType' in change)).map(change => storedPathIdentity(change.path)))]
        const historyByPathKey = await this.batchPathMetadataHistory(filePathKeys)
        for (const pathKey of filePathKeys) {
          const history = historyByPathKey.get(pathKey) ?? []
          const liveIds = new Set(history.filter(change => selectedIds.has(change.id) && change.tenantId === tenantId &&
            change.sessionId === input.sessionId && change.status !== 'reverted' && (!pendingScope || change.status === 'pending')).map(change => change.id))
          for (const segment of partitionChangeHistory(history, liveIds)) {
            if (!segment.discontinuous && segment.changes.every(hasTrustedVersions) && segment.changes[0].oldHash === segment.changes.at(-1)!.newHash) {
              noOpChains.set(segment.changes.at(-1)!.id, segment.changes)
            }
          }
        }
        const handled = new Set<string>()
        for (const target of ordered) {
          if (handled.has(target.change.id)) continue
          const { canonical } = target
          // Re-read after waiting: another request may already have reverted this change.
          const change = 'entryType' in target.change ? await this.directories.get(target.change.id, tenantId) : await this.getById(target.change.id, tenantId)
          const base = { id: target.change.id, path: target.change.path, ...('entryType' in target.change ? { entryType: target.change.entryType } : {}) }
          if (!change || change.sessionId !== input.sessionId) {
            results.push({ ...base, status: 'unavailable', message: '改动不存在或不属于当前会话' })
            blocked.add(canonical)
            continue
          }
          if (change.status === 'reverted') { results.push({ ...base, status: 'already_reverted' }); continue }
          if (unreviewedPaths.has(storedPathIdentity(change.path))) {
            results.push({ ...base, status: 'unavailable', message: '该文件的回退范围包含尚未确认的命令改动，未部分恢复此文件' })
            blocked.add(canonical)
            continue
          }
          if (pendingScope && change.status !== 'pending') {
            results.push({ ...base, status: 'conflict', message: '改动已被保留，请刷新后选择需要撤回的范围' })
            blocked.add(canonical)
            continue
          }
          if (isDirectoryChange(change)) {
            try {
              if (change.kind === 'delete') {
                if (storedPathIdentity(change.path) !== storedPathIdentity(canonical)) {
                  results.push({ ...base, status: 'conflict', message: '目录路径的实际目标已变化，未恢复目录' })
                  blocked.add(canonical)
                  continue
                }
                const hasLater = await this.directories.hasPathChangesAfter(change.path, change.seq)
                if (blocked.has(canonical) || hasLater) {
                  results.push({ ...base, status: 'conflict', message: '该目录存在尚未撤回的较新改动，未恢复旧目录' })
                  blocked.add(canonical)
                  continue
                }
                let exists = true
                try {
                  fs.lstatSync(canonical)
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
                  exists = false
                }
                if (exists) {
                  results.push({ ...base, status: 'conflict', message: '目标路径已存在内容，未覆盖或重建目录' })
                  blocked.add(canonical)
                  continue
                }
                fs.mkdirSync(canonical, { recursive: false })
                await this.directories.markReverted(change.id, tenantId)
                results.push({ ...base, status: 'reverted' })
                continue
              }
              // Explicit mkdir receipts can own a parent of directories created
              // by subsequent file writes. Remove those proven empty children
              // before attempting their parent.
              const completed = new Set(results.filter(result => result.status === 'reverted' || result.status === 'already_reverted').map(result => result.id))
              removedDirectories.push(...removeCreatedEmptyDirectories(targets.filter(item => completed.has(item.id)).flatMap(item => item.createdDirectories ?? [])))
              const removed = removeCreatedEmptyDirectories([change.directory])
              removedDirectories.push(...removed)
              let missing = false
              try { fs.lstatSync(change.path) } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
                missing = true
              }
              if (!missing) results.push({ ...base, status: 'conflict', message: '目录包含保留的内容或目录身份已变化，未删除目录' })
              else {
                await this.directories.markReverted(change.id, tenantId)
                results.push({ ...base, status: removed.length ? 'reverted' : 'already_reverted' })
              }
            } catch (error) { results.push({ ...base, status: 'failed', message: `目录撤回失败：${error instanceof Error ? error.message : String(error)}` }) }
            continue
          }
          const noOp = noOpChains.get(change.id)
          // A missing snapshot belongs to this file, not to every later file in
          // the batch. Net-zero chains do not need their temporary byte copies.
          let oldVersionValid = Boolean(noOp), newVersionValid = Boolean(noOp)
          if (!noOp) {
            try {
              oldVersionValid = hashFileContent(change.oldSnapshotRef ? readSnapshot(change.oldSnapshotRef) : change.oldContent) === change.oldHash
              newVersionValid = hashFileContent(change.newSnapshotRef ? readSnapshot(change.newSnapshotRef) : change.newContent) === change.newHash
            } catch { /* report unavailable below and continue independent paths */ }
          }
          if (!noOp && (!change.oldHash || !change.newHash || !oldVersionValid || !newVersionValid)) {
            results.push({ ...base, status: 'unavailable', message: '未保存可验证的完整文件快照，无法自动撤回' })
            blocked.add(canonical)
            continue
          }
          let fileMutationApplied = false
          try {
            // A matching hash alone is insufficient (A→B→B or A→B→A→B).
            // Any later live operation on this physical file must be reverted first,
            // including operations owned by another session/tenant; reveal no owner data.
            const later = await this.db.execute({
              sql: `SELECT 1 FROM file_changes WHERE path_key=? AND seq>? AND status!='reverted' LIMIT 1`,
              args: [storedPathIdentity(change.path), change.seq]
            })
            // canonicalFilePathSync preserves the filesystem's spelling for
            // I/O, while storedPathIdentity applies Windows case folding for
            // comparisons. Compare identities here so `App.tsx` and `app.tsx`
            // are treated as the same target without rejecting every Windows
            // rollback because of casing.
            if (storedPathIdentity(change.path) !== storedPathIdentity(canonical)) {
              results.push({ ...base, status: 'conflict', message: '文件路径的实际目标已变化，未写入文件', expectedHash: change.newHash ?? undefined })
              blocked.add(canonical)
              continue
            }
            const current = readFileVersionSync(canonical)
            if (blocked.has(canonical) || later.rows.length > 0 || current.hash !== change.newHash) {
              results.push({ ...base, status: 'conflict', message: blocked.has(canonical) || later.rows.length > 0
                ? '该文件存在尚未撤回的较新改动，未覆盖后续版本'
                : '文件已被后续修改，当前版本与改动记录不一致', expectedHash: change.newHash ?? undefined, actualHash: current.hash })
              blocked.add(canonical)
              continue
            }
            if (noOp) {
              await this.markNetZeroReverted(tenantId, noOp)
              for (const item of [...noOp].reverse()) {
                handled.add(item.id)
                results.push({ id: item.id, path: item.path, status: 'reverted' })
              }
              continue
            }
            // No await between byte verification and the synchronous write.
            if (change.oldSnapshotRef) {
              const snapshot = readSnapshot(change.oldSnapshotRef)
              fs.mkdirSync(path.dirname(canonical), { recursive: true })
              fs.writeFileSync(canonical, snapshot)
            } else if (change.oldContent === null) {
              if (current.content !== null) fs.unlinkSync(canonical)
            } else {
              fs.mkdirSync(path.dirname(canonical), { recursive: true })
              fs.writeFileSync(canonical, change.oldContent, 'utf8')
            }
            fileMutationApplied = true
            await this.markStatus(change.id, tenantId, 'reverted')
            results.push({ ...base, status: 'reverted' })
          } catch (error) {
            blocked.add(canonical)
            results.push({ ...base, status: 'failed', message: `${fileMutationApplied ? '文件已恢复，但改动状态保存失败' : '撤回失败'}：${error instanceof Error ? error.message : String(error)}` })
          }
        }
      })
    } catch (error) {
      for (const change of targets) {
        if (!results.some(item => item.id === change.id)) results.push({ id: change.id, path: change.path, status: 'failed', message: `无法锁定文件：${error instanceof Error ? error.message : String(error)}` })
      }
    }
    // Retry already-reverted records as well: another file may have kept their
    // created parent nonempty in a previous partial batch.
    const successful = new Set(results.filter(result => result.status === 'reverted' || result.status === 'already_reverted').map(result => result.id))
    const directories = targets.filter(change => successful.has(change.id)).flatMap(change => change.createdDirectories ?? [])
    try { removedDirectories.push(...removeCreatedEmptyDirectories(directories)) } catch (error) {
      results.push({ id: '', path: '', status: 'failed', message: `空目录清理失败：${error instanceof Error ? error.message : String(error)}` })
    }
    if (ids === undefined || options.completeScope) {
      // A whole-turn rollback must not silently call itself complete while
      // directories created by its files remain. Explicit file-ID requests,
      // by contrast, need not remove a parent shared by unselected files.
      const reported = new Set(results.filter(result => result.entryType === 'directory').map(result => storedPathIdentity(result.path)))
      for (const directory of directories) {
        const identity = storedPathIdentity(directory.path)
        if (reported.has(identity)) continue
        const base = { id: `directory:${hashFileContent(directory.path).slice('sha256:'.length)}`, path: directory.path, entryType: 'directory' as const }
        try {
          fs.lstatSync(directory.path)
          results.push({ ...base, status: 'conflict', message: '本轮新建目录包含保留的内容或身份已变化，目录尚未撤回' })
          reported.add(identity)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            results.push({ ...base, status: 'failed', message: `无法确认目录回退状态：${error instanceof Error ? error.message : String(error)}` })
            reported.add(identity)
          }
        }
      }
    }
    return { ...summarize(results), removedDirectories }
  }
}
