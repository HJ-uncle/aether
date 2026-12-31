import { describe, expect, it } from 'vitest'
import {
  DEFAULT_IMAGE_BATCH_CONCURRENCY,
  partitionImageExecutionWaves
} from '../batch-plan.js'
import { shouldAutoRequestPartialImages } from '../client.js'
import { canFastCloseOnlyImageDeliverable, userPromptRequiresTextFollowup } from '../interrupted-answer.js'
import { readResponsesImageStream, type ResponsesImagePartialEvent } from '../responses.js'
import { decodeStreamChunk } from '../../stream-pipeline/stream-projection.js'

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

function sseResponse(events: Array<{ event?: string; data: unknown }>): Response {
  const chunks = events.map(({ event, data }) => {
    const head = event ? `event: ${event}\n` : ''
    const body = typeof data === 'string' ? data : JSON.stringify(data)
    return `${head}data: ${body}\n\n`
  })
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' }
  })
}

describe('Image batch bounded concurrency wave partitioning', () => {
  it('defaults bounded concurrency to 2', () => {
    expect(DEFAULT_IMAGE_BATCH_CONCURRENCY).toBe(2)
  })

  it('groups independent frames into one parallel wave', () => {
    const waves = partitionImageExecutionWaves([
      { prompt: 'Scene 1' },
      { prompt: 'Scene 2' },
      { prompt: 'Scene 3' }
    ])
    expect(waves).toEqual([{ parallel: true, offsets: [0, 1, 2] }])
  })

  it('isolates useLastImage frames into strict serial waves while keeping independent spans parallel', () => {
    const waves = partitionImageExecutionWaves([
      { prompt: 'Scene 1' },
      { prompt: 'Scene 2' },
      { prompt: 'Scene 3 chained', useLastImage: true },
      { prompt: 'Scene 4' },
      { prompt: 'Scene 5' }
    ])
    expect(waves).toEqual([
      { parallel: true, offsets: [0, 1] },
      { parallel: false, offsets: [2] },
      { parallel: true, offsets: [3, 4] }
    ])
  })

  it('keeps shareOriginal batches strictly serial', () => {
    const waves = partitionImageExecutionWaves(
      [{ prompt: 'Edit 1' }, { prompt: 'Edit 2' }],
      true
    )
    expect(waves).toEqual([
      { parallel: false, offsets: [0] },
      { parallel: false, offsets: [1] }
    ])
  })
})

describe('Responses partial_image progressive preview', () => {
  it('auto-requests partial_images only on official api.openai.com, never forcing third-party proxies', () => {
    expect(shouldAutoRequestPartialImages('https://api.openai.com/v1')).toBe(true)
    expect(shouldAutoRequestPartialImages('https://api.openai.com/v1', { partial_images: 0 })).toBe(false)
    expect(shouldAutoRequestPartialImages('https://proxy.example.com/v1')).toBe(false)
    expect(shouldAutoRequestPartialImages('http://127.0.0.1:8080/v1')).toBe(false)
  })

  it('surfaces in_progress, generating, and valid partial_image previews while returning the final completed image', async () => {
    const received: ResponsesImagePartialEvent[] = []
    const response = sseResponse([
      { data: { type: 'response.image_generation_call.in_progress' } },
      { data: { type: 'response.image_generation_call.generating' } },
      { data: { type: 'response.image_generation_call.partial_image', partial_image_index: 0, partial_image_b64: TINY_PNG_B64 } },
      { data: { type: 'response.image_generation_call.partial_image', partial_image_index: 1, partial_image_b64: 'not-a-valid-image' } },
      {
        data: {
          type: 'response.output_item.done',
          item: { id: 'img-1', type: 'image_generation_call', status: 'completed', result: TINY_PNG_B64 }
        }
      },
      {
        data: {
          type: 'response.completed',
          response: {
            status: 'completed',
            output: [{ id: 'img-1', type: 'image_generation_call', status: 'completed', result: TINY_PNG_B64 }]
          }
        }
      }
    ])

    const finalB64 = await readResponsesImageStream(response, event => received.push(event))
    expect(finalB64).toBe(TINY_PNG_B64)
    expect(received).toEqual([
      { phase: 'in_progress', partialIndex: 0 },
      { phase: 'generating', partialIndex: 0 },
      { phase: 'partial_image', partialIndex: 0, dataUrl: `data:image/png;base64,${TINY_PNG_B64}` }
    ])
  })

  it('never treats partial_image as a completed deliverable when the stream closes early', async () => {
    const received: ResponsesImagePartialEvent[] = []
    const response = sseResponse([
      { data: { type: 'response.image_generation_call.partial_image', partial_image_index: 0, partial_image_b64: TINY_PNG_B64 } }
    ])
    await expect(readResponsesImageStream(response, event => received.push(event))).rejects.toThrow(/Responses 没有返回一张完整图片/)
    expect(received).toHaveLength(1)
  })

  it('decodes transient __image_partial__ control frames cleanly', () => {
    const decoded = decodeStreamChunk(
      '\x00__image_partial__' + JSON.stringify({ runId: 'run-1', frameIndex: 2, partialIndex: 0, phase: 'partial_image', dataUrl: `data:image/png;base64,${TINY_PNG_B64}` })
    )
    expect(decoded).toEqual({
      imagePartialPreview: {
        runId: 'run-1',
        frameIndex: 2,
        partialIndex: 0,
        phase: 'partial_image',
        dataUrl: `data:image/png;base64,${TINY_PNG_B64}`
      }
    })
  })
})

describe('onlyRequestedDeliverable strict conservative fast-closeout gate', () => {
  const pureBase = {
    savedImage: 'only' as const,
    iteration: 0,
    registeredToolCount: 1,
    hasOtherWork: false,
    failedToPersist: false,
    yieldedForUserInput: false,
    hasPendingSteer: false,
    isSubagent: false,
    hasOpenTodos: false,
    userPrompt: '生成两张 4:3 的中国人飞行图片'
  }

  it('allows fast closeout for pure single-step image requests', () => {
    expect(canFastCloseOnlyImageDeliverable(pureBase)).toBe(true)
    expect(userPromptRequiresTextFollowup('画一只戴墨镜的柴犬，4:3 横图')).toBe(false)
  })

  it('blocks fast closeout whenever iteration, todos, steer, or scope is not strictly image-only', () => {
    expect(canFastCloseOnlyImageDeliverable({ ...pureBase, savedImage: 'part' })).toBe(false)
    expect(canFastCloseOnlyImageDeliverable({ ...pureBase, iteration: 1 })).toBe(false)
    expect(canFastCloseOnlyImageDeliverable({ ...pureBase, registeredToolCount: 2 })).toBe(false)
    expect(canFastCloseOnlyImageDeliverable({ ...pureBase, hasOtherWork: true })).toBe(false)
    expect(canFastCloseOnlyImageDeliverable({ ...pureBase, hasPendingSteer: true })).toBe(false)
    expect(canFastCloseOnlyImageDeliverable({ ...pureBase, hasOpenTodos: true })).toBe(false)
    expect(canFastCloseOnlyImageDeliverable({ ...pureBase, isSubagent: true })).toBe(false)
  })

  it('blocks fast closeout when user prompt asks for prose, questions, or out-of-spec resolution explanation', () => {
    expect(canFastCloseOnlyImageDeliverable({ ...pureBase, userPrompt: '画两张海报，再写三条朋友圈配文' })).toBe(false)
    expect(canFastCloseOnlyImageDeliverable({ ...pureBase, userPrompt: '要求 8K 清晰度出两张图' })).toBe(false)
    expect(canFastCloseOnlyImageDeliverable({ ...pureBase, userPrompt: '能画一张复古咖啡馆海报吗？' })).toBe(false)
    expect(canFastCloseOnlyImageDeliverable({ ...pureBase, userPrompt: '按分镜表分批画 6 张连环画' })).toBe(false)
  })
})
