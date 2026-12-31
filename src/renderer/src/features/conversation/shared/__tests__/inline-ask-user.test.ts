import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reducePayload } from '@renderer/core/engine/chat-payload'
import { replayMessages } from '@renderer/core/engine/chat-history'
import { isVisibleToolActivity } from '@renderer/core/engine/task-plan'
import type { ChatMessage } from '@renderer/core/engine/useChat'
import {
  forgetInlineAskUserState,
  inlineAskStateStorageKey,
  parseNonBlockingAskUser,
  readInlineAskUserState,
  saveInlineAskUserState
} from '../InlineAskUserCard'

describe('parseNonBlockingAskUser', () => {
  it('normalizes single-question and batched non-blocking ask_user arguments', () => {
    const single = parseNonBlockingAskUser('call-1', JSON.stringify({
      blocking: false,
      question: '输出风格偏好',
      options: [{ label: '精简摘要', description: '只看结论' }, { label: '详细说明' }]
    }))
    expect(single).toMatchObject({
      kind: 'ask',
      toolCallId: 'call-1',
      toolName: 'ask_user',
      question: '输出风格偏好',
      groups: [{
        question: '输出风格偏好',
        multiSelect: false,
        allowInput: true,
        options: [{ label: '精简摘要', value: '精简摘要', description: '只看结论' }, { label: '详细说明', value: '详细说明' }]
      }]
    })

    const batched = parseNonBlockingAskUser('call-2', JSON.stringify({
      blocking: false,
      questions: [
        { header: '语言', question: '使用哪种语言？', options: ['中文', '英文'] },
        { header: '格式', question: '附带哪些内容？', options: ['摘要', '表格'], multiSelect: true }
      ]
    }))
    expect(batched?.groups).toHaveLength(2)
    expect(batched?.groups[0].tab).toBe('语言')
    expect(batched?.groups[1].multiSelect).toBe(true)
  })

  it('returns null for malformed JSON or incomplete options', () => {
    expect(parseNonBlockingAskUser('bad-1', '{broken')).toBeNull()
    expect(parseNonBlockingAskUser('bad-2', JSON.stringify({ question: '只有一个', options: ['仅一个'] }))).toBeNull()
  })
})

describe('inline ask_user localStorage persistence', () => {
  const store = new Map<string, string>()

  beforeEach(() => {
    store.clear()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value) },
      removeItem: (key: string) => { store.delete(key) }
    })
  })

  afterEach(() => {
    forgetInlineAskUserState('sess-1', 'local')
    vi.unstubAllGlobals()
  })

  it('persists answered/dismissed state per engine source and session, truncates summaries, and cleans up on delete', () => {
    const longSummary = '精'.repeat(250)
    saveInlineAskUserState('sess-1', 'call-a', { status: 'answered', summary: longSummary, updatedAt: 10 }, 'local')
    saveInlineAskUserState('sess-1', 'call-b', { status: 'dismissed', updatedAt: 20 }, 'local')

    const key = inlineAskStateStorageKey('sess-1', 'local')
    expect(store.has(key)).toBe(true)
    expect(readInlineAskUserState('sess-1', 'call-a', 'local')).toEqual({
      status: 'answered',
      summary: '精'.repeat(200),
      updatedAt: 10
    })
    expect(readInlineAskUserState('sess-1', 'call-b', 'local')).toEqual({
      status: 'dismissed',
      updatedAt: 20
    })
    expect(readInlineAskUserState('sess-1', 'call-a', 'remote')).toBeUndefined()

    forgetInlineAskUserState('sess-1', 'local')
    expect(store.has(key)).toBe(false)
    expect(readInlineAskUserState('sess-1', 'call-a', 'local')).toBeUndefined()
  })

  it('caps each session bucket to the latest 100 entries and survives corrupted JSON', () => {
    for (let i = 0; i < 105; i += 1) {
      saveInlineAskUserState('sess-1', `call-${i}`, { status: 'dismissed', updatedAt: i }, 'local')
    }
    const raw = JSON.parse(store.get(inlineAskStateStorageKey('sess-1', 'local')) ?? '{}') as Record<string, unknown>
    expect(Object.keys(raw)).toHaveLength(100)
    expect(raw['call-0']).toBeUndefined()
    expect(raw['call-104']).toBeDefined()

    store.set(inlineAskStateStorageKey('sess-1', 'local'), '{corrupted-json')
    expect(readInlineAskUserState('sess-1', 'call-104', 'local')).toBeUndefined()
  })
})

describe('non-blocking ask_user visibility through live stream, history replay, and cached snapshots', () => {
  it('keeps blocking ask_user hidden while revealing non-blocking ask_user in live stream and history replay', () => {
    const baseMessage: ChatMessage = {
      id: 'm1',
      role: 'assistant',
      content: '',
      thinking: '',
      tools: [],
      items: []
    }
    const afterBlocking = reducePayload(baseMessage, {
      toolStart: { id: 'ask-block', name: 'ask_user', args: JSON.stringify({ question: '确认发布？', options: ['是', '否'] }) }
    })
    expect(afterBlocking.tools[0]?.hidden).toBe(true)
    expect(isVisibleToolActivity(afterBlocking.tools[0]!)).toBe(false)

    // Non-blocking ask_user streamed with args -> start -> end must become visible
    let live = reducePayload(baseMessage, {
      toolArgs: { id: 'ask-nb', name: 'ask_user', args: '{"blocking":false,' }
    })
    live = reducePayload(live, {
      toolStart: {
        id: 'ask-nb',
        name: 'ask_user',
        args: JSON.stringify({ blocking: false, question: '偏好？', options: ['精简', '详细'] })
      }
    })
    live = reducePayload(live, {
      toolEnd: {
        id: 'ask-nb',
        name: 'ask_user',
        result: '已向用户展示非阻塞补充问题',
        metadata: { status: 'succeeded', askUserMode: 'non_blocking' }
      }
    })
    expect(live.tools[0]?.hidden).toBeUndefined()
    expect(isVisibleToolActivity(live.tools[0]!)).toBe(true)

    // History replay reveals non-blocking ask_user and keeps blocking ask_user hidden
    const replayed = replayMessages([
      { id: 'u1', role: 'user', content: '帮我处理' },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        toolCall: { id: 'ask-h-block', name: 'ask_user', args: { question: '阻塞题', options: ['A', 'B'] } }
      },
      {
        id: 't1',
        role: 'tool',
        toolCallId: 'ask-h-block',
        content: '用户选择了 A',
        metadata: { status: 'succeeded' }
      },
      {
        id: 'a2',
        role: 'assistant',
        content: '',
        toolCall: { id: 'ask-h-nb', name: 'ask_user', args: { blocking: false, question: '可选题', options: ['X', 'Y'] } }
      },
      {
        id: 't2',
        role: 'tool',
        toolCallId: 'ask-h-nb',
        content: '已展示非阻塞问题',
        metadata: { status: 'succeeded', askUserMode: 'non_blocking' }
      }
    ], 'sess-vis')
    const tools = replayed.flatMap(msg => msg.tools)
    const blockingTool = tools.find(t => t.id === 'ask-h-block')
    const nonBlockingTool = tools.find(t => t.id === 'ask-h-nb')
    expect(blockingTool?.hidden).toBe(true)
    expect(isVisibleToolActivity(blockingTool!)).toBe(false)
    expect(nonBlockingTool?.hidden).toBeUndefined()
    expect(isVisibleToolActivity(nonBlockingTool!)).toBe(true)

    // Defense-in-depth for stale cached snapshots that stored hidden: true
    expect(isVisibleToolActivity({
      name: 'ask_user',
      hidden: true,
      metadata: { askUserMode: 'non_blocking' }
    })).toBe(true)
  })
})
