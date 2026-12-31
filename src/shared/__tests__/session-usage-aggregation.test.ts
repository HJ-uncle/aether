/** Session token accounting across legacy and aligned child snapshots; no Electron or engine. */
import { expect, test } from 'vitest'
import type { ChatMessage, ToolActivity } from '../../renderer/src/core/engine/useChat'
import type { SubagentRunV1 } from '../subagent'
import { attachSubagentRuns } from '../../renderer/src/core/engine/subagent-state'
import { usagePercentage } from '../../renderer/src/features/conversation/shared/usage-percentage'
import { subagentMeterData } from '../../renderer/src/features/collaboration/subagent-usage'
import { createSessionUsageAnchor, sessionUsageTotal } from '../../renderer/src/features/conversation/shared/session-usage'

function child(runId: string, totalTokens: number, lastSeq = 2): ToolActivity & { subagent: SubagentRunV1 } {
  return {
    id: runId, name: 'subagent', args: '{}', result: '', state: 'done',
    subagent: {
      schemaVersion: 1, runId, tenantId: 'tenant', rootSessionId: 'parent', parentSessionId: 'parent',
      parentConversationId: 'turn', parentMessageId: 'answer', parentToolCallId: runId,
      childSessionId: `${runId}-session`, task: 'fixture', description: 'fixture', modelId: 'fixture',
      status: 'succeeded', lastSeq, createdAt: 1, updatedAt: lastSeq, usage: { totalTokens }, toolCalls: []
    }
  }
}

function message(id: string, tools: ToolActivity[] = [], totalTokens = 0): ChatMessage {
  return { id, role: 'assistant', content: '', thinking: '', tools, items: [], status: 'done', createdAt: 1, usage: { totalTokens } }
}

const scalar = { totalTokens: 100, count: 1, unknown: 0 }

test('agent meter counts latest snapshots and resumed rounds once, without adding replay', () => {
  const first = child('first', 100)
  const resumed = child('second', 0)
  resumed.subagent.childSessionId = first.subagent.childSessionId
  resumed.subagent.usage = { inputTokens: 80, outputTokens: 20, cacheReadTokens: 60 }
  const usage = subagentMeterData([first, resumed, child('first', 70, 1)], [message('dup', [], 200)])
  expect(usage).toMatchObject({ total: 200, rounds: 2, partial: false })
  expect(usage?.summary.find(row => row.kind === 'cache_hit')?.tokens).toBe(60)
  first.subagent.usage = { unknown: true }
  expect(subagentMeterData([first])).toBeNull()
  expect(subagentMeterData([first, resumed])).toMatchObject({ total: 100, partial: true })
})

test('agent meter uses the independent transcript for published history and missing snapshots', () => {
  const history = [message('archived', [], 250)]
  expect(subagentMeterData([], history)?.total).toBe(250)
  expect(subagentMeterData([child('published', 90)], history, true)?.total).toBe(250)
})

test('late detail for a legacy scalar does not double its child total', () => {
  const anchor = createSessionUsageAnchor([], undefined, scalar)
  const messages = [message('recovered', [child('already-billed', 100), child('ambiguous', 25)])]
  expect(sessionUsageTotal([message('recovered', [child('already-billed', 100)])], anchor))
    .toMatchObject({ total: 100, subagentTotal: 100, unknownSubagents: 0 })
  expect(sessionUsageTotal(messages, anchor)).toMatchObject({ total: 100, subagentTotal: 100 })
})

test('initial display counts a finished child once before and after lazy hydration and session restore', () => {
  const parent = { promptTokens: 14_613_520, completionTokens: 35_805, totalTokens: 14_649_325 }
  const billed = { totalTokens: 1_522_647, count: 1, unknown: 0 }
  const run = child('finished', billed.totalTokens).subagent
  run.usage = { totalTokens: billed.totalTokens, inputTokens: 1_502_817, outputTokens: 19_830, cacheReadTokens: 1_426_446 }
  const page = [message('answer')]
  const anchor = createSessionUsageAnchor(page, parent, billed, [])
  expect(sessionUsageTotal(page, anchor).total).toBe(16_171_972)
  const restored = attachSubagentRuns(page, [run])
  const cached = createSessionUsageAnchor(restored, parent, billed, [])
  for (const baseline of [anchor, cached]) {
    const result = sessionUsageTotal(attachSubagentRuns(restored, [run]), baseline)
    expect(result).toMatchObject({ total: 16_171_972, subagentTotal: billed.totalTokens, unknownSubagents: 0 })
    const row = result.summary.find(item => item.kind === 'subagent_summary')!
    expect(usagePercentage(row, result.total, result.summary).value).toBe('9.4%')
    expect(row.breakdown?.map(item => [item.tokens, usagePercentage({ ...item, child: true }, result.total, result.summary).value]))
      .toEqual([[1_502_817, '98.7%'], [1_426_446, '94.9%'], [76_371, '5.1%'], [19_830, '1.3%']])
  }
})

test('partial history does not bill late IDs or expose complete percentages until all runs arrive', () => {
  const first = child('first', 60)
  first.subagent.usage = { totalTokens: 60, inputTokens: 50, outputTokens: 10 }
  const second = child('second', 40)
  second.subagent.usage = { totalTokens: 40, inputTokens: 30, outputTokens: 10 }
  const billed = { ...scalar, count: 2 }
  for (const runs of [[], [first.subagent, first.subagent]]) {
    const anchor = createSessionUsageAnchor([], undefined, billed, runs)
    const partial = sessionUsageTotal([message('page', [first])], anchor)
    expect(partial.subagentTotal).toBe(100)
    expect(partial.summary.find(row => row.kind === 'subagent_summary')?.breakdown?.[0].shareOf?.tokens).toBeNull()
    const complete = sessionUsageTotal([message('page', [first, second, first])], anchor)
    expect(complete.subagentTotal).toBe(100)
    expect(complete.summary.find(row => row.kind === 'subagent_summary')?.breakdown?.[0].shareOf?.tokens).toBe(100)
  }
})

test('a confirmed new turn counts once even when the previous session page has not loaded', () => {
  const restored = createSessionUsageAnchor([], undefined, scalar, [])!
  const anchor = { ...restored, newChildTurns: new Set(restored.newChildTurns).add('next') }
  const live = child('live', 25)
  live.subagent.parentConversationId = 'next'
  const later = child('live', 35, 3)
  later.subagent.parentConversationId = 'next'
  const messages = [message('new', [live, later, live])]
  expect(sessionUsageTotal(messages, anchor).subagentTotal).toBe(135)
  const historical = message('history', [child('old', 100)])
  expect(sessionUsageTotal([historical, ...messages], anchor).subagentTotal).toBe(135)
  expect(sessionUsageTotal([historical], restored).subagentTotal).toBe(100)
})

test('lazy coverage only advances the aggregate for complete, newer counters', () => {
  const anchor = createSessionUsageAnchor([], undefined, { ...scalar, unknown: 1 }, [])
  const stale = child('old', 70, 1)
  stale.subagent.usage = { inputTokens: 60, outputTokens: 10 }
  const earlier = sessionUsageTotal([message('loaded', [stale])], anchor)
  expect(earlier).toMatchObject({ subagentTotal: 100, unknownSubagents: 1 })
  expect(earlier.summary.find(row => row.kind === 'subagent_summary')?.breakdown).toBeUndefined()
  const advanced = sessionUsageTotal([message('loaded', [child('old', 110, 3), stale])], anchor)
  expect(advanced).toMatchObject({ subagentTotal: 110, unknownSubagents: 0 })
})

test('aligned coverage counts new run IDs once and adds only growth for covered IDs', () => {
  const anchor = createSessionUsageAnchor([], undefined, scalar, [child('covered', 100).subagent])
  const messages = [
    message('recovered', [child('covered', 100), child('new', 25)]),
    message('live', [child('covered', 110, 3), child('new', 25)])
  ]
  expect(sessionUsageTotal(messages, anchor)).toMatchObject({ total: 135, subagentTotal: 135 })
})

test('a legacy snapshot with no children can count new child IDs once', () => {
  const anchor = createSessionUsageAnchor([], undefined, { totalTokens: 0, count: 0, unknown: 0 })
  const messages = [message('live', [child('new', 25)]), message('repeat', [child('new', 25)])]
  expect(sessionUsageTotal(messages, anchor)).toMatchObject({ total: 25, subagentTotal: 25 })
})

test('ordinary parent messages still contribute with and without an anchor', () => {
  const loaded = [message('before', [], 30)]
  const anchor = createSessionUsageAnchor(loaded, { totalTokens: 50 })
  const messages = [...loaded, message('after', [], 20)]
  expect(sessionUsageTotal(messages, anchor)).toMatchObject({ total: 70, parentTotal: 70, subagentTotal: 0 })
  expect(sessionUsageTotal(messages)).toMatchObject({ total: 50, parentTotal: 50, subagentTotal: 0 })
})
