/** Pure workspace thumbnail store: priority, shared cancellation, Blob leases/LRU and retry classification. */
import { expect, test, beforeEach, afterEach, vi } from 'vitest'
import { AttachmentThumbnailStore, isAttachmentThumbnailAbort, isRetryableAttachmentThumbnailError,
  observeAttachmentThumbnailPriority, readWithBoundedAttachmentThumbnailRetry,
  type AttachmentThumbnailBytes, type AttachmentThumbnailRequest } from '../conversation/shared/attachment-thumbnail-store'

function bytes(size = 8, thumbWidth = 8, thumbHeight = 8): AttachmentThumbnailBytes {
  return { bytes: new Uint8Array(size), mimeType: 'image/webp', width: 4000, height: 3000, thumbWidth, thumbHeight }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function request(key: string, read: AttachmentThumbnailRequest['read'], signal = new AbortController().signal,
  priority: AttachmentThumbnailRequest['priority'] = 'near'): AttachmentThumbnailRequest {
  return { key, source: 1, priority, signal, read }
}

const created: string[] = [], revoked: string[] = []
const createObjectURL = URL.createObjectURL, revokeObjectURL = URL.revokeObjectURL
beforeEach(() => {
  created.length = 0; revoked.length = 0
  URL.createObjectURL = blob => { const url = createObjectURL(blob); created.push(url); return url }
  URL.revokeObjectURL = url => { revoked.push(url); revokeObjectURL(url) }
})
afterEach(() => { URL.createObjectURL = createObjectURL; URL.revokeObjectURL = revokeObjectURL })

test('shared inflight consumers cancel the real request only after the last leaves', async () => {
  const cancelled: string[] = [], gates = new Map<string, ReturnType<typeof deferred<AttachmentThumbnailBytes>>>()
  const store = new AttachmentThumbnailStore({ cancel: async id => { cancelled.push(id) } })
  const read = (id: string, signal: AbortSignal): Promise<AttachmentThumbnailBytes> => {
    const gate = deferred<AttachmentThumbnailBytes>(); gates.set(id, gate)
    signal.addEventListener('abort', () => gate.reject(signal.reason), { once: true })
    return gate.promise
  }
  const first = new AbortController(), second = new AbortController()
  const one = store.acquire(request('same', read, first.signal))
  const two = store.acquire(request('same', read, second.signal, 'visible'))
  expect(gates.size).toBe(1)
  first.abort()
  await expect(one).rejects.toMatchObject({ name: 'AbortError' })
  expect(cancelled).toEqual([])
  second.abort()
  await expect(two).rejects.toMatchObject({ name: 'AbortError' })
  await expect.poll(() => cancelled.length).toBe(1)
  expect([...gates.values()][0].promise).toBeDefined()
  expect(isAttachmentThumbnailAbort(new DOMException('cancelled', 'AbortError'))).toBe(true)
})

test('queued visible work is promoted ahead of near work and cancellation frees a slot', async () => {
  const started: string[] = [], cancelled: string[] = []
  const active = Array.from({ length: 4 }, () => deferred<AttachmentThumbnailBytes>())
  const store = new AttachmentThumbnailStore({ cancel: async id => { cancelled.push(id) } })
  const reads = (key: string, gate?: ReturnType<typeof deferred<AttachmentThumbnailBytes>>): AttachmentThumbnailRequest['read'] =>
    async () => { started.push(key); return gate ? gate.promise : bytes() }
  const occupying = active.map((gate, index) => store.acquire(request(`active-${index}`, reads(`active-${index}`, gate), undefined, 'visible')))
  const near = store.acquire(request('near', reads('near')))
  const visible = store.acquire(request('visible', reads('visible'), undefined, 'visible'))
  store.promote('near', 'visible')
  const sharedNear = store.acquire(request('near', reads('near'), undefined, 'visible'))
  const goneController = new AbortController()
  const gone = store.acquire(request('gone', reads('gone'), goneController.signal))
  goneController.abort()
  await expect(gone).rejects.toMatchObject({ name: 'AbortError' })
  active[0].resolve(bytes()); await occupying[0]
  await expect.poll(() => started.length).toBeGreaterThanOrEqual(5)
  expect(started[4]).toBe('near')
  expect(started.filter(key => key === 'near')).toHaveLength(1)
  expect(started).not.toContain('gone')
  expect(cancelled).toHaveLength(1)
  for (let index = 1; index < active.length; index++) { active[index].resolve(bytes()); await occupying[index] }
  for (const lease of await Promise.all([near, sharedNear, visible, ...occupying.slice(1)])) store.release(lease)
  store.release(await occupying[0])
})

test('zero-user URLs are revoked and a retained Blob can be leased again without rereading', async () => {
  const store = new AttachmentThumbnailStore({ cancel: async () => false })
  let reads = 0
  const read = async (): Promise<AttachmentThumbnailBytes> => { reads++; return bytes() }
  const first = await store.acquire(request('shared', read))
  const second = await store.acquire(request('shared', read))
  expect(second.url).toBe(first.url)
  expect(reads).toBe(1)
  store.release(first)
  expect(revoked).toEqual([])
  store.release(second)
  expect(revoked).toEqual([first.url])
  const cached = await store.acquire(request('shared', read))
  expect(cached.url).not.toBe(first.url)
  expect(reads).toBe(1)
  store.release(cached)
})

test('warm handoff is scoped, bounded and expires without dropping dimensions or active leases', async () => {
  vi.useFakeTimers()
  const store = new AttachmentThumbnailStore({ cancel: async () => false, warmUrls: 1 })
  try {
    const first = await store.acquire(request('A', async () => bytes(8, 240, 120)))
    store.release(first, true)
    expect(store.peek('A', 1)).toBeNull()
    expect(store.acquireWarm('A', 2)).toBeUndefined()
    expect(store.cachedSize('A', 2)).toBeUndefined()
    expect(store.acquireWarm('B', 1)).toBeUndefined()
    const back = store.acquireWarm('A', 1)!
    expect(back.url).toBe(first.url)
    vi.advanceTimersByTime(16000)
    expect(revoked).toEqual([])
    store.release(back, true)
    const second = await store.acquire(request('B', async () => bytes()))
    store.release(second, true)
    expect(revoked).toEqual([first.url])
    expect(store.cachedSize('A', 1)).toEqual({ width: 240, height: 120 })
    vi.advanceTimersByTime(16000)
    expect(revoked).toEqual([first.url, second.url])
    expect(store.acquireWarm('B', 1)).toBeUndefined()
    const again = await store.acquire(request('A', async () => { throw new Error('unexpected read') }))
    store.release(again, true)
    store.invalidate('A')
    expect(store.cachedSize('A', 1)).toBeUndefined()
    expect(revoked).toContain(again.url)
    expect(vi.getTimerCount()).toBe(0)
  } finally { store.clear(); vi.useRealTimers() }
})

test('encoded and estimated decoded budgets evict LRU without revoking a displayed URL', async () => {
  const store = new AttachmentThumbnailStore({ cancel: async () => false, maxEntries: 2, maxBytes: 100, maxDecodedBytes: 512 })
  const read = async (): Promise<AttachmentThumbnailBytes> => bytes()
  const first = await store.acquire(request('first', read))
  const second = await store.acquire(request('second', read))
  const third = await store.acquire(request('third', read))
  expect(revoked).toEqual([])
  store.release(first)
  expect(revoked).toEqual([first.url])
  store.release(second); store.release(third)
  const oversized = await store.acquire(request('oversized', async () => bytes(8, 100, 100)))
  store.release(oversized)
  expect(revoked).toContain(oversized.url)
})

test('invalidation allows a failed read to be retried without retaining a failed cache entry', async () => {
  let attempts = 0
  const store = new AttachmentThumbnailStore({ cancel: async () => false })
  const read = async (): Promise<AttachmentThumbnailBytes> => {
    attempts++
    if (attempts === 1) throw new Error('fetch failed')
    return bytes()
  }
  await expect(store.acquire(request('retry', read))).rejects.toThrow('fetch failed')
  store.invalidate('retry')
  const lease = await store.acquire(request('retry', read))
  expect(attempts).toBe(2)
  store.release(lease)
  expect(isRetryableAttachmentThumbnailError('fetch failed')).toBe(true)
  expect(isRetryableAttachmentThumbnailError('工作区缩略图读取已取消')).toBe(false)
  expect(isRetryableAttachmentThumbnailError('图片附件不可用')).toBe(false)
})

test('invalidating an in-flight preview cancels its IPC and rejects a late reply without replacing the new lease', async () => {
  const cancel = vi.fn(async () => true), store = new AttachmentThumbnailStore({ cancel })
  const slow = deferred<AttachmentThumbnailBytes>()
  const stale = store.acquire(request('image', () => slow.promise))
  store.invalidate('image')
  expect(cancel).toHaveBeenCalledTimes(1)
  const fresh = await store.acquire(request('image', async () => bytes(8, 150, 75)))
  slow.resolve(bytes())
  await expect(stale).rejects.toMatchObject({ name: 'AbortError' })
  expect(store.cachedSize('image', 1)).toEqual({ width: 150, height: 75 })
  expect(store.peek('image', 1)).toBe(fresh.url)
  expect(created).toEqual([fresh.url])
  store.clear()
  expect(store.peek('image', 1)).toBeNull()
  expect(revoked).toEqual([])
  store.release(fresh, true)
  expect(revoked).toEqual([fresh.url])
})

test('source switching also rejects a waiter resuming from an old-source cache hit', async () => {
  const store = new AttachmentThumbnailStore({ cancel: async () => false })
  let oldReads = 0, newReads = 0
  const stale = store.acquire(request('shared', async () => { oldReads++; return bytes() }))
  const current = store.acquire({ ...request('shared', async () => { newReads++; return bytes() }), source: 2 })
  await expect(stale).rejects.toMatchObject({ name: 'AbortError' })
  const lease = await current
  expect(oldReads).toBe(1)
  expect(newReads).toBe(1)
  expect(created).toEqual([lease.url])
  store.release(lease)
  expect(revoked).toEqual([lease.url])
})

test('load failure retries up to 3 times and abort stops a delayed retry without another read', async () => {
  let attempts = 0
  const recovered = await readWithBoundedAttachmentThumbnailRetry(async () => {
    attempts++
    if (attempts <= 3) throw new Error('图片附件不可用')
    return 'ready'
  }, new AbortController().signal, 0)
  expect(recovered).toBe('ready')
  expect(attempts).toBe(4)

  attempts = 0
  await expect(readWithBoundedAttachmentThumbnailRetry(async () => {
    attempts++
    throw new Error('HTTP 503')
  }, new AbortController().signal, 0)).rejects.toThrow('HTTP 503')
  expect(attempts).toBe(4)

  attempts = 0
  const controller = new AbortController()
  const cancelled = readWithBoundedAttachmentThumbnailRetry(async () => {
    attempts++
    throw new Error('fetch failed')
  }, controller.signal, 20)
  controller.abort(new DOMException('离开视口', 'AbortError'))
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
  await new Promise(resolve => setTimeout(resolve, 30))
  expect(attempts).toBe(1)
})

test('observeAttachmentThumbnailPriority uses the latest entry and recovers from transient DOM-move detachments', () => {
  const original = globalThis.IntersectionObserver
  const instances: Array<{
    callback: IntersectionObserverCallback
    observed: Element[]
    unobserved: Element[]
    disconnected: boolean
  }> = []
  class FakeIntersectionObserver implements IntersectionObserver {
    readonly root = null
    readonly rootMargin: string
    readonly thresholds = [0]
    private readonly record: (typeof instances)[number]
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.rootMargin = options?.rootMargin ?? '0px'
      this.record = { callback, observed: [], unobserved: [], disconnected: false }
      instances.push(this.record)
    }
    observe(target: Element): void { this.record.observed.push(target) }
    unobserve(target: Element): void { this.record.unobserved.push(target) }
    disconnect(): void { this.record.disconnected = true }
    takeRecords(): IntersectionObserverEntry[] { return [] }
    emit(entries: Array<{ isIntersecting: boolean; rootBounds: DOMRectReadOnly | null }>): void {
      this.record.callback(entries as unknown as IntersectionObserverEntry[], this)
    }
  }
  globalThis.IntersectionObserver = FakeIntersectionObserver as unknown as typeof IntersectionObserver
  try {
    const element = { isConnected: true } as Element
    const updates: Array<string | null> = []
    const stop = observeAttachmentThumbnailPriority(element, '240px', value => updates.push(value))
    expect(instances).toHaveLength(2)
    const [viewport, proximity] = instances
    const rect = { x: 0, y: 0, width: 800, height: 600 } as DOMRectReadOnly
    const emit = (observer: (typeof instances)[number], entries: Array<{ isIntersecting: boolean; rootBounds: DOMRectReadOnly | null }>): void => {
      observer.callback(entries as unknown as IntersectionObserverEntry[], {
        observe: (target: Element) => observer.observed.push(target),
        unobserve: (target: Element) => observer.unobserved.push(target)
      } as unknown as IntersectionObserver)
    }

    // Batched [false, true] from insertBefore must apply the latest entry.
    emit(viewport, [{ isIntersecting: false, rootBounds: null }, { isIntersecting: true, rootBounds: rect }])
    emit(proximity, [{ isIntersecting: false, rootBounds: null }, { isIntersecting: true, rootBounds: rect }])
    expect(updates).toEqual(['visible', 'visible'])

    // A lone transient detach entry while still connected re-observes without dropping to null.
    emit(viewport, [{ isIntersecting: false, rootBounds: null }])
    emit(proximity, [{ isIntersecting: false, rootBounds: null }])
    expect(updates).toEqual(['visible', 'visible'])
    expect(viewport.unobserved).toEqual([element])
    expect(viewport.observed).toEqual([element, element])
    expect(proximity.unobserved).toEqual([element])
    expect(proximity.observed).toEqual([element, element])

    // Re-observation recovers normally.
    emit(viewport, [{ isIntersecting: true, rootBounds: rect }])
    emit(proximity, [{ isIntersecting: true, rootBounds: rect }])
    expect(updates).toEqual(['visible', 'visible', 'visible', 'visible'])

    // A genuinely off-screen element (non-null rootBounds) drops to null without re-observing.
    emit(viewport, [{ isIntersecting: false, rootBounds: rect }])
    emit(proximity, [{ isIntersecting: false, rootBounds: rect }])
    expect(updates.at(-1)).toBeNull()
    expect(viewport.observed).toHaveLength(2)
    expect(proximity.observed).toHaveLength(2)

    // Repeated rootBounds === null does not loop infinitely.
    emit(viewport, [{ isIntersecting: true, rootBounds: rect }])
    emit(viewport, [{ isIntersecting: false, rootBounds: null }])
    expect(viewport.observed).toHaveLength(3)
    emit(viewport, [{ isIntersecting: false, rootBounds: null }])
    expect(viewport.observed).toHaveLength(3)
    expect(updates.at(-1)).toBeNull()

    stop()
    expect(viewport.disconnected).toBe(true)
    expect(proximity.disconnected).toBe(true)
  } finally {
    globalThis.IntersectionObserver = original
  }
})
