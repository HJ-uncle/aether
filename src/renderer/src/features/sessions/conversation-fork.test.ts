import { expect, test } from 'vitest'
import { findForkOriginAnchorIndex } from './conversation-fork'
import type { SessionTaskForkOrigin } from './state'

const legacy: SessionTaskForkOrigin = {
  sourceSessionId: 'parent', sourceTitle: 'Parent', forkedAt: 50, inheritedTurnCount: 2
}
const mapped = { ...legacy, mappedAssistantMessageId: 'a2', mappedRunId: 'r2', mappedTurnId: 't2' }
const turn = (n: number, createdAt = n * 20) => [
  { role: 'user' as const, id: `u${n}`, conversationId: `t${n}`, createdAt },
  { role: 'assistant' as const, id: `a${n}`, conversationId: `t${n}`, runId: `r${n}`, createdAt: createdAt + 1 }
]
const messages = [...turn(1), ...turn(2), ...turn(3), ...turn(4)]
const page = {
  completeFromStart: true,
  turns: [1, 2, 3, 4].map(n => ({ userMessageId: `u${n}` })),
  loadedTurnIds: ['u3', 'u4']
}

test('a mapped divider waits for its reply, never substituting a page-relative turn, user or latest reply', () => {
  expect(findForkOriginAnchorIndex(messages.slice(4), mapped, page)).toBe(-1)
  expect(findForkOriginAnchorIndex(messages.slice(0, 3), mapped)).toBe(-1)
  expect(findForkOriginAnchorIndex([...turn(1), ...turn(3), ...turn(4)], mapped)).toBe(-1)
  expect(findForkOriginAnchorIndex(messages.slice(2), mapped, { ...page, loadedTurnIds: ['u2'] })).toBe(1)
  expect(findForkOriginAnchorIndex(messages, { ...mapped, inheritedTurnCount: 4 })).toBe(3)
})

test('replay preserves physical anchors merged into segments or deferred bodies before looser matches', () => {
  const merged = { ...turn(2)[1], id: 'segment:2', runId: undefined, conversationId: undefined }
  const later = { ...turn(3)[1], runId: 'r2' }
  expect(findForkOriginAnchorIndex([{ ...merged, historyTextRows: [{ id: 'a2', start: 8 }] }, later], mapped)).toBe(0)
  expect(findForkOriginAnchorIndex([{ ...merged, deferredContent: { sessionId: 'branch', bytes: 100, messageIds: ['a2'] } }, later], mapped)).toBe(0)
  expect(findForkOriginAnchorIndex(messages, { ...legacy, mappedRunId: 'r2' })).toBe(3)
  expect(findForkOriginAnchorIndex(messages, { ...legacy, mappedTurnId: 't2' })).toBe(3)
})

test('legacy counts require the entire inherited prefix, not a trailing page, partial turn or compacted snapshot', () => {
  expect(findForkOriginAnchorIndex([...turn(2), ...turn(3, 44)], legacy, page)).toBe(-1)
  expect(findForkOriginAnchorIndex(messages, legacy, { ...page, completeFromStart: false })).toBe(-1)
  expect(findForkOriginAnchorIndex(messages.slice(0, 2), legacy)).toBe(-1)
  expect(findForkOriginAnchorIndex(messages.slice(0, 3), legacy)).toBe(-1)
  expect(findForkOriginAnchorIndex(messages, legacy, { ...page, loadedTurnIds: ['u1', 'u2'] })).toBe(3)
  expect(findForkOriginAnchorIndex(messages, legacy)).toBe(3)
})

test('missing, stale or invalid legacy counts cannot shift the divider onto a post-fork task', () => {
  expect(findForkOriginAnchorIndex([...turn(1), ...turn(3)], legacy)).toBe(-1)
  for (const inheritedTurnCount of [0, 1.5, 3, 4, 100, undefined]) {
    expect(findForkOriginAnchorIndex(messages, { ...legacy, inheritedTurnCount })).toBe(-1)
  }
})
