import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import * as database from '../../sqlite/db.js'
import { LocalSqliteProcessClient } from '../../sqlite/local-process-client.js'
import { ChangeStore } from '../index.js'
import { INLINE_CHANGE_CONTENT_BYTES } from '../limits.js'
import { hashFileContent, readFileVersionSync, withFileLocks } from '../../../shared/file-version.js'
import { changeRoutes } from '../../../api/http/routes/changes.js'

let db: LocalSqliteProcessClient
let app: FastifyInstance
let store: ChangeStore
let fixture: string
const tenant = 'perf-tenant'
const session = 'perf-session'

beforeEach(async () => {
  fs.mkdirSync('.e2e-tmp', { recursive: true })
  fixture = fs.mkdtempSync(path.resolve('.e2e-tmp/changes-perf-'))
  vi.stubEnv('DATA_DIR', path.join(fixture, 'changes.db'))
  db = new LocalSqliteProcessClient({ url: `file:${path.join(fixture, 'changes.db')}` })
  vi.spyOn(database, 'getDb').mockReturnValue(db)
  store = new ChangeStore()
  app = Fastify()
  app.decorateRequest('authContext', null)
  app.addHook('onRequest', async request => { Object.assign(request, { authContext: { tenantId: tenant } }) })
  await app.register(changeRoutes)
})

afterEach(async () => {
  await app.close()
  const closed = await db.closeWithReceipt()
  expect(closed.healthy, closed.errors.join('; ')).toBe(true)
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  if (path.dirname(fixture) !== path.resolve('.e2e-tmp') || !path.basename(fixture).startsWith('changes-perf-')) {
    throw new Error('Unsafe fixture cleanup')
  }
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

async function writeTracked(file: string, content: string | null, sessionId = session) {
  return withFileLocks([file], async ([canonical]) => {
    const before = readFileVersionSync(canonical)
    if (content === null) fs.unlinkSync(canonical)
    else { fs.mkdirSync(path.dirname(canonical), { recursive: true }); fs.writeFileSync(canonical, content, 'utf8') }
    return store.record(tenant, {
      sessionId,
      path: canonical,
      kind: content === null ? 'delete' : 'write',
      oldContent: before.content?.toString('utf8') ?? null,
      newContent: content,
      oldHash: before.hash,
      newHash: hashFileContent(content),
    })
  })
}

describe('ChangeStore path_key index, initialDisplay deferral and text snapshot externalization', () => {
  it('uses idx_file_changes_path_key instead of full table scan and backfills legacy NULL path_key rows', async () => {
    const file = path.join(fixture, 'Ä-indexed.ts')
    await writeTracked(file, 'v1')
    await writeTracked(file, 'v2')

    const plan = await db.execute({
      sql: 'EXPLAIN QUERY PLAN SELECT seq, id, path, path_key FROM file_changes WHERE path_key IN (SELECT value FROM json_each(?)) ORDER BY path_key ASC, seq ASC',
      args: [JSON.stringify([file.toLowerCase()])],
    })
    const details = plan.rows.map(row => String(row.detail))
    expect(details.some(detail => detail.includes('idx_file_changes_path_key'))).toBe(true)
    expect(details.some(detail => detail === 'SCAN file_changes')).toBe(false)

    // Simulate legacy rows with missing path_key and mixed Unicode casing.
    await db.execute('UPDATE file_changes SET path_key = NULL')
    const projected = await store.listNet(tenant, session)
    expect(projected).toHaveLength(1)
    expect(projected[0]).toMatchObject({ oldContent: null, newContent: 'v2', isNew: true })

    const remainingNull = await db.execute('SELECT COUNT(*) AS n FROM file_changes WHERE path_key IS NULL')
    expect(Number(remainingNull.rows[0].n)).toBe(0)
  })

  it('externalizes >8 KiB text snapshots to change-snapshots/, defers on initialDisplay, hydrates on getById, and keeps reverted diffs inspectable', async () => {
    const file = path.join(fixture, 'large-component.tsx')
    const before = 'export const a = "' + '甲'.repeat(4000) + '"\n' // > 12 KiB UTF-8
    const after = 'export const b = "' + '乙'.repeat(5000) + '"\n' // > 15 KiB UTF-8
    expect(Buffer.byteLength(before)).toBeGreaterThan(INLINE_CHANGE_CONTENT_BYTES)
    expect(Buffer.byteLength(after)).toBeGreaterThan(INLINE_CHANGE_CONTENT_BYTES)
    fs.writeFileSync(file, before, 'utf8')

    const recorded = await writeTracked(file, after)
    expect(recorded.oldContent).toBe(before)
    expect(recorded.newContent).toBe(after)
    expect(recorded.truncated).toBe(false)
    expect(recorded.oldSnapshotRef).toBeTruthy()
    expect(recorded.newSnapshotRef).toBeTruthy()

    // Raw SQLite columns must be NULL (externalized), not storing the large text inline.
    const raw = await db.execute({ sql: 'SELECT old_content, new_content, old_snapshot_ref, new_snapshot_ref, truncated FROM file_changes WHERE id=?', args: [recorded.id] })
    expect(raw.rows[0].old_content).toBeNull()
    expect(raw.rows[0].new_content).toBeNull()
    expect(raw.rows[0].old_snapshot_ref).toBe(recorded.oldSnapshotRef)
    expect(raw.rows[0].new_snapshot_ref).toBe(recorded.newSnapshotRef)
    expect(Number(raw.rows[0].truncated)).toBe(0)

    // GET /changes?initialDisplay=1 and view=net&initialDisplay=1 defer content without loading snapshots.
    const listRes = (await app.inject(`/changes?sessionId=${session}&initialDisplay=1`)).json().data
    expect(listRes).toHaveLength(1)
    expect(listRes[0]).toMatchObject({ id: recorded.id, truncated: false, deferredContent: true, oldContent: null, newContent: null })

    const netRes = (await app.inject(`/changes?sessionId=${session}&initialDisplay=1&status=pending&view=net`)).json().data
    expect(netRes).toHaveLength(1)
    expect(netRes[0]).toMatchObject({ id: recorded.id, truncated: false, deferredContent: true, oldContent: null, newContent: null })
    expect(netRes[0].projectionIssue).toBeUndefined()

    // Full reads hydrate exact UTF-8 text from change-snapshots/.
    const detail = (await app.inject(`/changes/${recorded.id}?sessionId=${session}`)).json().data
    expect(detail.oldContent).toBe(before)
    expect(detail.newContent).toBe(after)
    expect(detail.truncated).toBe(false)

    // Revert restores exact bytes and retains externalized text snapshots for historical inspection.
    const reverted = await store.revertBatch(tenant, { sessionId: session })
    expect(reverted).toMatchObject({ reverted: 1, conflicts: 0, unavailable: 0, failed: 0 })
    expect(fs.readFileSync(file, 'utf8')).toBe(before)

    const afterRevert = await store.getById(recorded.id, tenant)
    expect(afterRevert?.status).toBe('reverted')
    expect(afterRevert?.oldContent).toBe(before)
    expect(afterRevert?.newContent).toBe(after)
  })

  it('migrates legacy inline >8 KiB rows via externalizeInlineContents without losing content', async () => {
    const file = path.join(fixture, 'legacy.ts')
    const small = await writeTracked(file, 'small')
    const legacyLarge = 'L'.repeat(INLINE_CHANGE_CONTENT_BYTES + 2048)
    // Simulate a legacy row that stored large text inline in SQLite.
    await db.execute({
      sql: 'UPDATE file_changes SET new_content=?, new_hash=?, new_snapshot_ref=NULL WHERE id=?',
      args: [legacyLarge, hashFileContent(legacyLarge), small.id],
    })
    fs.writeFileSync(file, legacyLarge, 'utf8')

    const stats = await store.externalizeInlineContents({ batchSize: 10 })
    expect(stats.migratedRows).toBe(1)
    expect(stats.externalizedBytes).toBe(Buffer.byteLength(legacyLarge))

    const raw = await db.execute({ sql: 'SELECT new_content, new_snapshot_ref FROM file_changes WHERE id=?', args: [small.id] })
    expect(raw.rows[0].new_content).toBeNull()
    expect(typeof raw.rows[0].new_snapshot_ref).toBe('string')

    const hydrated = await store.getById(small.id, tenant)
    expect(hydrated?.newContent).toBe(legacyLarge)
    expect(hydrated?.truncated).toBe(false)
  })
})
