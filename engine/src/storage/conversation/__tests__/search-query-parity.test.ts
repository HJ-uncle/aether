import { createClient, type Client } from '@libsql/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConversationHistory } from '../../../core/agent-context/types.js'
import type { ConversationSearchEvent, ConversationSearchInput, SearchHitPayload } from '../../../api/http/routes/conversation-search.js'
import { up } from '../../sqlite/migrations/044_conversation_search_fts.js'
import { searchConversationSessionsHybrid } from '../hybrid-search.js'
import * as repo from '../search-index-repo.js'
import * as sync from '../search-index-sync.js'
import { extractRegexLiteralAnchor, selectIndexPrefilter } from '../search-text.js'

const tenant = 'test'
const session = 'single'
const watermark: repo.ConversationSearchWatermark = {
  tenantId: tenant, sessionId: session, backend: 'jsonl', fileSize: 1, byteOffset: 1,
  mtimeMs: 1, lastSeq: 1, completeness: 'complete', indexedAt: 1, status: 'ok',
}
let db: Client
const getFullHistory = vi.fn(async () => [{ id: 'live', role: 'user', content: 'live needle' }])
const history = { getFullHistory } as unknown as ConversationHistory

beforeEach(() => {
  db = createClient({ url: ':memory:' })
  getFullHistory.mockClear()
  vi.spyOn(sync, 'isSessionIndexFresh').mockResolvedValue(true)
})
afterEach(() => {
  vi.restoreAllMocks()
  db.close()
})

async function setup(contents: string[], preferTrigram = true) {
  await up(db, { preferTrigram })
  await repo.upsertWatermark(db, watermark)
  await repo.upsertSessionMessages(db, tenant, session, contents.map((content, i) => ({
    messageId: `m${i}`, role: 'user', content,
  })))
}

async function run(query: string, options: Partial<ConversationSearchInput> = {}, signal = new AbortController().signal) {
  const events: ConversationSearchEvent[] = []
  const hits: SearchHitPayload[] = []
  const result = await searchConversationSessionsHybrid(db, history, tenant, {
    query, sessionIds: [session], includeArchive: true, roles: ['user'], limit: 10, maxSnippetsPerSession: 10,
    start: null, matchMode: 'literal', caseMode: 'insensitive', timeoutMs: 15000, ...options,
  }, event => {
    events.push(event)
    if (event.type === 'hit') hits.push(event.data)
  }, signal)
  return { result, events, hits, ids: hits.flatMap(hit => hit.snippets.map(s => s.messageId)) }
}

describe('hybrid candidate parity', () => {
  it('never probes the archive index for compact-only requests', async () => {
    const execute = vi.spyOn(db, 'execute')
    expect((await run('needle', { includeArchive: false })).ids).toEqual(['live'])
    expect(execute).not.toHaveBeenCalled()
    expect(getFullHistory).toHaveBeenCalledOnce()
  })

  it('uses the actual unicode61 table despite stale trigram metadata', async () => {
    await setup(['xxAlphaBetaYY', '前后中文子串'], false)
    await db.execute("UPDATE conversation_search_meta SET value = 'trigram' WHERE key = 'fts_tokenizer'")
    expect(await repo.getFtsTokenizer(db)).toBe('unicode61')
    expect((await run('phabe')).ids).toEqual(['m0'])
    expect((await run('中文子', { matchMode: 'regex' })).ids).toEqual(['m1'])
    expect(getFullHistory).not.toHaveBeenCalled()
  })

  it('handles short astral terms and Unicode folds that SQL lower or MATCH cannot reproduce', async () => {
    await setup(['x😀a', 'K', 'ÉTÉ', 'hiİ', 'ſong', 'aa𐐀'])
    expect(selectIndexPrefilter('😀a', 'trigram')).toBe('short')
    expect((await run('😀a')).ids).toEqual(['m0'])
    expect((await run('k')).ids).toEqual(['m1'])
    expect((await run('été')).ids).toEqual(['m2'])
    expect((await run('hii')).ids).toEqual(['m3'])
    expect((await run('song', { matchMode: 'regex' })).ids).toEqual(['m4'])
    expect((await run('aa𐐨')).ids).toEqual(['m5'])
    expect((await run('aa𐐨', { caseMode: 'sensitive' })).ids).toEqual([])
    expect(getFullHistory).not.toHaveBeenCalled()
  })

  it('does not require escape bodies, optional astral code points or optional runs as regex anchors', async () => {
    await setup(['ab', 'abc', 'alpha', '😀a'])
    expect(extractRegexLiteralAnchor('😀a')).toBeNull()
    expect(extractRegexLiteralAnchor('alpha_\\d+')).toBe('alpha_')
    for (const query of ['^ab😀?$', '^abc{00}$', '^\\u0061b$', '^\\x61b$', '^(?<word>ab)(?:\\k<word>)?$']) {
      expect((await run(query, { matchMode: 'regex' })).ids, query).toEqual(['m0'])
    }
    expect(getFullHistory).not.toHaveBeenCalled()
  })

  it('rechecks the source after reading candidates and discards stale hits or stale misses', async () => {
    await setup(['indexed needle'])
    vi.mocked(sync.isSessionIndexFresh).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    expect((await run('needle')).ids).toEqual(['live'])
    vi.mocked(sync.isSessionIndexFresh).mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('source changed'))
    expect((await run('live')).ids).toEqual(['live'])
    expect(getFullHistory).toHaveBeenCalledTimes(2)
  })

  it('discards a changed index generation even when the current source is fresh', async () => {
    await setup(['indexed needle'], false)
    const original = repo.queryShortTerm
    vi.spyOn(repo, 'queryShortTerm').mockImplementationOnce(async (...args) => {
      const rows = await original(...args)
      await repo.upsertWatermark(db, { ...watermark, indexedAt: 2 })
      return rows
    })
    expect((await run('needle')).ids).toEqual(['live'])
  })

  it('finds an exact hit past 100000 false positives without truncating candidates', async () => {
    await setup([], false)
    await db.execute(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 100001)
      INSERT INTO conversation_messages_fts (tenant_id, session_id, message_id, role, content)
      SELECT 'test', 'single', i, 'user', CASE WHEN i = 100001 THEN 'Needle' ELSE 'needle' END FROM n`)
    expect((await run('Needle', { caseMode: 'sensitive' })).ids).toEqual(['100001'])
    expect(getFullHistory).not.toHaveBeenCalled()
  }, 20000)

  it('ranks later pages by BM25 and can cancel before the next page', async () => {
    await setup([...Array(520).fill('a long sentence mentioning needle once'), 'needle needle needle needle'])
    if (await repo.getFtsTokenizer(db) === 'trigram') {
      const expected = await repo.queryFts(db, tenant, 'needle', { includeBm25: true, limit: 1 })
      expect(expected[0].messageId).toBe('m520')
      const ranked = await run('needle', { sort: 'relevance' })
      expect(ranked.ids[0]).toBe(expected[0].messageId)
      expect(ranked.hits[0].totalMatches).toBe(521)
    }
    const controller = new AbortController()
    const original = repo.queryIndexedRows
    const pages = vi.spyOn(repo, 'queryIndexedRows').mockImplementationOnce(async (...args) => {
      const page = await original(...args)
      setImmediate(() => controller.abort())
      return page
    })
    const cancelled = await run('n.e', { matchMode: 'regex' }, controller.signal)
    expect(pages).toHaveBeenCalledOnce()
    expect(cancelled.result).toBeNull()
    expect(cancelled.events.map(event => event.type)).toEqual(['start'])
  })
})

it('reads legacy watermarks, clears omitted revisions and supports atomic replacement in a transaction', async () => {
  await setup(['old'])
  expect(await repo.getWatermark(db, tenant, session)).toEqual(watermark)
  await db.execute('ALTER TABLE conversation_search_watermark ADD COLUMN source_revision TEXT')
  const revised = { ...watermark, sourceRevision: 'r1' }
  await repo.upsertWatermark(db, revised)
  expect(await repo.getWatermark(db, tenant, session)).toEqual(revised)
  await repo.upsertWatermark(db, watermark)
  expect(await repo.getWatermark(db, tenant, session)).toEqual(watermark)
  const tx = await db.transaction('write')
  try {
    await repo.deleteSessionIndex(tx, tenant, session)
    await repo.deleteWatermark(tx, tenant, session)
    await repo.upsertSessionMessages(tx, tenant, session, [{ messageId: 'new', role: 'user', content: 'new' }], true)
    await repo.upsertWatermark(tx, revised)
    expect((await tx.execute('SELECT message_id FROM conversation_messages_fts')).rows).toEqual([{ message_id: 'new' }])
    expect((await tx.execute('SELECT source_revision FROM conversation_search_watermark')).rows[0].source_revision).toBe('r1')
  } finally {
    await tx.rollback()
  }
})
