import fs from 'node:fs'
import path from 'node:path'
import { createClient, type Client } from '@libsql/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as database from '../../sqlite/db.js'
import { up as createConversations } from '../../sqlite/migrations/001_initial.js'
import { up as createSessions } from '../../sqlite/migrations/009_add_sessions.js'
import { up as createIndex } from '../../sqlite/migrations/044_conversation_search_fts.js'
import { SQLiteConversationHistory } from '../history.js'
import { JSONLConversationHistory } from '../jsonl-history.js'
import { getWatermark, queryFts, queryIndexedRows } from '../search-index-repo.js'
import { isSessionIndexFresh, jsonlSessionFilePath, syncSessionIndex } from '../search-index-sync.js'

const ctx = { tenantId: 'integrity', sessionId: 'session' }
const { tenantId, sessionId } = ctx
type History = SQLiteConversationHistory | JSONLConversationHistory
let fixture: string, db: Client

beforeEach(async () => {
  const root = path.resolve('.e2e-tmp', 'search-sync-integrity')
  fs.mkdirSync(root, { recursive: true })
  fixture = fs.mkdtempSync(path.join(root, 'case-'))
  const file = path.join(fixture, 'agent.db')
  vi.stubEnv('DATA_DIR', file)
  vi.stubEnv('AETHER_HISTORY_DATA_DIR', file)
  db = createClient({ url: `file:${file.replace(/\\/g, '/')}` })
  await db.execute('PRAGMA journal_mode = WAL')
  vi.spyOn(database, 'getDb').mockReturnValue(db)
  await createConversations(db)
  await createSessions(db)
  await db.execute('ALTER TABLE sessions ADD COLUMN metadata TEXT')
  for (const column of ['message_id', 'model_id', 'reasoning_content', 'metadata']) {
    await db.execute(`ALTER TABLE conversations ADD COLUMN ${column} TEXT`)
  }
  await createIndex(db)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  db?.close()
  try {
    fs.rmSync(fixture, { recursive: true, force: true })
  } catch (error) {
    // On Windows libSQL can retain file handles until the Vitest worker exits.
    if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
})

const sync = (history: History, force = false) => syncSessionIndex(db, history, tenantId, sessionId, { force })
const fresh = (history: History) => isSessionIndexFresh(db, history, tenantId, sessionId)
const edit = (history: History, text: string) => history.updateMessageContent('first', tenantId, text, 1, undefined, sessionId)
const hits = async (term: string) => (await queryFts(db, tenantId, term)).map(row => row.messageId)
const snapshot = async () => ({ rows: await queryIndexedRows(db, tenantId), watermark: await getWatermark(db, tenantId, sessionId) })

async function seed(history: History) {
  await history.append({ id: 'first', role: 'user', content: 'original' }, ctx)
  await sync(history)
  expect(await fresh(history)).toBe(true)
  expect(await hits('original')).toEqual(['first'])
}

describe('SQLite search sync', () => {
  it.each(['edit', 'middle', 'tail', 'clear and append'])('invalidates and replaces stale hits after %s', async change => {
    const history = new SQLiteConversationHistory()
    await history.append({ id: 'first', role: 'user', content: 'original' }, ctx)
    await history.append({ id: 'middle', role: 'assistant', content: 'middle' }, ctx)
    await history.append({ id: 'tail', role: 'user', content: 'tail' }, ctx)
    await sync(history)
    expect(await fresh(history)).toBe(true)
    const expected: Record<string, string[]> = { original: ['first'], middle: ['middle'], tail: ['tail'] }
    for (const [term, ids] of Object.entries(expected)) expect(await hits(term)).toEqual(ids)

    if (change === 'edit') {
      await edit(history, 'modified')
      expected.original = []
      expected.modified = ['first']
    } else if (change === 'clear and append') {
      await history.clear(ctx, { tombstone: false })
      expect.soft(await fresh(history)).toBe(false)
      // No intervening sync: the new maximum id alone looks like a plain append.
      await history.append({ id: 'new', role: 'user', content: 'replacement' }, ctx)
      Object.assign(expected, { original: [], middle: [], tail: [], replacement: ['new'] })
    } else {
      await history.deleteMessage(change, tenantId, sessionId)
      expected[change] = []
    }
    expect.soft(await fresh(history)).toBe(false)
    await sync(history)
    expect(await fresh(history)).toBe(true)
    for (const [term, ids] of Object.entries(expected)) expect.soft(await hits(term), term).toEqual(ids)
  })
})

it('indexes appended JSONL blob bodies and multipart visible text, not private blocks', async () => {
  const history = new JSONLConversationHistory()
  await seed(history)
  const padding = '正文 '.repeat(4096)
  await history.append({ id: 'large', role: 'user', content: padding + 'bodymarker' }, ctx)
  await history.append({ id: 'parts', role: 'assistant', reasoningContent: 'reasonsecret', content: [
    { type: 'input_text', text: 'inlinemarker' },
    { type: 'thinking', thinking: padding + 'thoughtsecret' },
    { type: 'text', text: padding + 'nestedmarker' },
    { type: 'tool_use', input: { text: 'toolsecret' } },
  ] }, ctx)
  const raw = fs.readFileSync(jsonlSessionFilePath(tenantId, sessionId), 'utf8')
  expect(raw).toContain('storageBlobs')
  expect(raw).not.toMatch(/bodymarker|nestedmarker/)
  expect(await fresh(history)).toBe(false)
  await sync(history)
  expect(await fresh(history)).toBe(true)
  expect(await hits('original')).toEqual(['first'])
  expect.soft(await hits('bodymarker')).toEqual(['large'])
  for (const term of ['inlinemarker', 'nestedmarker']) expect.soft(await hits(term), term).toEqual(['parts'])
  for (const term of ['reasonsecret', 'thoughtsecret', 'toolsecret']) expect(await hits(term), term).toEqual([])
})

it('keeps the old watermark when an external body is unavailable and recovers without a forced rebuild', async () => {
  const history = new JSONLConversationHistory()
  await seed(history)
  const before = await snapshot()
  await history.append({ id: 'large', role: 'assistant', content: '大'.repeat(8192) + 'recovered' }, ctx)
  const original = fs.readFileSync
  const read = vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) => {
    if (String(file).endsWith('.gz')) throw new Error('missing blob')
    return original(file, options)
  })
  try {
    await expect(sync(history)).rejects.toThrow('missing blob')
    await expect(sync(history, true)).rejects.toThrow('missing blob')
    expect(await fresh(history)).toBe(false)
    expect(await snapshot()).toEqual(before)
  } finally { read.mockRestore() }
  expect((await sync(history)).status).toBe('indexed')
  expect(await hits('recovered')).toEqual(['large'])
  await history.updateMessageContent('large', tenantId, '大'.repeat(8192) + 'altered', 1, undefined, sessionId)
  expect((await sync(history)).status).toBe('rebuilt')
  expect(await hits('altered')).toEqual(['large'])
  expect(await hits('recovered')).toEqual([])
})

it('rejects legacy markers, distinguishes a larger rewrite from append, and removes both rows and marker on ENOENT', async () => {
  const history = new JSONLConversationHistory()
  await seed(history)
  await db.execute('UPDATE conversation_search_watermark SET source_revision=NULL')
  expect(await fresh(history)).toBe(false)
  expect((await sync(history)).status).toBe('rebuilt')
  const file = jsonlSessionFilePath(tenantId, sessionId)
  const text = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, text.replace('original', 'modified') + text.replaceAll('first', 'second').replace('original', 'another'))
  expect((await sync(history)).status).toBe('rebuilt')
  expect(await hits('original')).toEqual([])
  expect(await hits('modified')).toEqual(['first'])
  expect(await hits('another')).toEqual(['second'])
  fs.renameSync(file, file + '.moved')
  expect((await sync(history)).status).toBe('removed')
  expect(await snapshot()).toEqual({ rows: [], watermark: null })
})

it('does not treat EACCES on a JSONL archive as deletion', async () => {
  const history = new JSONLConversationHistory()
  await seed(history)
  const before = await snapshot()
  const denied = Object.assign(new Error('archive unavailable'), { code: 'EACCES' })
  const stat = vi.spyOn(fs, 'statSync').mockImplementationOnce(() => { throw denied })
  const result = await sync(history).catch(error => error)
  expect(stat).toHaveBeenCalledWith(jsonlSessionFilePath(tenantId, sessionId))
  stat.mockRestore()
  expect.soft(result).toBeInstanceOf(Error)
  expect(await snapshot()).toEqual(before)
  expect(await fresh(history)).toBe(true)
})

describe.each(['sqlite', 'jsonl'])('%s forced rebuild', backend => {
  const createHistory = () => backend === 'sqlite' ? new SQLiteConversationHistory() : new JSONLConversationHistory()

  it('rolls back FTS replacement when publishing the watermark fails', async () => {
    const history = createHistory()
    await seed(history)
    await edit(history, 'replacement')
    const before = await snapshot()
    // SQLite itself fails the write, whether the caller uses execute or batch.
    for (const op of ['INSERT', 'UPDATE']) {
      await db.execute(`CREATE TRIGGER fail_${op} BEFORE ${op} ON conversation_search_watermark
        BEGIN SELECT RAISE(ABORT, 'injected watermark failure'); END`)
    }
    await expect(sync(history, true)).rejects.toThrow(/injected watermark failure/)
    expect(await snapshot()).toEqual(before)
    expect(await hits('original')).toEqual(['first'])
    expect(await hits('replacement')).toEqual([])
    expect(await fresh(history)).toBe(false)
  })

  it('rejects a snapshot superseded between archive read and publication', async () => {
    const history = createHistory()
    await seed(history)
    await edit(history, 'intermediate')
    const before = await snapshot()
    const read = history.getArchive.bind(history)
    vi.spyOn(history, 'getArchive').mockImplementationOnce(async () => {
      const archive = await read(ctx)
      await edit(history, 'latest')
      return archive
    })
    const result = await sync(history, true).catch(error => error)
    expect((await read(ctx)).messages[0].content).toBe('latest')
    expect.soft(result).toBeInstanceOf(Error)
    expect.soft(await snapshot()).toEqual(before)
    expect.soft(await fresh(history)).toBe(false)
    await sync(history)
    expect(await fresh(history)).toBe(true)
    expect(await hits('latest')).toEqual(['first'])
    expect(await hits('intermediate')).toEqual([])
    expect(await hits('original')).toEqual([])
  })
})
