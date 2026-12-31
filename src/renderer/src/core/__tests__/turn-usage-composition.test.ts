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

test('partial composition uses only complete cache-reported entries and excludes incomplete subagent totals', () => {
  const parent: ChatMessage = {
    id: 'p1', role: 'assistant', content: '', thinking: '',
    tools: [
      {
        id: 't1', name: 'subagent_start', args: {}, status: 'done',
        subagent: { runId: 'r1', lastSeq: 1, status: 'succeeded', usage: { inputTokens: 500, outputTokens: 100, totalTokens: 600, cacheReadTokens: 300 } }
      },
      {
        id: 't2', name: 'subagent_start', args: {}, status: 'running',
        subagent: { runId: 'r2', lastSeq: 1, status: 'running', usage: { totalTokens: 400, unknown: true } }
      },
      {
        id: 't3', name: 'subagent_start', args: {}, status: 'running',
        subagent: { runId: 'r3', lastSeq: 1, status: 'running', usage: { unknown: true } }
      }
    ],
    items: [], status: 'streaming', createdAt: 1,
    usage: { promptTokens: 800, completionTokens: 200, totalTokens: 1000, cacheHitTokens: 600 }
  }
  const summary = summarizeTurnUsage([parent])
  expect(summary?.composition).toBeUndefined()
  expect(summary?.tokens).toBe(2000)
  expect(summary?.partialComposition).toEqual({
    input: 1300,
    hit: 900,
    output: 300,
    missingSubagents: 2,
    excludedSubagentTokens: 400,
    incompleteParent: false
  })
})

test('partial composition switches back to strict composition once all entries are complete and ignores uncached frames', () => {
  const completeParent: ChatMessage = {
    id: 'p1', role: 'assistant', content: '', thinking: '',
    tools: [
      {
        id: 't1', name: 'subagent_start', args: {}, status: 'done',
        subagent: { runId: 'r1', lastSeq: 2, status: 'succeeded', usage: { inputTokens: 500, outputTokens: 100, totalTokens: 600, cacheReadTokens: 300 } }
      }
    ],
    items: [], status: 'done', createdAt: 1,
    usage: { promptTokens: 800, completionTokens: 200, totalTokens: 1000, cacheHitTokens: 600 }
  }
  const done = summarizeTurnUsage([completeParent])
  expect(done?.composition).toEqual({ input: 1300, hit: 900 })
  expect(done?.partialComposition).toBeUndefined()

  expect(turn({ promptTokens: 800, completionTokens: 200 })?.partialComposition).toBeUndefined()
  const mixedParent = turn(
    { promptTokens: 800, completionTokens: 200, totalTokens: 1000, cacheHitTokens: 600 },
    { promptTokens: 400, completionTokens: 100, totalTokens: 500 }
  )
  expect(mixedParent?.composition).toBeUndefined()
  expect(mixedParent?.partialComposition).toEqual({
    input: 800,
    hit: 600,
    output: 200,
    missingSubagents: 0,
    excludedSubagentTokens: 0,
    incompleteParent: true
  })
})
