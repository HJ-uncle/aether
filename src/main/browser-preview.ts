import { tMain } from './i18n'
import type { Session } from 'electron'
import './protocol-schemes'
import { randomBytes } from 'node:crypto'
import { open, realpath, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { WORKSPACE_PREVIEW_SCHEME } from '../shared/browser'
import { assertAllowed } from './fs/file-service'

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav'
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

interface PreviewEntry {
  origin: string
  root: string
  access?: BrowserPreviewAccess
}

/** Issued only by the main process after checking the authenticated session.
 * This permission never enters the general desktop filesystem allow-list. */
export interface BrowserPreviewAccess {
  key: string
  root: string
  validate(): Promise<void>
}

export interface BrowserPreviewAuthorization {
  origin: string
  file?: { path: string; name: string }
}

// Multiple windows or test instances may share a persistent Electron session.
// Dispatch by random origin through a single per-session protocol handler.
const sessionRegistries = new WeakMap<Session, Set<BrowserPreviewServer>>()

/** Serve workspace HTML previews over an isolated custom protocol without binding a local TCP port. */
export class BrowserPreviewServer {
  private readonly entriesByKey = new Map<string, PreviewEntry>()
  private readonly entriesByOrigin = new Map<string, PreviewEntry>()
  private readonly attachedSessions = new Set<Session>()
  private disposed = false

  async open(filePath: string, workspaceRoot: string, access?: BrowserPreviewAccess): Promise<string> {
    if (this.disposed) throw new Error(tMain('bPreview.disposed'))
    await access?.validate()
    const root = await realpath(access ? access.root : assertAllowed(workspaceRoot))
    const target = await realpath(access ? filePath : assertAllowed(filePath))
    await access?.validate()
    if (this.disposed) throw new Error(tMain('bPreview.disposed'))
    if (!within(root, target) || !['.html', '.htm'].includes(extname(target).toLowerCase())) {
      throw new Error(tMain('bPreview.selectWsHtml'))
    }
    const key = JSON.stringify([access?.key ?? null, root])
    let entry = this.entriesByKey.get(key)
    if (!entry) {
      const origin = `${WORKSPACE_PREVIEW_SCHEME}://${randomBytes(24).toString('hex')}`
      entry = { origin, root, access }
      this.entriesByKey.set(key, entry)
      this.entriesByOrigin.set(origin, entry)
    }
    await access?.validate()
    if (this.disposed) throw new Error(tMain('bPreview.disposed'))
    return `${entry.origin}/${relative(root, target).split(sep).map(encodeURIComponent).join('/')}`
  }

  attach(browserSession: Session): void {
    if (this.disposed || this.attachedSessions.has(browserSession) || typeof browserSession.protocol?.handle !== 'function') return
    let registry = sessionRegistries.get(browserSession)
    if (!registry) {
      registry = new Set()
      sessionRegistries.set(browserSession, registry)
      browserSession.protocol.handle(WORKSPACE_PREVIEW_SCHEME, request => {
        try {
          const parsed = new URL(request.url)
          const origin = `${parsed.protocol}//${parsed.host}`
          for (const candidate of registry!) {
            if (candidate.ownsOrigin(origin)) return candidate.respond(request)
          }
        } catch { /* fall through to 404 */ }
        return new Response('Not found', { status: 404 })
      })
    }
    registry.add(this)
    this.attachedSessions.add(browserSession)
  }

  ownsOrigin(origin: string): boolean {
    return !this.disposed && this.entriesByOrigin.has(origin)
  }

  normalize(input: string, allowedOrigin: string): string {
    const url = new URL(input.trim())
    const origin = `${url.protocol}//${url.host}`
    const entry = this.entriesByOrigin.get(allowedOrigin)
    if (this.disposed || url.protocol !== `${WORKSPACE_PREVIEW_SCHEME}:` || origin !== allowedOrigin || !entry
      || url.username || url.password) {
      throw new Error(tMain('bPreview.outsideWs'))
    }
    const decoded = decodeURIComponent(url.pathname.slice(1))
    if (decoded.includes('\0') || !within(entry.root, resolve(entry.root, decoded))) {
      throw new Error(tMain('bPreview.pathTraversal'))
    }
    return url.href
  }

  resolveDisplayInfo(input: string): { path: string; name: string } | undefined {
    try {
      const url = new URL(input.trim())
      if (this.disposed || url.protocol !== `${WORKSPACE_PREVIEW_SCHEME}:`) return undefined
      const entry = this.entriesByOrigin.get(`${url.protocol}//${url.host}`)
      if (!entry) return undefined
      const decoded = decodeURIComponent(url.pathname.slice(1))
      if (!decoded || decoded.includes('\0')) return undefined
      const requested = resolve(entry.root, decoded)
      if (!within(entry.root, requested)) return undefined
      return { path: requested, name: basename(requested) }
    } catch {
      return undefined
    }
  }

  authorize(input: string): BrowserPreviewAuthorization | undefined {
    try {
      const url = new URL(input.trim())
      if (this.disposed || url.protocol !== `${WORKSPACE_PREVIEW_SCHEME}:`) return undefined
      const origin = `${url.protocol}//${url.host}`
      if (!this.entriesByOrigin.has(origin)) return undefined
      this.normalize(input, origin)
      return { origin, file: this.resolveDisplayInfo(input) }
    } catch {
      return undefined
    }
  }

  async respond(request: Request): Promise<Response> {
    try {
      if (this.disposed) return new Response('Preview closed', { status: 503 })
      if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 })
      const url = new URL(request.url)
      if (url.protocol !== `${WORKSPACE_PREVIEW_SCHEME}:`) return new Response('Not found', { status: 404 })
      const entry = this.entriesByOrigin.get(`${url.protocol}//${url.host}`)
      if (!entry) return new Response('Not found', { status: 404 })
      const path = decodeURIComponent(url.pathname.slice(1))
      if (path.includes('\0')) return new Response('Forbidden', { status: 403 })
      await entry.access?.validate()
      const requested = resolve(entry.root, path)
      if (!within(entry.root, requested)) return new Response('Forbidden', { status: 403 })
      const candidate = await realpath(entry.access ? requested : assertAllowed(requested))
      if (!within(entry.root, candidate)) return new Response('Forbidden', { status: 403 })
      const info = await stat(candidate)
      if (!info.isFile()) return new Response('File unavailable', { status: 404 })
      // Stream straight from disk so preview size is not bounded; the unguessable origin remains the access check.
      const handle = await open(candidate, 'r')
      let body: ReadableStream | null = null
      try {
        if (request.method !== 'HEAD' && info.size > 0) body = Readable.toWeb(handle.createReadStream()) as ReadableStream
      } finally {
        if (!body) await handle.close()
      }
      // A session can be rebound or deleted while disk IO is pending.
      // Never send headers or bytes until the owning binding is rechecked.
      await entry.access?.validate()
      if (this.disposed || !this.entriesByOrigin.has(entry.origin)) { body?.cancel().catch(() => {}); return new Response('Preview closed', { status: 503 }) }
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': MIME[extname(candidate).toLowerCase()] ?? 'application/octet-stream',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer'
        }
      })
    } catch {
      return new Response('File unavailable', { status: 404 })
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.entriesByKey.clear()
    this.entriesByOrigin.clear()
    for (const browserSession of this.attachedSessions) {
      const registry = sessionRegistries.get(browserSession)
      registry?.delete(this)
      if (registry && registry.size === 0) {
        sessionRegistries.delete(browserSession)
        try { browserSession.protocol.unhandle(WORKSPACE_PREVIEW_SCHEME) } catch { /* ignore destroyed session */ }
      }
    }
    this.attachedSessions.clear()
  }
}
