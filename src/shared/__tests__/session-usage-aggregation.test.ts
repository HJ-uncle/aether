/** Session token accounting across legacy and aligned child snapshots; no Electron or engine. */
import { expect, test } from 'vitest'
import type { ChatMessage, ToolActivity } from '../../renderer/src/core/engine/useChat'
import type { SubagentRunV1 } from '../subagent'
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
