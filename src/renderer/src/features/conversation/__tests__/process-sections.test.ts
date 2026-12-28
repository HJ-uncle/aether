import { describe, expect, it } from 'vitest'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { hasRunningProcessSection, latestProcessSection, sessionProcessSections, type ProcessItem } from '../process-sections'

function makeTool(id: string, state: ToolActivity['state'] = 'done'): ToolActivity {
  return {
    id,
    name: 'read_file',
    args: '{}',
    state
  }
}

describe('hasRunningProcessSection / latestProcessSection', () => {
  it('returns false when there are no process sections (empty turn or text-only / silent plan_update)', () => {
    const sections = sessionProcessSections([])
    expect(latestProcessSection(sections, false)).toBeUndefined()
    expect(hasRunningProcessSection(sections, false)).toBe(false)
    expect(hasRunningProcessSection(sections, true)).toBe(false)
  })

  it('returns false for thinking-only sections regardless of thinking visibility (no collapsible running header)', () => {
    const items: ProcessItem[] = [
      { kind: 'thinking', key: 'thinking:0', text: '正在核对模型配置' }
    ]
    const sections = sessionProcessSections(items)
    expect(latestProcessSection(sections, false)).toBeUndefined()
    expect(latestProcessSection(sections, true)?.key).toBe('thinking:0')
    expect(hasRunningProcessSection(sections, false)).toBe(false)
    expect(hasRunningProcessSection(sections, true)).toBe(false)
  })

  it('returns false when completed tools are followed by prose and optional hidden/visible thinking', () => {
    const items: ProcessItem[] = [
      { kind: 'tools', key: 'tool:t1', tools: [makeTool('t1', 'done')] },
      { kind: 'content', key: 'content:1', text: '我会先核实能否分别调用这五个配置。' },
      { kind: 'thinking', key: 'thinking:2', text: '检查每个模型的调用标识' }
    ]
    const sections = sessionProcessSections(items)
    expect(latestProcessSection(sections, false)).toBeUndefined()
    expect(hasRunningProcessSection(sections, false)).toBe(false)
    expect(latestProcessSection(sections, true)?.key).toBe('thinking:2')
    expect(hasRunningProcessSection(sections, true)).toBe(false)
  })

  it('returns true when the latest visible stage is a tool section (running or awaiting next step)', () => {
    const runningItems: ProcessItem[] = [
      { kind: 'tools', key: 'tool:t1', tools: [makeTool('t1', 'running')] }
    ]
    expect(hasRunningProcessSection(sessionProcessSections(runningItems), false)).toBe(true)

    const settledToolThenHiddenThinking: ProcessItem[] = [
      { kind: 'tools', key: 'tool:t1', tools: [makeTool('t1', 'done')] },
      { kind: 'thinking', key: 'thinking:1', text: '继续分析读取结果' }
    ]
    const sections = sessionProcessSections(settledToolThenHiddenThinking)
    expect(latestProcessSection(sections, false)?.key).toBe('tool:t1')
    expect(hasRunningProcessSection(sections, false)).toBe(true)
    expect(hasRunningProcessSection(sections, true)).toBe(true)
  })

  it('returns true when an earlier tool section still has an active tool after subsequent prose', () => {
    const items: ProcessItem[] = [
      { kind: 'tools', key: 'tool:t1', tools: [makeTool('t1', 'running'), makeTool('t2', 'done')] },
      { kind: 'content', key: 'content:1', text: '已收到选择，原轮次继续执行。' }
    ]
    const sections = sessionProcessSections(items)
    expect(latestProcessSection(sections, false)).toBeUndefined()
    expect(hasRunningProcessSection(sections, false)).toBe(true)
  })
})
