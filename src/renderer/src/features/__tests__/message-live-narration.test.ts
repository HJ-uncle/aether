import { describe, expect, it } from 'vitest'
import { sessionMessagePresentation, type SessionMessageSegment } from '../conversation/message-timeline'
import type { ToolCall } from '../../core/engine/useChat'

function tool(id: string, state: ToolCall['state']): ToolCall {
  return { id, name: 'read_file', args: { path: `${id}.ts` }, state }
}

describe('任务模式运行中保留最近一段说明', () => {
  it('后续工具启动时不撤走最近一段说明，并保持相邻工具在同一个过程块内', () => {
    const segments: SessionMessageSegment[] = [
      { kind: 'tools', key: 'tools:1', tools: [tool('t1', 'done')] },
      { kind: 'content', key: 'c1', text: '已经复现两个问题，准备核对桌面会话。', role: 'process' },
      { kind: 'tools', key: 'tools:2', tools: [tool('t2', 'running')] }
    ]
    const presentation = sessionMessagePresentation(segments, undefined, false, true, true)
    expect(presentation).toHaveLength(2)
    expect(presentation[0].kind).toBe('process')
    if (presentation[0].kind === 'process') {
      expect(presentation[0].segments).toHaveLength(1)
      expect(presentation[0].segments[0].kind).toBe('tools')
      if (presentation[0].segments[0].kind === 'tools') {
        expect(presentation[0].segments[0].tools.map(item => item.id)).toEqual(['t1', 't2'])
      }
    }
    expect(presentation[1]).toEqual({
      kind: 'content',
      key: 'final-result',
      text: '已经复现两个问题，准备核对桌面会话。',
      role: 'process'
    })
  })

  it('出现新说明后将旧说明归回过程原位，由新说明替换展示', () => {
    const segments: SessionMessageSegment[] = [
      { kind: 'tools', key: 'tools:1', tools: [tool('t1', 'done')] },
      { kind: 'content', key: 'c1', text: '第一段说明', role: 'process' },
      { kind: 'tools', key: 'tools:2', tools: [tool('t2', 'done')] },
      { kind: 'content', key: 'c2', text: '第二段说明' }
    ]
    const presentation = sessionMessagePresentation(segments, undefined, false, true, true)
    expect(presentation).toHaveLength(2)
    expect(presentation[0].kind).toBe('process')
    if (presentation[0].kind === 'process') {
      expect(presentation[0].segments.map(item => item.kind)).toEqual(['tools', 'content', 'tools'])
      expect(presentation[0].segments[1]).toMatchObject({ kind: 'content', text: '第一段说明' })
    }
    expect(presentation[1]).toEqual({ kind: 'content', key: 'final-result', text: '第二段说明' })
  })

  it('最终答案发布或任务结束后将中途说明归回过程，不与结果重复', () => {
    const segments: SessionMessageSegment[] = [
      { kind: 'tools', key: 'tools:1', tools: [tool('t1', 'done')] },
      { kind: 'content', key: 'c1', text: '中途排查说明', role: 'process' },
      { kind: 'tools', key: 'tools:2', tools: [tool('t2', 'done')] }
    ]
    const settled = sessionMessagePresentation(segments, undefined, { text: '已修复完成。' }, false, false)
    expect(settled.map(item => item.kind)).toEqual(['process', 'answer'])
    if (settled[0].kind === 'process') {
      expect(settled[0].segments.map(item => item.kind)).toEqual(['tools', 'content', 'tools'])
    }
    expect(settled[1]).toEqual({ kind: 'answer', key: 'final-result', text: '已修复完成。' })

    const endedWithoutFinal = sessionMessagePresentation(segments, undefined, false, false, false)
    expect(endedWithoutFinal.map(item => item.kind)).toEqual(['process'])
  })

  it('非流式任务模式（关闭 streamTaskBody）下不提前外置过程说明', () => {
    const segments: SessionMessageSegment[] = [
      { kind: 'tools', key: 'tools:1', tools: [tool('t1', 'done')] },
      { kind: 'content', key: 'c1', text: '过程说明', role: 'process' },
      { kind: 'tools', key: 'tools:2', tools: [tool('t2', 'running')] }
    ]
    const presentation = sessionMessagePresentation(segments, undefined, false, true, false)
    expect(presentation.map(item => item.kind)).toEqual(['process'])
  })
})
