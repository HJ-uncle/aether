import { expect, test } from 'vitest'
import type { ChatMessage } from '../engine/useChat'
import { summarizeTurnUsage } from '../../features/conversation/shared/turn-usage'
import { summarizeSubagentUsage } from '../../features/conversation/shared/usage'

function turn(...frames: Record<string, number>[]) {
  const messages: ChatMessage[] = frames.map((usage, index) => ({
    id: String(index), role: 'assistant', content: '', thinking: '', tools: [], items: [],
    status: 'done', createdAt: index + 1, usage
  }))
  return summarizeTurnUsage(messages)
}

const input = { promptTokens: 800, completionTokens: 200 }

test('turn composition keeps cache inside input and distinguishes a cold call from missing data', () => {
  const cold = { ...input, cacheHitTokens: 0 }
  const warm = { ...input, cacheHitTokens: 600 }
  expect(turn(cold)?.composition).toEqual({ input: 800, hit: 0 })
  expect(turn(warm, cold)).toMatchObject({ tokens: 2000, composition: { input: 1600, hit: 600 } })
  expect(turn(warm, input)?.composition).toBeUndefined()
  expect(turn({ ...warm, totalTokens: 1100 })?.composition).toBeUndefined()
  expect(turn({ ...warm, cacheHitTokens: 900 })?.composition).toEqual({ input: 800, hit: 800 })
})

test('unknown child usage cannot be drawn as output or a cache miss', () => {
  const usage = { inputTokens: 800, outputTokens: 200, totalTokens: 1000 }
  expect(summarizeSubagentUsage([{ usage }]).composition).toBeUndefined()
  expect(summarizeSubagentUsage([{ usage: { ...usage, cacheReadTokens: 0 } }]).composition).toEqual({ input: 800, hit: 0 })
  expect(summarizeSubagentUsage([{ usage: { ...usage, cacheReadTokens: 600, unknown: true } }]).composition).toBeUndefined()
})
