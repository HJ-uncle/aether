import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '../../../core/agent-context/types.js'
import { CLEARED_TOOL_EVIDENCE_KEY, CLEARED_TOOL_RESULT } from '../../../core/utils/tool-evidence.js'
import { JSONLConversationHistory } from '../jsonl-history.js'

const ctx = { tenantId: 'test', sessionId: 'fork' }
const expected = { firstId: 'question', anchorId: 'answer', watermark: 4 }
const inherited: Array<Message & { conversationId?: string }> = [
  { id: 'summary', role: 'system', content: 'summary', metadata: { isCompactSummary: true } },
  { id: 'question', role: 'user', content: 'question', conversationId: 'turn', modelInputContent: 'snapshot' },
  { id: 'tool', role: 'tool', content: 'evidence '.repeat(20_000), tokens: 9000, toolCallId: 'new-call' },
  { id: 'answer', role: 'assistant', content: 'response', usage: { promptTokens: 10, completionTokens: 3, totalTokens: 13 } },
]
const prefix: Message[] = [
  { id: 'old-user', role: 'user', content: 'before summary' },
  { id: 'old-reply', role: 'assistant', content: 'old reply' },
]
let folder: string, file: string, history: JSONLConversationHistory
beforeEach(() => {
  const root = path.resolve('.e2e-tmp/jsonl-fork-archive')
  fs.mkdirSync(root, { recursive: true })
  folder = fs.mkdtempSync(path.join(root, 'fixture-'))
  vi.stubEnv('AETHER_HISTORY_DATA_DIR', path.join(folder, 'test.db'))
  file = path.join(folder, 'sessions', ctx.tenantId, 'fork.jsonl')
  history = new JSONLConversationHistory()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
})
const rows = () => fs.readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
const ids = (messages: Message[]) => messages.map(msg => msg.id)

describe('JSONL fork archive', () => {
  it('keeps pinned messages and cleared tools separate from the archive in a new fork', async () => {
    await history.writeForkedSession(ctx, [...prefix, ...inherited], {
      retainedIds: ['old-user'],
      clearedTools: new Map([['tool', { id: 'old-tool', role: 'tool', content: CLEARED_TOOL_RESULT, tokens: 17 }]]),
    })
    const model = await history.getFullHistory(ctx)
    expect(ids(model)).toEqual(['summary', 'old-user', 'question', 'tool', 'answer'])
    expect(model[3]).toMatchObject({ content: CLEARED_TOOL_RESULT, tokens: 17,
      metadata: { [CLEARED_TOOL_EVIDENCE_KEY]: { messageId: 'tool', toolCallId: 'new-call' } } })
    const archive = await history.getArchive(ctx)
    expect(ids(archive.messages)).toEqual(['old-user', 'old-reply', 'question', 'tool', 'answer'])
    expect(archive.messages[3]).toMatchObject({ content: inherited[2].content, tokens: 9000 })
    expect(rows().slice(-2)).toMatchObject([{ uuid: 'answer', dbSeq: 6 }, { type: 'update', dbSeq: 0, targetUuid: 'tool' }])
  })

  it('preserves inherited micro-compaction, tail edits, cuts, deletions, charges and concurrent appends', async () => {
    await history.writeForkedSession(ctx, inherited)
    await history.microCompactToolResults(ctx, { keepRecent: 0 })
    await history.append({ id: 'remove', role: 'user', content: 'removed' }, ctx)
    await history.deleteMessage('remove', ctx.tenantId, ctx.sessionId)
    await history.append({ id: 'cut', role: 'assistant', content: 'cut', usage: { totalTokens: 77 } }, ctx)
    await history.deleteMessagesAfterId(5, ctx.sessionId, ctx.tenantId)
    await history.append({ id: 'tail', role: 'user', content: 'first' }, ctx)
    await history.updateMessageContent('tail', ctx.tenantId, 'edited', 5, undefined, ctx.sessionId)
    const usage = await history.getSessionUsage(ctx)
    expect(usage.totalTokens).toBe(13)
    const [changed] = await Promise.all([
      history.prependForkArchive(ctx, prefix, expected),
      new JSONLConversationHistory().append({ id: 'next', role: 'assistant', content: 'new' }, ctx),
    ])
    expect(changed).toBe(true)
    expect(await history.prependForkArchive(ctx, prefix, expected)).toBe(false)
    const restarted = new JSONLConversationHistory()
    const model = await restarted.getFullHistory(ctx)
    expect(ids(model)).toEqual(['summary', 'question', 'tool', 'answer', 'tail', 'next'])
    expect(model[0].metadata.compactionLeafSeq).toBe(2)
    expect(model[1].modelInputContent).toBe('snapshot')
    expect(model[2].content).toBe(CLEARED_TOOL_RESULT)
    expect(model[4].content).toBe('edited')
    expect(model[5]).toMatchObject({ dbId: 10 })
    const archive = await restarted.getArchive(ctx)
    expect(ids(archive.messages)).toEqual(['old-user', 'old-reply', 'question', 'tool', 'answer', 'tail', 'next'])
    expect(archive.messages[3].content).toBe(inherited[2].content)
    expect(await restarted.getSessionUsage(ctx)).toEqual(usage)
    expect(rows().find(row => row.scope === 'truncate').afterSeq).toBe(7)
  })

  it('preserves a newer summary over the original anchor', async () => {
    await history.writeForkedSession(ctx, inherited)
    for (let i = 0; i < 8; i++) await history.append({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', content: `m${i}`, tokens: 2 }, ctx)
    await history.compress(ctx, async () => 'later summary', 2)
    const before = await history.getFullHistory(ctx)
    expect(ids(before)).not.toContain('answer')
    expect(await history.prependForkArchive(ctx, prefix, expected)).toBe(true)
    const after = await history.getFullHistory(ctx)
    expect(ids(after)).toEqual(ids(before))
    expect(after[0].metadata.compactionLeafSeq).toBe(before[0].metadata.compactionLeafSeq + prefix.length)
    expect(ids((await history.getArchive(ctx)).messages)).toContain('answer')
  })

  it.each(['first', 'anchor', 'watermark', 'edit', 'deleted', 'turn', 'cut', 'collision'])('leaves an unsafe fork intact: %s', async kind => {
    await history.writeForkedSession(ctx, inherited)
    const guard = { ...expected }
    if (kind === 'first') guard.firstId = 'other'
    if (kind === 'anchor') guard.anchorId = 'other'
    if (kind === 'watermark') guard.watermark++
    if (kind === 'edit') await history.updateMessageContent('tool', ctx.tenantId, CLEARED_TOOL_RESULT, 1, undefined, ctx.sessionId)
    if (kind === 'deleted') await history.deleteMessage('answer', ctx.tenantId, ctx.sessionId)
    if (kind === 'turn') await history.deleteByConversationId('turn', ctx.tenantId, ctx.sessionId)
    if (kind === 'cut') await history.deleteMessagesAfterId(3, ctx.sessionId, ctx.tenantId)
    const before = fs.readFileSync(file)
    expect(await history.prependForkArchive(ctx, kind === 'collision' ? [inherited[1]] : prefix, guard)).toBe(false)
    expect(fs.readFileSync(file).equals(before)).toBe(true)
    expect(fs.readdirSync(path.dirname(file))).toEqual(['fork.jsonl'])
  })

  it.each(['{"truncated":', 'broken\n', '{}\n'])('never drops an unreadable line: %s', async damaged => {
    await history.writeForkedSession(ctx, inherited)
    fs.appendFileSync(file, damaged)
    const before = fs.readFileSync(file)
    await expect(history.prependForkArchive(ctx, prefix, expected)).rejects.toThrow(/conversation row/)
    expect(fs.readFileSync(file).equals(before)).toBe(true)
    expect(fs.readdirSync(path.dirname(file))).toEqual(['fork.jsonl'])
  })

  it('does not transform a damaged tool archive reference into a successful repair', async () => {
    await history.writeForkedSession(ctx, inherited)
    await history.microCompactToolResults(ctx, { keepRecent: 0 })
    const data = rows()
    data.at(-1).archiveReference.contentHash = '0'.repeat(64)
    const before = data.map(row => JSON.stringify(row) + '\n').join('')
    fs.writeFileSync(file, before)
    expect(await history.prependForkArchive(ctx, prefix, expected)).toBe(false)
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
  })

  it('keeps the old file and permits retry after an atomic replacement failure', async () => {
    await history.writeForkedSession(ctx, inherited)
    const before = fs.readFileSync(file)
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('rename failed'))
    await expect(history.prependForkArchive(ctx, prefix, expected)).rejects.toThrow('rename failed')
    expect(fs.readFileSync(file).equals(before)).toBe(true)
    expect(fs.readdirSync(path.dirname(file))).toEqual(['fork.jsonl'])
    expect(await history.prependForkArchive(ctx, prefix, expected)).toBe(true)
  })
})
