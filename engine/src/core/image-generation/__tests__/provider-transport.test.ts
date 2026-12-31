import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCanvas } from '@napi-rs/canvas'
import { generateImage, probeImageConnection } from '../client.js'

// Assert the request at the fetch boundary; the desktop integration covers real HTTP sockets.
const model = 'design-alias'
const connection = { model, baseUrl: 'https://gateway.example/custom/v1', apiKey: 'test-only', extraHeaders: { 'X-Test-Route': 'images' } }
const image = () => createCanvas(7, 5).toBuffer('image/png')
const result = (row: object) => Response.json({ data: [row] })
afterEach(() => vi.unstubAllGlobals())

describe('image provider transport', () => {
  it('fetches a same-origin returned original once, with no generation credentials attached', async () => {
    const bytes = image(); const requests: { url: string; options: RequestInit }[] = []
    vi.stubGlobal('fetch', async (target: string | URL, options: RequestInit) => {
      requests.push({ url: String(target), options })
      return options.method === 'POST' ? result({ url: '/files/output?ticket=example' }) : new Response(new Uint8Array(bytes))
    })
    const actual = await generateImage(connection, 'a small green boat')
    expect(actual.extension).toBe('png'); expect(actual.bytes.equals(bytes)).toBe(true); expect(actual.width).toBe(7); expect(actual.height).toBe(5)
    expect(requests.map(r => [r.url, r.options.method])).toEqual([[connection.baseUrl + '/images/generations', 'POST'], ['https://gateway.example/files/output?ticket=example', 'GET']])
    expect(JSON.parse(String(requests[0].options.body))).toEqual({ model, prompt: 'a small green boat', n: 1, aspect_ratio: '4:3' })
    expect(new Headers(requests[0].options.headers).get('authorization')).toBe('Bearer test-only')
    expect(requests[1].options.redirect).toBe('manual'); const fileHeaders = new Headers(requests[1].options.headers)
    expect(fileHeaders.has('authorization') || fileHeaders.has('x-test-route') || fileHeaders.has('cookie')).toBe(false)
  })
  it('lets an explicit custom authorization header override the API key default', async () => {
    const send = vi.fn(async () => result({ b64_json: image().toString('base64') })); vi.stubGlobal('fetch', send)
    await generateImage({ ...connection, extraHeaders: { ...connection.extraHeaders, Authorization: 'Custom fixture-token' } }, 'a tree')
    const sent = new Headers((send.mock.calls[0] as unknown as [string, RequestInit])[1].headers)
    expect(sent.get('authorization')).toBe('Custom fixture-token')
    expect(sent.get('x-test-route')).toBe('images')
  })
  it('declines a third-party original or a redirected download without regenerating', async () => {
    const cross = vi.fn(async () => result({ url: 'https://elsewhere.example/original.png' })); vi.stubGlobal('fetch', cross)
    await expect(generateImage(connection, 'a tree')).rejects.toThrow(/不属于当前图像网关/); expect(cross).toHaveBeenCalledTimes(1)
    const redirect = vi.fn().mockResolvedValueOnce(result({ url: '/file' })).mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/file' } })); vi.stubGlobal('fetch', redirect)
    await expect(generateImage(connection, 'a tree')).rejects.toThrow('网关返回了原图跳转地址，图片未保存，也没有重复生成。请让网关返回 Base64 图片（b64_json）或同一站点无需跳转的原图直链。'); expect(redirect).toHaveBeenCalledTimes(2)
  })
  it('refuses a corrupt original before exposing bytes to the result publisher', async () => {
    const invalid = Buffer.from(image()); invalid[invalid.indexOf('IDAT') + 4] ^= 255
    const send = vi.fn(async () => result({ b64_json: invalid.toString('base64') })); vi.stubGlobal('fetch', send)
    await expect(generateImage(connection, 'a tree')).rejects.toThrow(/图像像素|图片数据/); expect(send).toHaveBeenCalledTimes(1)
  })
  it('checks metadata without billing or sending a chat, and does not mistake a missing probe for a missing model', async () => {
    const request = vi.fn().mockResolvedValueOnce(Response.json({ id: model })).mockResolvedValueOnce(new Response(null, { status: 405 })); vi.stubGlobal('fetch', request)
    await probeImageConnection(connection); await expect(probeImageConnection(connection)).rejects.toThrow(/无法通过连接测试验证/)
    expect(request.mock.calls.map(([url, opts]) => [url, opts?.method ?? 'GET'])).toEqual(Array(2).fill([connection.baseUrl + '/models/' + model, 'GET']))
  })
  it('prevents extraParams from overriding single-frame billing count or explicit size/quality on generations and edits', async () => {
    const requests: RequestInit[] = []
    vi.stubGlobal('fetch', async (_url: string | URL, init: RequestInit) => {
      requests.push(init)
      return result({ b64_json: image().toString('base64') })
    })
    const mediaConfig = { size: '1536x1024', quality: 'medium', extraParams: { n: 4, N: 3, size: '256x256', quality: 'high', style: 'vivid' } }
    await generateImage({ ...connection, mediaConfig }, 'a tree')
    expect(JSON.parse(String(requests[0].body))).toEqual({ model, prompt: 'a tree', n: 1, size: '1536x1024', quality: 'medium', style: 'vivid' })
    await generateImage({ ...connection, mediaConfig }, 'edit tree', undefined, [{ name: 'base.png', bytes: image(), mimeType: 'image/png' }])
    const form = requests[1].body as FormData
    expect(form.get('n')).toBe('1')
    expect(form.get('size')).toBe('1536x1024')
    expect(form.get('quality')).toBe('medium')
    expect(form.get('style')).toBe('vivid')
  })
  it('defaults fresh text-to-image to 4:3 with model-compatible fallbacks while preserving 2K sizes, explicit auto, extraParams and reference edits', async () => {
    const requests: RequestInit[] = []
    vi.stubGlobal('fetch', async (_url: string | URL, init: RequestInit) => {
      requests.push(init)
      return result({ b64_json: image().toString('base64') })
    })
    await generateImage({ ...connection, model: 'gpt-image-1' }, 'a bird')
    await generateImage({ ...connection, model: 'dall-e-3' }, 'a bird')
    await generateImage({ ...connection, model: 'dall-e-2' }, 'a bird')
    await generateImage({ ...connection, model: 'gpt-image-2.6-flare' }, 'a bird')
    await generateImage({ ...connection, model: 'gpt-image-2.6-flare', mediaConfig: { aspectRatio: '4:3', size: '2048x1536', quality: 'high' } }, '2k bird')
    await generateImage({ ...connection, model: 'gpt-image-1', mediaConfig: { size: 'auto' } }, 'auto size')
    await generateImage({ ...connection, model: 'gpt-image-2.6-flare', mediaConfig: { aspectRatio: 'auto' } }, 'auto aspect')
    await generateImage({ ...connection, model: 'flux-custom', mediaConfig: { extraParams: { size: '1280x960' } } }, 'extra size')
    await generateImage({ ...connection, model: 'gpt-image-2.6-flare' }, 'edit bird', undefined, [{ name: 'base.png', bytes: image(), mimeType: 'image/png' }])
    expect(JSON.parse(String(requests[0].body))).toEqual({ model: 'gpt-image-1', prompt: 'a bird', n: 1, size: '1536x1024' })
    expect(JSON.parse(String(requests[1].body))).toEqual({ model: 'dall-e-3', prompt: 'a bird', n: 1, size: '1792x1024', response_format: 'b64_json' })
    expect(JSON.parse(String(requests[2].body))).toEqual({ model: 'dall-e-2', prompt: 'a bird', n: 1, size: '1024x1024', response_format: 'b64_json' })
    expect(JSON.parse(String(requests[3].body))).toEqual({ model: 'gpt-image-2.6-flare', prompt: 'a bird', n: 1, aspect_ratio: '4:3' })
    expect(JSON.parse(String(requests[4].body))).toEqual({ model: 'gpt-image-2.6-flare', prompt: '2k bird', n: 1, size: '2048x1536', quality: 'high' })
    expect(JSON.parse(String(requests[5].body))).toEqual({ model: 'gpt-image-1', prompt: 'auto size', n: 1 })
    expect(JSON.parse(String(requests[6].body))).toEqual({ model: 'gpt-image-2.6-flare', prompt: 'auto aspect', n: 1 })
    expect(JSON.parse(String(requests[7].body))).toEqual({ model: 'flux-custom', prompt: 'extra size', n: 1, size: '1280x960' })
    const editForm = requests[8].body as FormData
    expect(editForm.get('size')).toBeNull()
    expect(editForm.get('aspect_ratio')).toBeNull()
  })
})
