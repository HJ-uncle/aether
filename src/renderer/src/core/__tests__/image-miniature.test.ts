import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { publishEngineSource } from '../engine/source'
import { ImageMiniatureCache, imageMiniatures } from '../workbench/image-miniature'

const jobs = new Map<number, () => void>()
const drawImage = vi.fn()
const getImageData = vi.fn((_x: number, _y: number, width: number, height: number) => ({
  width, height, data: new Uint8ClampedArray(width * height * 4)
}))
const image = (naturalWidth = 16, naturalHeight = 8): HTMLImageElement => ({
  naturalWidth, naturalHeight, currentSrc: 'blob:first', complete: true, isConnected: true
} as HTMLImageElement)

function flushIdle(): void {
  for (const [id, job] of jobs) { jobs.delete(id); job() }
}

let cache: ImageMiniatureCache
beforeEach(() => {
  cache = new ImageMiniatureCache()
  let next = 0
  vi.stubGlobal('window', {
    requestIdleCallback(job: () => void) { jobs.set(++next, job); return next },
    cancelIdleCallback(id: number) { jobs.delete(id) }
  })
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => ({ drawImage, getImageData }) }) })
})
afterEach(() => {
  imageMiniatures.clear()
  publishEngineSource({ mode: 'embedded', baseUrl: '', phase: 'idle', meshPeer: null })
  jobs.clear()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it.each([[720, 360, 36, 18], [240, 960, 9, 36], [1, 1024, 1, 36], [16, 8, 16, 8]])(
  '%i×%i 等比缩至长边最多 36px，不放大小图，独立保留预览尺寸', (w, h, width, height) => {
    const img = image(w, h)
    cache.capture('preview', img, w * 2, h * 2)
    expect(drawImage).not.toHaveBeenCalled()
    flushIdle()
    expect(drawImage).toHaveBeenCalledWith(img, 0, 0, width, height)
    expect(cache.peek('preview')).toMatchObject({ width: w * 2, height: h * 2, pixels: { width, height } })
  }
)

it('同键并发和再次命中均不重复绘制或读回', () => {
  cache.capture('same', image())
  cache.capture('same', image())
  flushIdle()
  cache.capture('same', image())
  flushIdle()
  expect(drawImage).toHaveBeenCalledTimes(1)
  expect(getImageData).toHaveBeenCalledTimes(1)
})

it('默认 LRU 保留 200 项，重新展示首项后淘汰第二项', () => {
  const keys = Array.from({ length: 201 }, (_, i) => String(i))
  for (const key of keys.slice(0, 200)) cache.capture(key, image())
  flushIdle()
  cache.capture('0', image())
  cache.capture('200', image())
  flushIdle()
  expect(keys.filter(key => cache.peek(key))).toEqual(['0', ...keys.slice(2)])
})

it('按 RGBA 实际字节淘汰，恰好达到上限时保留', () => {
  const small = new ImageMiniatureCache(10, 16)
  for (const key of ['a', 'b', 'c']) small.capture(key, image(2, 1))
  flushIdle()
  expect(['a', 'b', 'c'].filter(key => small.peek(key))).toEqual(['b', 'c'])
})

it('空闲前断开、换源或未解码的图片不写入缓存', () => {
  for (const change of [{ isConnected: false }, { currentSrc: 'blob:other' }, { complete: false }]) {
    const img = image()
    cache.capture('stale', img)
    Object.assign(img, change)
    flushIdle()
    expect(cache.peek('stale')).toBeUndefined()
  }
  expect(drawImage).not.toHaveBeenCalled()
})

it('取消租约与删除指定键撤销各自的空闲任务，不影响其他图片', () => {
  const cancel = cache.capture('cancel', image())
  cache.capture('delete', image())
  cache.capture('keep', image())
  cancel!()
  cache.delete('delete')
  expect(jobs.size).toBe(1)
  flushIdle()
  expect(cache.peek('keep')).toBeDefined()
  cache.delete('keep')
  expect(cache.peek('keep')).toBeUndefined()
})

it.each(['主动清空', '引擎实例切换'])('%s 同时移除位图和待执行任务', reason => {
  const engine = { mode: 'embedded', baseUrl: '', phase: 'ready', instanceId: 'first', meshPeer: null } as const
  publishEngineSource(engine)
  imageMiniatures.capture('cached', image())
  flushIdle()
  expect(imageMiniatures.peek('cached')).toBeDefined()
  imageMiniatures.capture('pending', image())
  if (reason === '主动清空') imageMiniatures.clear()
  else publishEngineSource({ ...engine, instanceId: 'second' })
  expect(jobs.size).toBe(0)
  expect(imageMiniatures.peek('cached')).toBeUndefined()
  expect(imageMiniatures.peek('pending')).toBeUndefined()
})

it('画布读回失败不缓存错误，允许同键重试', () => {
  getImageData.mockImplementationOnce(() => { throw new Error('tainted canvas') })
  cache.capture('retry', image())
  expect(flushIdle).not.toThrow()
  expect(cache.peek('retry')).toBeUndefined()
  cache.capture('retry', image())
  flushIdle()
  expect(cache.peek('retry')?.pixels.width).toBe(16)
})
