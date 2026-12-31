import { MAX_RESULT_ASSET_BYTES } from '../final-result.js'

export class ImageResponsesError extends Error {}
export interface ResponsesImagePartialEvent {
  phase: 'in_progress' | 'generating' | 'partial_image'
  partialIndex: number
  dataUrl?: string
}
const reject = (message: string): never => { throw new ImageResponsesError(message) }
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const noImage = () => reject('Responses 没有返回一张完整图片，请检查调用模型、图像模型和网关的出图工具权限。')
const maxEvent = Math.ceil(MAX_RESULT_ASSET_BYTES / 3) * 4 + 256 * 1024
const MAX_PARTIAL_PREVIEW_BYTES = 2 * 1024 * 1024
const MAX_PARTIAL_PREVIEW_BASE64 = Math.ceil(MAX_PARTIAL_PREVIEW_BYTES / 3) * 4
const tooLarge = () => reject('Responses 图像数据超过大小上限。')

function partialImageDataUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_PARTIAL_PREVIEW_BASE64) return undefined
  // Check only the first 16 decoded bytes for PNG/JPEG/WebP magic without decoding the whole frame.
  const head = Buffer.from(raw.slice(0, 24), 'base64')
  let mime: 'image/png' | 'image/jpeg' | 'image/webp' | undefined
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) mime = 'image/png'
  else if (head.length >= 2 && head[0] === 0xff && head[1] === 0xd8) mime = 'image/jpeg'
  else if (head.length >= 12 && head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') mime = 'image/webp'
  if (!mime) return undefined
  return `data:${mime};base64,${raw}`
}
function imageItem(item: unknown): { id?: string; result: string } {
  if (!record(item) || item.type !== 'image_generation_call' || item.status !== 'completed' || typeof item.result !== 'string' || !item.result) return noImage()
  if (item.result.length > maxEvent) return tooLarge()
  return { id: typeof item.id === 'string' ? item.id : undefined, result: item.result }
}
function completedOutput(response: unknown, done?: { id?: string; result: string }): string {
  if (!record(response) || response.status !== 'completed' || response.error != null || response.incomplete_details != null || !Array.isArray(response.output)) return noImage()
  const items = response.output.filter(item => record(item) && item.type === 'image_generation_call')
  // A small completion envelope without repeated output is common in Codex-compatible streams.
  if (!items.length && done && !response.output.length) return done.result
  if (items.length !== 1) return noImage()
  const image = imageItem(items[0])
  if (done && (done.id && image.id && done.id !== image.id || done.result !== image.result)) return noImage()
  return image.result
}
export const responsesJsonImage = (value: unknown): string => completedOutput(value)

/** Each completed image may appear twice (output_item.done, then response.completed). Partial-image and tool-completed events are never deliverables, but valid partial previews are surfaced transiently. */
export async function readResponsesImageStream(
  response: Response,
  onPartial?: (event: ResponsesImagePartialEvent) => void
): Promise<string> {
  if (!response.body) return noImage()
  const reader = response.body.getReader()
  let release = false, total = 0, eventBytes = 0, remainingCR = false, eventCount = 0
  let lineParts: Uint8Array[] = [], data: string[] = [], eventName = '', finished: string | undefined
  let done: ReturnType<typeof imageItem> | undefined
  function finishEvent() {
    if (!data.length) { eventBytes = 0; eventName = ''; return }
    if (++eventCount > 16384) return tooLarge()
    const raw = data.join('\n'), name = eventName; data = []; eventName = ''; eventBytes = 0
    if (raw.trim() === '[DONE]') { if (!finished) return noImage(); return }
    let body: unknown
    try { body = JSON.parse(raw) } catch { return noImage() }
    if (!record(body) || typeof body.type !== 'string' || (name && name !== 'message' && name !== body.type)) return noImage()
    if (body.type === 'error' || body.type === 'response.failed' || body.type === 'response.incomplete' || body.type === 'response.cancelled' || finished !== undefined) return noImage()
    if (body.type === 'response.image_generation_call.in_progress') {
      try { onPartial?.({ phase: 'in_progress', partialIndex: 0 }) } catch { /* transient preview must never abort delivery */ }
    } else if (body.type === 'response.image_generation_call.generating') {
      try { onPartial?.({ phase: 'generating', partialIndex: 0 }) } catch { /* ignore */ }
    } else if (body.type === 'response.image_generation_call.partial_image') {
      const idx = typeof body.partial_image_index === 'number' && Number.isInteger(body.partial_image_index) && body.partial_image_index >= 0
        ? body.partial_image_index
        : 0
      const dataUrl = partialImageDataUrl(body.partial_image_b64)
      if (dataUrl) {
        try { onPartial?.({ phase: 'partial_image', partialIndex: idx, dataUrl }) } catch { /* ignore */ }
      }
    } else if (body.type === 'response.output_item.done' && record(body.item) && body.item.type === 'image_generation_call') {
      if (done) return noImage()
      done = imageItem(body.item)
    } else if (body.type === 'response.completed') finished = completedOutput(body.response, done)
  }
  function line() {
    const text = Buffer.concat(lineParts).toString('utf8'); lineParts = []
    if (!text) { finishEvent(); return }
    if (text.startsWith('data:')) data.push(text.slice(5).replace(/^ /, ''))
    else if (text.startsWith('event:')) eventName = text.slice(6).trim()
  }
  try {
    // Bound memory before JSON decoding; collect slices instead of repeatedly copying a many-MiB Base64 line.
    const streamLimit = maxEvent * 2 + 1024 * 1024
    if (Number(response.headers.get('content-length') ?? 0) > streamLimit) return tooLarge()
    for (;;) {
      const { done: eof, value } = await reader.read(); if (eof) break
      total += value.length; if (total > streamLimit) return tooLarge()
      let start = 0
      for (let i = 0; i < value.length; i++) {
        const c = value[i]
        if (remainingCR) { remainingCR = false; if (c === 10) { start = i + 1; continue } }
        if (c !== 10 && c !== 13) continue
        eventBytes += i - start + 1; if (eventBytes > maxEvent) return tooLarge()
        if (i > start) lineParts.push(value.subarray(start, i)); line(); remainingCR = c === 13; start = i + 1
      }
      if (start < value.length) { eventBytes += value.length - start; if (eventBytes > maxEvent) return tooLarge(); lineParts.push(value.subarray(start)) }
      // response.completed is terminal. Do not wait for a proxy to close its keep-alive socket.
      if (finished !== undefined) return finished
    }
    // EOF before a framed completion is not proof of success even when output_item.done was received.
    release = true; return noImage()
  } finally { if (!release) await reader.cancel().catch(() => undefined); reader.releaseLock() }
}
