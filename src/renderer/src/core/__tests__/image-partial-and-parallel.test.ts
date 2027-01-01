import { afterEach, describe, expect, it } from 'vitest'
import { summarizeImageBatch } from '../../features/artifacts/ImageBatchProgress'
import { formatGeneratedImageModelMeta } from '../../features/artifacts/GeneratedImage'
import { imageGenerationNotice } from '../../features/artifacts/ImageGenerationNotice'
import { serializeMessages } from '../../features/conversation/shared/message-export'
import { hasPartialImageDelivery, imageProcessOutcome } from '../../features/conversation/tool-presentation'
import { partialBatchFeedback } from '../../features/conversation/tool-feedback'
import { canRequestNextStepSuggestions, extractCompletedNextStepContext, extractNextStepContextForMessage } from '../../features/conversation/next-step-recommendations'
import { toolStatusLabel } from '../engine/subagent-state'
import type { ChatMessage, ToolActivity } from '../engine/useChat'
import type { ImageBatch } from '@shared/root-run'
import {
  clearImagePartialPreviews,
  getImagePartialPreview,
  setImagePartialPreview
} from '../engine/image-partial-preview'

afterEach(() => {
  clearImagePartialPreviews()
})

describe('partial image delivery on chat turns', () => {
  const tool: ToolActivity = {
    id: 'draw', name: 'generate_image', state: 'error', args: '{}',
    result: JSON.stringify({ completed: 1, requested: 2, errors: ['第1帧：无法保存。'] })
  }
  const batch: ImageBatch = { frames: [
    { index: 1, prompt: 'A', state: 'failed', submission: 'submitted', error: '无法保存。' },
    { index: 2, prompt: 'B', state: 'succeeded', submission: 'submitted', assetId: 'second' }
  ] }
  const answer: ChatMessage = { id: 'a', role: 'assistant', status: 'done', createdAt: 2, content: '仅完成 1 / 2 张。',
    thinking: '', items: [], tools: [tool] }

  it('keeps the failed frame, partial tool label and diagnostic in the display and export, also without a run', () => {
    expect(imageGenerationNotice(batch, undefined, [tool])?.detail).toMatch(/1.*无法保存/)
    expect(hasPartialImageDelivery(answer)).toBe(true)
    expect(toolStatusLabel(tool)).toBe('部分完成（1/2）')
    expect(partialBatchFeedback(tool)?.kind).toBe('partial-success')
    expect(imageProcessOutcome([tool])).toBe('已生成 1 / 2 张')
    expect(imageProcessOutcome([tool], batch)).toBe('已生成 1 / 2 张')
    const exported = serializeMessages([answer])
    expect(exported).toContain('部分完成（1/2）')
    expect(exported).toContain('第1帧：无法保存。')
    expect(exported).not.toContain('生成图片（失败）')
  })

  it('does not infer partial success from an interrupted receipt, invalid counts, or an unrelated tool', () => {
    const others: ToolActivity[] = [
      { ...tool, state: 'running' }, { ...tool, state: 'cancelled' }, { ...tool, name: 'read_file' },
      ...['', 'invalid', '{"requested":2,"completed":0}', '{"requested":2,"completed":2}',
        '{"requested":2,"completed":1.5}'].map(result => ({ ...tool, result }))
    ]
    for (const other of others) {
      expect(partialBatchFeedback(other)).toBeNull()
      expect(toolStatusLabel(other)).not.toContain('部分完成')
      expect(hasPartialImageDelivery({ ...answer, tools: [other] })).toBe(false)
    }
  })

  it('keeps suggestions for image receipts, not only ordinary text answers', () => {
    const user: ChatMessage = { ...answer, id: 'u', createdAt: 1, role: 'user', content: '出两张图', tools: [] }
    const plain: ChatMessage = { ...answer, tools: [] }
    const completeTool: ToolActivity = { ...tool, state: 'done', result: JSON.stringify({ completed: 2, requested: 2 }) }
    const complete: ChatMessage = { ...answer, content: '已生成 2 张。', tools: [completeTool], run: { runId: 'r', status: 'succeeded',
      imageBatch: { frames: [{ index: 1, prompt: 'A', state: 'succeeded', assetId: 'a' }, { index: 2, prompt: 'B', state: 'succeeded', assetId: 'b' }] } } as ChatMessage['run'] }
    expect(canRequestNextStepSuggestions(plain)).toBe(true)
    expect(extractCompletedNextStepContext([user, plain], 's')?.messageId).toBe('a')
    // Partial delivery (failed/cancelled/interrupted frames) still grounds suggestions.
    expect(canRequestNextStepSuggestions(answer)).toBe(true)
    expect(extractCompletedNextStepContext([user, answer], 's')?.messageId).toBe('a')
    expect(extractNextStepContextForMessage([user, answer], 's', 'a')?.messageId).toBe('a')
    expect(canRequestNextStepSuggestions(complete)).toBe(true)
    expect(extractCompletedNextStepContext([user, complete], 's')?.messageId).toBe('a')
  })
})

describe('Parallel image batch progress & transient partial_image preview store', () => {
  it('summarizes multiple concurrent running frames cleanly', () => {
    const summary = summarizeImageBatch({
      frames: [
        { index: 1, prompt: 'A', state: 'running' },
        { index: 2, prompt: 'B', state: 'running' },
        { index: 3, prompt: 'C', state: 'queued' }
      ]
    })
    expect(summary.runningFrames).toHaveLength(2)
    expect(summary.waiting).toBe(1)
    expect(summary.isActive).toBe(true)
    expect(summary.statusText).toMatch(/2/)
  })

  it('stores, preserves pixels across non-pixel phase updates, caps slots, and clears cleanly', () => {
    setImagePartialPreview({
      runId: 'run-a',
      frameIndex: 1,
      partialIndex: 0,
      phase: 'partial_image',
      dataUrl: 'data:image/png;base64,AAA='
    })
    expect(getImagePartialPreview(1, 'run-a')?.dataUrl).toBe('data:image/png;base64,AAA=')

    // Non-pixel phase update keeps existing preview pixels
    setImagePartialPreview({
      runId: 'run-a',
      frameIndex: 1,
      partialIndex: 0,
      phase: 'generating'
    })
    expect(getImagePartialPreview(1, 'run-a')?.dataUrl).toBe('data:image/png;base64,AAA=')

    // Frame-level clear releases only the completed frame
    setImagePartialPreview({
      runId: 'run-a',
      frameIndex: 2,
      partialIndex: 0,
      phase: 'partial_image',
      dataUrl: 'data:image/png;base64,BBB='
    })
    clearImagePartialPreviews('run-a', 1)
    expect(getImagePartialPreview(1, 'run-a')).toBeUndefined()
    expect(getImagePartialPreview(2, 'run-a')?.dataUrl).toBe('data:image/png;base64,BBB=')

    // Run-level clear releases remaining previews for that run
    clearImagePartialPreviews('run-a')
    expect(getImagePartialPreview(2, 'run-a')).toBeUndefined()
  })

  it('formats actual image model metadata cleanly with fallback for legacy items', () => {
    expect(formatGeneratedImageModelMeta(undefined)).toBeUndefined()
    expect(formatGeneratedImageModelMeta({ modelId: '   ' })).toBeUndefined()
    expect(formatGeneratedImageModelMeta({ modelId: 'gpt-image-2.6' })).toEqual({
      label: 'gpt-image-2.6',
      title: 'gpt-image-2.6'
    })
    expect(
      formatGeneratedImageModelMeta({
        modelId: 'gpt-image-2.6',
        displayName: '高清出图',
        imageHostModel: 'gpt-5'
      })
    ).toEqual({
      label: '高清出图',
      title: '高清出图 (gpt-image-2.6) · via gpt-5'
    })
  })
})
