import { expect, test } from 'vitest'
import { normalizeImageBatch, type RootRun } from '@shared/root-run'
import { finishTool } from '../../core/engine/chat-history'
import { imageGenerationNotice } from '../artifacts/ImageGenerationNotice'

const frame = { index: 1, prompt: 'first', state: 'failed' }
const tool = { name: 'generate_image', id: 'call', args: '{}', result: '', state: 'running' as const }
const code = 'IMAGE_REFERENCE_UNAVAILABLE'
const error = { message: 'private/path.png', code }
const direct = { requestConfig: { modelKind: 'image' }, error, status: 'failed' } as RootRun

test('live and replayed reference errors restore a draft only until a corrected image call succeeds', () => {
  const live = finishTool(tool, { success: false, output: error.message, metadata: { code } })
  const replay = finishTool(tool, { content: error.message, metadata: { success: false, code } })
  const notice = imageGenerationNotice(undefined, direct, [])!
  expect(notice).toMatchObject({ restore: true, hideRegenerate: true, detail: error.message })
  expect(notice.text).not.toContain(error.message)
  for (const failed of [live, replay]) {
    expect(imageGenerationNotice(undefined, undefined, [failed])).toEqual(notice)
    expect(imageGenerationNotice(undefined, undefined, [failed, { ...tool, id: 'next', state: 'done' }])).toBeUndefined()
  }
  expect(imageGenerationNotice(undefined, undefined, [{ ...live, metadata: { code: 'IMAGE_GENERATION_FAILED' } }])).toBeUndefined()
})

test('unknown, missing and malformed submission are never treated as a safe retry', () => {
  for (const submission of ['unknown', undefined, 'invalid']) {
    const batch = normalizeImageBatch({ frames: [{ ...frame, state: 'running', submission }] }, 'interrupted')!
    expect(batch.frames[0].submission).toBe(submission === 'unknown' ? submission : undefined)
    const notice = imageGenerationNotice(batch, undefined, [])!
    expect(notice).toMatchObject({ restore: false, hideRegenerate: true })
    expect(notice.text).toContain('避免重复扣费')
  }
  const batch = normalizeImageBatch({ frames: [{ ...frame, submission: 'not_submitted' }] }, 'failed')!
  expect(imageGenerationNotice(batch, undefined, [])).toMatchObject({ restore: true, text: expect.stringContaining('未提交生成') })
})

test('partial success counts the whole batch and retains frame details without a full-batch action', () => {
  const batch = normalizeImageBatch({ frames: [
    { ...frame, state: 'succeeded', submission: 'submitted' },
    { ...frame, index: 2, submission: 'submitted', error: 'HTTP 503' },
    { ...frame, index: 3, state: 'queued', submission: 'not_submitted' }
  ] }, 'succeeded')!
  const notice = imageGenerationNotice(batch, undefined, [])!
  expect(notice).toMatchObject({ hideRegenerate: true, restore: false })
  expect(notice.text).toContain('1 / 3')
  expect(notice.text).toContain('第 3 帧未执行')
  expect(notice.detail).toContain('HTTP 503')
  expect(notice.text).not.toContain('未提交生成')
})
