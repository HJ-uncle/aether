import { normalizeRelativeDotSegments } from '@shared/path-safety'
import { t } from '@renderer/core/i18n'
import { mimeFor } from '../../../core/editor/preview'
import { classifyChatLink } from './chat-link'
import { rasterDataUrl, validRasterPrefix } from './tool-image'

export type ChatImageSource =
  | { kind: 'data'; src: string }
  | { kind: 'file'; path: string }
  | { kind: 'unavailable'; message: string }

export const MAX_CHAT_IMAGE_BYTES = 20 * 1024 * 1024
const tooLargeError = (): string => t('conversation.s1.chatImageSource.tooLarge')
const invalidImageError = (): string => t('conversation.s1.chatImageSource.invalidImage')
const invalidPathError = (): string => t('conversation.s1.chatImageSource.invalidPath')
const SVG_MIME = 'image/svg+xml'

function assertByteLimit(size: number): void {
  if (!Number.isFinite(size) || size < 0) throw new Error(invalidImageError())
  if (size > MAX_CHAT_IMAGE_BYTES) throw new Error(tooLargeError())
}

function boundedBase64(value: string): string {
  const data = value.replace(/[\u0009-\u000d\u0020]/g, '')
  if (!data || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new Error(invalidImageError())
  assertByteLimit(data.length / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0))
  return data
}

function encodeBytes(bytes: Uint8Array): string {
  assertByteLimit(bytes.byteLength)
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
  }
  return btoa(binary)
}

function assertSvgRoot(text: string): void {
  const root = text.replace(/^\uFEFF/, '').trimStart()
    .replace(/^(?:(?:<\?xml\b[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE\s+svg\b[^>]*>)\s*)*/i, '')
  if (!/^<svg(?:\s|\/?>)/i.test(root)) throw new Error(invalidImageError())
}

function svgDataUrl(text: string): string {
  if (text.length > MAX_CHAT_IMAGE_BYTES) throw new Error(tooLargeError())
  const bytes = new TextEncoder().encode(text)
  assertByteLimit(bytes.byteLength)
  assertSvgRoot(text)
  return `data:${SVG_MIME};base64,${encodeBytes(bytes)}`
}

function svgBase64Source(data: string): string {
  const payload = boundedBase64(data)
  let text: string
  try {
    const binary = atob(payload)
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch { throw new Error(invalidImageError()) }
  return svgDataUrl(text)
}

function imageDataSource(value: string): string {
  const comma = value.indexOf(',')
  if (comma < 0) throw new Error(invalidImageError())
  const header = value.slice(0, comma).toLowerCase()
  const body = value.slice(comma + 1)
  if (/^data:image\/svg\+xml(?:;(?:charset=(?:utf-8|us-ascii)|utf8))?(?:;base64)?$/.test(header)) {
    if (header.endsWith(';base64')) return svgBase64Source(body)
    // Percent data is decoded once; encoded percent signs inside SVG text are literal.
    if (body.length > MAX_CHAT_IMAGE_BYTES * 3) throw new Error(tooLargeError())
    return svgDataUrl(decodeURIComponent(body))
  }
  if (!/^data:image\/[a-z0-9.+-]+;base64$/.test(header)) throw new Error(invalidImageError())
  const data = boundedBase64(body)
  const source = rasterDataUrl(`${header},${data}`)
  if (!source) throw new Error(invalidImageError())
  return source
}

// Resolve before classification so the preview, lightbox and fallback link use the same path.
// Do not rebase URLs (including engine downloads), absolute paths or chat messages.
export function markdownImageHref(href: string, documentPath?: string): string {
  if (!documentPath) return href
  const value = href.trim()
  if (!value || /^(?:[/\\#]|[a-z][a-z0-9+.-]*:)/i.test(value)) return href
  const path = normalizeRelativeDotSegments(documentPath)
  const directory = path.slice(0, path.lastIndexOf('/') + 1)
  return directory + normalizeRelativeDotSegments(value)
}

function filePath(value: string): string {
  const path = normalizeRelativeDotSegments(value.replace(/^\/(?=[A-Za-z]:[\\/])/, ''))
  if (!path || path.startsWith('#') || path.startsWith('//') || /[\u0000-\u001f\u007f]/.test(path) ||
      /^[A-Za-z]:(?![\\/])/.test(path) ||
      (/^[a-z][a-z0-9+.-]*:/i.test(path) && !/^[A-Za-z]:[\\/]/.test(path)) ||
      path.replace(/\\/g, '/').split('/').some(part => part === '.' || part === '..')) throw new Error(invalidPathError())
  // Do not URL-decode filesystem paths: %, #, spaces and Unicode belong to the name.
  return path
}

function localFileUrlPath(href: string): string {
  // Requiring an empty authority also rejects file://localhost, which URL
  // normalizes to an empty hostname and would otherwise evade the host check.
  if (!/^file:\/\/\//i.test(href) || /[?#]/.test(href)) throw new Error(t('conversation.s1.chatImageSource.localFileUrlRequired'))
  const url = new URL(href)
  if (url.hostname || url.username || url.password || url.search || url.hash || /%2f|%5c/i.test(url.pathname)) throw new Error(invalidPathError())
  return filePath(decodeURIComponent(url.pathname))
}

/** Classification never reads a file or authorizes a path. The caller must use
 * the message's authenticated session target for every returned file path. */
export function classifyChatImage(href: string, sessionId?: string, engineBaseUrl?: string): ChatImageSource {
  try {
    const value = href.trim()
    if (/^data:/i.test(value)) return { kind: 'data', src: imageDataSource(value) }
    if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error(invalidPathError())
    if (/^file:/i.test(value)) return { kind: 'file', path: localFileUrlPath(value) }
    if (value.startsWith('/api/') || /^https?:/i.test(value)) {
      const target = classifyChatLink(value, sessionId, engineBaseUrl)
      if (target.kind === 'artifact') return { kind: 'file', path: target.path }
      if (target.kind === 'invalid') return { kind: 'unavailable', message: target.message }
      return { kind: 'unavailable', message: t('conversation.s1.chatImageSource.externalUnsupported') }
    }
    return { kind: 'file', path: filePath(value) }
  } catch (error) {
    return { kind: 'unavailable', message: error instanceof URIError || error instanceof TypeError
      ? invalidImageError() : error instanceof Error ? error.message : invalidImageError() }
  }
}

export function chatImageFileMime(path: string): string | null {
  const name = path.replace(/\\/g, '/').split('/').pop() ?? ''
  const mime = /\.svg$/i.test(name) ? SVG_MIME : mimeFor(name)
  return mime?.startsWith('image/') ? mime : null
}

/** Keep SVG in an img document and validate raster signatures before exposing the binary Blob. */
export function chatImageFileBlob(file: { path: string; bytes: ArrayBuffer }): Blob {
  assertByteLimit(file.bytes.byteLength)
  const mime = chatImageFileMime(file.path)
  const type = mime === 'image/apng' ? 'image/png' : mime
  if (!type) throw new Error(invalidImageError())
  const bytes = new Uint8Array(file.bytes)
  if (type === SVG_MIME) {
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw new Error(invalidImageError()) }
    assertSvgRoot(text)
  } else if (type === 'image/x-icon') {
    if (bytes.length < 6 || bytes[0] !== 0 || bytes[1] !== 0 || bytes[2] !== 1 || bytes[3] !== 0 || !(bytes[4] || bytes[5])) throw new Error(invalidImageError())
  } else if (!validRasterPrefix(type, String.fromCharCode(...bytes.subarray(0, 48)))) throw new Error(invalidImageError())
  return new Blob([file.bytes], { type })
}
