import { subscribeEngineSource } from '../engine/source'

export interface ImageMiniature {
  /** Dimensions of the preview slot, not of the 36px bitmap. */
  width: number
  height: number
  pixels: ImageData
}

/** Independent from the much larger preview Blobs. Keys are authorized, versioned
 * preview identities, never a bare path, content digest or an image URL. */
export class ImageMiniatureCache {
  private readonly entries = new Map<string, ImageMiniature>()
  private readonly pending = new Map<number, string>()
  private bytes = 0

  constructor(private readonly maxEntries = 200, private readonly maxBytes = 2 * 1024 * 1024) {}

  peek(key: string): ImageMiniature | undefined { return this.entries.get(key) }

  delete(key: string): void {
    for (const [job, owner] of this.pending) {
      if (key === owner) { window.cancelIdleCallback(job); this.pending.delete(job) }
    }
    const previous = this.entries.get(key)
    if (previous) {
      this.entries.delete(key)
      this.bytes -= previous.pixels.data.byteLength
    }
  }

  clear(): void {
    for (const job of this.pending.keys()) window.cancelIdleCallback(job)
    this.pending.clear()
    this.entries.clear()
    this.bytes = 0
  }

  /** Called only after decode. Never retain the source element past its lease. */
  capture(key: string, image: HTMLImageElement, width = image.naturalWidth, height = image.naturalHeight): (() => void) | undefined {
    const hit = this.entries.get(key)
    if (hit) { this.entries.delete(key); this.entries.set(key, hit); return }
    if (!width || !height || typeof window.requestIdleCallback !== 'function') return
    const url = image.currentSrc
    const job = window.requestIdleCallback(() => {
      this.pending.delete(job)
      if (this.entries.has(key) || !image.isConnected || !image.complete || image.currentSrc !== url || !image.naturalWidth || !image.naturalHeight) return
      try {
        const scale = Math.min(1, 36 / Math.max(image.naturalWidth, image.naturalHeight))
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
        const context = canvas.getContext('2d', { willReadFrequently: true })
        if (!context) return
        // Soften once at miniature resolution, not on every full-size paint.
        context.filter = 'blur(0.9px)'
        context.drawImage(image, 0, 0, canvas.width, canvas.height)
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height)
        this.entries.set(key, { width, height, pixels })
        this.bytes += pixels.data.byteLength
        while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) this.delete(this.entries.keys().next().value!)
      } catch { /* Canvas readback is optional; the visible preview already succeeded. */ }
    })
    this.pending.set(job, key)
    return () => { if (this.pending.delete(job)) window.cancelIdleCallback(job) }
  }
}

export const imageMiniatures = new ImageMiniatureCache()
subscribeEngineSource(() => imageMiniatures.clear())
