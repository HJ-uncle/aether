import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { RootRun } from '@shared/root-run'
import { replayMessages } from '@renderer/core/engine/chat-history'
import { reducePayload } from '@renderer/core/engine/chat-payload'
import { applyOptimisticStop, settleOrphanRunningTools } from '@renderer/core/engine/chat-timeline'
import { restoreProjectedTimeline } from '@renderer/core/engine/chat-snapshot-timeline'
import type { ToolActivity } from '@renderer/core/engine/useChat'

vi.mock('../useCollapseMemory', () => ({ useCollapseMemory: () => [undefined, vi.fn()] }))

import { CompactToolRow } from '../CompactToolRow'
import { sessionToolProgress } from '../../tool-progress'
import { stageText, toolFeedback } from '../../SessionRunFeedback'

const baseAssistant = () => replayMessages([{ id: 'a1', role: 'assistant', content: '' }])[0]

describe('file batch & query progress state and presentation', () => {
  it('tracks preparingArgs through streaming toolArgs, switches to monotonic batchProgress, and clears on settle/wait/stop', () => {
    let msg = baseAssistant()
    msg = reducePayload(msg, { toolStart: { id: 'e1', name: 'edit_file' } })
    expect(msg.tools[0]).toMatchObject({ state: 'running', preparingArgs: true })
    expect(msg.tools[0].batchProgress).toBeUndefined()

    msg = reducePayload(msg, { toolArgs: { id: 'e1', name: 'edit_file', args: '{"files":[{"path":"a.ts"}' } })
    expect(msg.tools[0]).toMatchObject({ preparingArgs: true, args: '{"files":[{"path":"a.ts"}' })

    const fullArgs = { files: [{ path: 'a.ts' }, { path: 'b.ts' }, { path: 'c.ts' }, { path: 'd.ts' }] }
    msg = reducePayload(msg, { toolStart: { id: 'e1', name: 'edit_file', args: fullArgs } })
    expect(msg.tools[0].preparingArgs).toBeUndefined()
    expect(msg.tools[0].batchProgress).toBeUndefined()

    msg = reducePayload(msg, { fileBatchProgress: { toolCallId: 'e1', processed: 0, total: 4 } })
    expect(msg.tools[0].batchProgress).toEqual({ processed: 0, total: 4 })

    msg = reducePayload(msg, { fileBatchProgress: { toolCallId: 'e1', processed: 2, total: 4 } })
    expect(msg.tools[0].batchProgress).toEqual({ processed: 2, total: 4 })

    // Non-monotonic, out-of-range, and unknown tool frames are ignored.
    expect(reducePayload(msg, { fileBatchProgress: { toolCallId: 'e1', processed: 1, total: 4 } })).toBe(msg)
    expect(reducePayload(msg, { fileBatchProgress: { toolCallId: 'e1', processed: 4, total: 4 } })).toBe(msg)
    expect(reducePayload(msg, { fileBatchProgress: { toolCallId: 'missing', processed: 1, total: 4 } })).toBe(msg)

    // Permission wait clears transient progress and ignores late frames while waiting.
    const waiting = reducePayload(msg, {
      permissionRequest: { toolCallId: 'e1', requestId: 'req-1', toolName: 'edit_file', description: '确认编辑' }
    })
    expect(waiting.tools[0]).toMatchObject({ state: 'waiting', batchProgress: undefined, preparingArgs: undefined })
    expect(reducePayload(waiting, { fileBatchProgress: { toolCallId: 'e1', processed: 3, total: 4 } })).toBe(waiting)

    // Optimistic stop and orphan settlement clear transient progress.
    const stopped = applyOptimisticStop([msg])
    expect(stopped.messages[0].tools[0].state).toBe('cancelled')
    expect(stopped.messages[0].tools[0].batchProgress).toBeUndefined()
    expect(stopped.messages[0].tools[0].preparingArgs).toBeUndefined()
    const settledOrphan = settleOrphanRunningTools(msg.tools, 'interrupted')
    expect(settledOrphan[0].state).toBe('interrupted')
    expect(settledOrphan[0].batchProgress).toBeUndefined()
    expect(settledOrphan[0].preparingArgs).toBeUndefined()

    // Terminal toolEnd clears progress and ignores late frames.
    const ended = reducePayload(msg, { toolEnd: { id: 'e1', name: 'edit_file', output: 'ok', success: true } })
    expect(ended.tools[0].state).toBe('done')
    expect(ended.tools[0].batchProgress).toBeUndefined()
    expect(ended.tools[0].preparingArgs).toBeUndefined()
    expect(reducePayload(ended, { fileBatchProgress: { toolCallId: 'e1', processed: 3, total: 4 } })).toBe(ended)
  })

  it('restores live fileBatchProgress from snapshot projection and clears it for superseded running tools', () => {
    const run: RootRun = {
      schemaVersion: 1, runId: 'r1', sessionId: 's1', turnId: 't1',
      userMessageId: 'u1', assistantMessageId: 'a1', seq: 1, version: 1,
      status: 'running', pending: [], modelId: 'm1', workspacePaths: ['/ws'],
      createdAt: 1000, updatedAt: 1000, startedAt: 1000
    }
    const restored = restoreProjectedTimeline({
      run,
      history: [],
      projection: [
        { toolStart: { id: 'old-edit', name: 'edit_file', args: { files: [{ path: 'x.ts' }, { path: 'y.ts' }] } } },
        { fileBatchProgress: { toolCallId: 'old-edit', processed: 1, total: 2 } },
        { thinking: 'resumed later' },
        { toolStart: { id: 'done-1', name: 'read_file', args: { path: 'z.ts' } } },
        { toolEnd: { id: 'done-1', name: 'read_file', output: 'ok', success: true } },
        { toolStart: { id: 'live-edit', name: 'edit_file', args: { files: [{ path: 'a.ts' }, { path: 'b.ts' }, { path: 'c.ts' }] } } },
        { fileBatchProgress: { toolCallId: 'live-edit', processed: 2, total: 3 } }
      ]
    }, [], run)
    const assistant = restored.find(m => m.role === 'assistant')!
    expect(assistant.tools.find(t => t.id === 'old-edit')).toMatchObject({ state: 'interrupted', batchProgress: undefined })
    expect(assistant.tools.find(t => t.id === 'live-edit')).toMatchObject({ state: 'running', batchProgress: { processed: 2, total: 3 } })
  })

  it('renders preparing, determinate batch count, and indeterminate query meters in CompactToolRow and toolFeedback', () => {
    const preparingEdit: ToolActivity = {
      id: 'e-prep', name: 'edit_file', args: '{"files":[{"path":"a.ts"', result: '', state: 'running', preparingArgs: true
    }
    const prepHtml = renderToStaticMarkup(createElement(CompactToolRow, { tool: preparingEdit }))
    expect(prepHtml).toContain('正在准备修改')
    expect(prepHtml).toContain('data-progress-kind="preparing"')
    expect(stageText(toolFeedback(preparingEdit))).toBe('编辑文件… · 正在准备修改')

    const batchEdit: ToolActivity = {
      id: 'e-batch', name: 'edit_file',
      args: JSON.stringify({ files: Array.from({ length: 8 }, (_, i) => ({ path: `src/f${i}.ts` })) }),
      result: '', state: 'running', batchProgress: { processed: 3, total: 8 }
    }
    const batchHtml = renderToStaticMarkup(createElement(CompactToolRow, { tool: batchEdit }))
    expect(batchHtml).toContain('已处理 3/8')
    expect(batchHtml).toContain('data-progress-kind="determinate"')
    expect(batchHtml).toContain('scaleX(0.375)')
    const feedback = toolFeedback(batchEdit)
    expect(feedback.label).toBe('编辑文件…')
    expect(feedback.detail).toContain('已处理 3/8')
    expect(feedback.progress).toMatchObject({ kind: 'determinate', processed: 3, total: 8 })

    const query: ToolActivity = {
      id: 'q-1', name: 'grep', args: JSON.stringify({ pattern: 'toolFeedback' }), result: '', state: 'running'
    }
    const queryHtml = renderToStaticMarkup(createElement(CompactToolRow, { tool: query }))
    expect(queryHtml).toContain('查找中')
    expect(queryHtml).toContain('data-progress-kind="indeterminate"')
    expect(queryHtml).not.toMatch(/%|\d+\/\d+/)
    expect(toolFeedback(query).progress).toMatchObject({ kind: 'indeterminate' })

    // Single-file read with complete args stays unchanged (no progress bar).
    const singleRead: ToolActivity = {
      id: 'r-1', name: 'read_file', args: JSON.stringify({ path: 'sample.ts' }), result: '', state: 'running'
    }
    expect(sessionToolProgress(singleRead)).toBeUndefined()
    expect(stageText(toolFeedback(singleRead))).toBe('读取文件… · sample.ts')

    // Settled / failed / cancelled / waiting tools show no progress bar.
    for (const state of ['done', 'error', 'cancelled', 'waiting', 'interrupted'] as const) {
      expect(sessionToolProgress({ ...batchEdit, state })).toBeUndefined()
      const html = renderToStaticMarkup(createElement(CompactToolRow, { tool: { ...batchEdit, state } }))
      expect(html).not.toContain('work-progress-meter')
    }
  })
})
