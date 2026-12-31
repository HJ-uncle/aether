import { describe, expect, it } from 'vitest'
import { requestedImages, checkImageCompletion } from '../image-task.js'
import type { StoredRun } from '../../../storage/root-runs/index.js'
import type { ImageDelegationDiagnostic } from '../../../shared/image-delegation.js'

const decision: ImageDelegationDiagnostic = { attemptId: 'attempt', agent: 'work', agentAllowed: true, requestAllowed: true,
  requested: true, resolved: true, registered: true, offered: true, wireIncluded: true, callParsed: false, executionStarted: false }
const fresh = { attemptId: 'attempt', status: 'running' } as StoredRun

describe('image task completion', () => {
  it.each([
    '帮我写一个生图提示词', '为什么上次图片没有生成？', '解释一下图片生成模型的区别', '先不要生成图片',
    '分析用户说的“生成两张图片”是什么意思', '不要出图，先帮我构思', '请生成一张图片的提示词', '生成一张统计图表',
    '出两个图标在一张纸上', '请画一张架构图', '参考这张图片写一个故事', '帮我画图的代码', '我想知道如何画一张照片',
    '修改图片的显示大小', '生成图片功能有问题', '画个饼图', '生成图片的接口文档', '绘制一张 SVG 示意图',
    'Do not generate a picture', 'Generate a prompt for a cat image', '直接 调用 模型就可以了',
    '<reference type="conversation">用户：画一只猫</reference>', '生成一张图片' + 'x'.repeat(1100) + '但现在不需要',
  ])('never converts discussion or ambiguity into a purchase: %s', text => expect(requestedImages(text)).toBeUndefined())
  it.each([
    ['出两个 中国人能飞 的图', 2], ['请帮我生成两张猫的图片', 2], ['画两个中国人在天上飞', 1],
    ['把两张参考图合成一张', 1], ['请直接绘制一只小猫', 1], ['请修改这张图片', 1],
    ['Generate two images of cats', 2], ['画一只小猫\n<!--aether-delivery:v1-->不要用代码<!--/aether-delivery-->', 1],
  ] as const)('checks only the user order: %s', (text, count) => expect(requestedImages(text)).toBe(count))
  it('permits one correction only on proven zero submissions and a usable route', () => {
    expect(checkImageCompletion(decision, fresh, 2, true, false)).toEqual({ kind: 'correct' })
    for (const patch of [{ registered: false }, { offered: false }, { wireIncluded: false }, { callParsed: true },
      { correctionUsed: true }, { executionStarted: true }, { attemptId: 'old' }]) {
      expect(checkImageCompletion({ ...decision, ...patch }, fresh, 2, true, false)?.kind).toBe('failed')
    }
    for (const run of [null, { ...fresh, delegatedImageClaimed: true }, { ...fresh, imageClaims: [{ attempt: 'prior', call: 'c', plan: 'p' }] }]) {
      expect(checkImageCompletion(decision, run, 2, true, false)?.kind).toBe('failed')
    }
    expect(checkImageCompletion(decision, fresh, 2, false, false)?.kind).toBe('failed')
  })
  it('distinguishes original frame numbers from a completed count and does not invent a submission', () => {
    const first = { index: 1, state: 'failed' as const, prompt: 'A', submission: 'submitted' as const }
    const second = { index: 2, state: 'succeeded' as const, prompt: 'B', submission: 'submitted' as const, assetId: 'b' }
    const partial = checkImageCompletion(decision, { ...fresh, imageBatch: { frames: [first, second] } }, 2, true, false)
    expect(partial).toMatchObject({ kind: 'partial', message: expect.stringContaining('第 1 张未完成') })
    expect(partial).toMatchObject({ message: expect.stringContaining('第 2 张已保存') })
    const short = checkImageCompletion(decision, { ...fresh, imageBatch: { frames: [{ ...second, index: 1 }] } }, 2, true, false)
    expect(short).toMatchObject({ kind: 'partial', message: expect.stringContaining('另有 1 张没有出图记录') })
  })
  it.each(['unknown', 'submitted', 'not_submitted', undefined] as const)('does not resubmit a reserved frame (%s)', submission => {
    const frame = { state: 'failed' as const, index: 1, prompt: 'test', submission }
    const result = checkImageCompletion(decision, { ...fresh, imageBatch: { frames: [frame] } }, 1, true, false)
    expect(result).toMatchObject({ kind: 'failed', code: !submission || submission === 'unknown' ? 'IMAGE_SUBMISSION_UNKNOWN' : 'IMAGE_GENERATION_FAILED' })
    const saved = { state: 'succeeded' as const, index: 1, prompt: 'test', assetId: 'asset', submission: 'submitted' as const }
    expect(checkImageCompletion(decision, { ...fresh, imageBatch: { frames: [saved, frame] } }, 2, true, false)).toMatchObject({ kind: 'partial' })
    expect(checkImageCompletion(decision, { ...fresh, imageBatch: { frames: [saved] } }, 1, true, false)).toBeUndefined()
  })
})
