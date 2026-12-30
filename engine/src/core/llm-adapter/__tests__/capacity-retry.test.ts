import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FallbackAdapter, RetryingAdapter, isRetryable } from '../retry.js'
import type { LLMAdapter, LLMStreamChunk } from '../types.js'

const detail = 'azureai_error_chunk code:capacity_exceeded, message:Model capacity is unavailable.'
const noCapacity = 'azureai_error_chunk code:no_capacity, message:Busy.'
const failure = (message = detail) => Object.assign(new Error(message), { status: 503 })
const request = [{ role: 'user' as const, content: 'test' }]
const adapter = (stream: LLMAdapter['stream']): LLMAdapter => ({
  provider: 'fixture', model: 'primary', stream, complete: vi.fn(), countTokens: () => 1,
})
async function run(client: LLMAdapter, chunks: LLMStreamChunk[], signal?: AbortSignal) {
  for await (const chunk of client.stream(request, { model: client.model, signal })) chunks.push(chunk)
}

describe('model capacity recovery', () => {
  beforeEach(() => { vi.useFakeTimers() })

  it('classifies Azure interruptions independently of replay eligibility', async () => {
    const error = { error: { message: 'azureai_error_chunk code:internal_server_error, message:Busy' } }
    expect(isRetryable(error)).toBe(true)
    expect(isRetryable(new Error(detail))).toBe(true)
    expect(isRetryable({ ...error, retryable: false })).toBe(false)
    const stream = vi.fn(async function* () { yield { done: false, content: 'partial' }; throw error })
    const fallback = adapter(vi.fn())
    await expect(run(new FallbackAdapter({ primary: new RetryingAdapter(adapter(stream)), fallbacks: [fallback] }), [])).rejects.toBe(error)
    expect(stream).toHaveBeenCalledTimes(1)
    expect(fallback.stream).not.toHaveBeenCalled()
  })

  it('does not retry Azure policy errors despite status and capacity keywords', async () => {
    const error = failure('azureai_error_chunk code:content_filter, message:network no_capacity')
    expect(isRetryable(error)).toBe(false)
    const stream = vi.fn(async function* (): AsyncGenerator<LLMStreamChunk> { throw error })
    await expect(run(new RetryingAdapter(adapter(stream)), [])).rejects.toBe(error)
    expect(stream).toHaveBeenCalledTimes(1)
  })
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

  it.each([
    [detail, 'capacity_exceeded'],
    [noCapacity, 'no_capacity'],
  ])('retries the identical request after 2/5/10/20/30 seconds, clearing progress before output: %s', async (message, code) => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const times: number[] = []
    const start = Date.now()
    const stream = vi.fn(async function* () {
      times.push(Date.now() - start)
      if (times.length === 1) throw new Error(message)
      if (times.length === 2) throw Object.assign(new Error('busy'), { providerErrorCode: code })
      if (times.length === 3) throw new Error('Model capacity is unavailable.')
      if (times.length === 4) throw new Error(message)
      if (times.length === 5) throw Object.assign(new Error('busy'), { providerErrorCode: code })
      yield { done: true, content: 'once' }
    })
    const chunks: LLMStreamChunk[] = []
    const pending = run(new RetryingAdapter(adapter(stream)), chunks)
    await vi.runAllTimersAsync()
    await pending
    expect(times).toEqual([0, 2000, 7000, 17_000, 37_000, 67_000])
    for (const args of stream.mock.calls) expect(args).toEqual([request, { model: 'primary', signal: undefined }])
    expect(chunks).toEqual([
      ...[1, 2, 3, 4, 5].map(capacityRetry => ({ done: false, capacityRetry, capacityRetryMax: 5 })),
      { done: false, capacityRetry: 0 },
      { done: true, content: 'once' },
    ])
  })

  it('applies bounded jitter while respecting Retry-After floor', async () => {
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0)
    const times: number[] = []
    const start = Date.now()
    const stream = vi.fn(async function* () {
      times.push(Date.now() - start)
      if (times.length === 1) throw failure()
      if (times.length === 2) throw Object.assign(failure(), { retryAfterMs: 7000 })
      yield { done: true, content: 'ok' }
    })
    const pending = run(new RetryingAdapter(adapter(stream)), [])
    await vi.runAllTimersAsync()
    await pending
    // Minimum jitter factor 0.8: 2000 * 0.8 = 1600ms; Retry-After 7000ms overrides 5000 * 0.8 = 4000ms.
    expect(times).toEqual([0, 1600, 8600])

    randomSpy.mockReturnValue(1)
    const highTimes: number[] = []
    const highStart = Date.now()
    const highStream = vi.fn(async function* () {
      highTimes.push(Date.now() - highStart)
      if (highTimes.length === 1) throw failure()
      yield { done: true, content: 'ok' }
    })
    const highPending = run(new RetryingAdapter(adapter(highStream)), [])
    await vi.runAllTimersAsync()
    await highPending
    // Maximum jitter factor 1.2: 2000 * 1.2 = 2400ms.
    expect(highTimes).toEqual([0, 2400])
  })

  it.each(['complete', 'stream'] as const)('stops nested %s retries and fallback when exhausted', async mode => {
    const error = failure()
    const stream = vi.fn(async function* (): AsyncGenerator<LLMStreamChunk> { throw error })
    const complete = vi.fn(async () => { throw error })
    const fallback = adapter(vi.fn())
    const primary = new RetryingAdapter(new RetryingAdapter({ ...adapter(stream), complete }))
    const client = new FallbackAdapter({ primary, fallbacks: [fallback] })
    const chunks: LLMStreamChunk[] = []
    const pending = (mode === 'complete' ? client.complete(request) : run(client, chunks)).catch((err: unknown) => err)
    await vi.runAllTimersAsync()
    const observed = await pending
    expect(observed).toMatchObject({ code: 'CAPACITY_RETRIES_EXHAUSTED', retryable: false, retryAttempts: 5, maxRetries: 5, message: detail, cause: error })
    expect(isRetryable(observed)).toBe(false)
    expect(mode === 'stream' ? stream : complete).toHaveBeenCalledTimes(6)
    if (mode === 'stream') {
      expect(chunks.map(chunk => [chunk.capacityRetry, chunk.capacityRetryMax])).toEqual([1, 2, 3, 4, 5].map(attempt => [attempt, 5]))
    }
    expect(fallback[mode]).not.toHaveBeenCalled()
  })

  it.each([{ content: 'text' }, { reasoningContent: 'thinking' }, { toolCalls: [{ args: '{' }] }, { promptTokens: 1 }])('never replays delivered chunks: %o', async partial => {
    const stream = vi.fn(async function* () { yield { done: false, ...partial }; throw failure(noCapacity) })
    const chunks: LLMStreamChunk[] = []
    const fallback = adapter(vi.fn())
    const client = new FallbackAdapter({ primary: new RetryingAdapter(adapter(stream)), fallbacks: [fallback] })
    await expect(run(client, chunks)).rejects.toThrow(noCapacity)
    expect(fallback.stream).not.toHaveBeenCalled()
    expect(stream).toHaveBeenCalledTimes(1)
    expect(chunks).toEqual([{ done: false, model: 'primary', ...partial }])
  })

  it('shares one request budget with ordinary transport retries', async () => {
    let calls = 0
    const stream = vi.fn(async function* (): AsyncGenerator<LLMStreamChunk> {
      if (++calls === 1) throw new Error('network error')
      throw failure()
    })
    const chunks: LLMStreamChunk[] = []
    const pending = expect(run(new RetryingAdapter(adapter(stream)), chunks)).rejects.toMatchObject({ code: 'CAPACITY_RETRIES_EXHAUSTED', retryAttempts: 5, maxRetries: 5 })
    await vi.runAllTimersAsync()
    await pending
    expect(stream).toHaveBeenCalledTimes(6)
    expect(chunks.map(chunk => [chunk.capacityRetry, chunk.capacityRetryMax])).toEqual([2, 3, 4, 5].map(attempt => [attempt, 5]))
  })

  it.each([detail, noCapacity])('cancels the active backoff immediately: %s', async message => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const stream = vi.fn(async function* (): AsyncGenerator<LLMStreamChunk> { throw failure(message) })
    const controller = new AbortController()
    const chunks: LLMStreamChunk[] = []
    const pending = run(new RetryingAdapter(adapter(stream)), chunks, controller.signal)
    await vi.advanceTimersByTimeAsync(2100)
    expect(chunks.map(chunk => chunk.capacityRetry)).toEqual([1, 2])
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(vi.getTimerCount()).toBe(0)
    expect(stream).toHaveBeenCalledTimes(2)
  })
})
