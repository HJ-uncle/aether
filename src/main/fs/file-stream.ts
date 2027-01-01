import { randomBytes } from 'node:crypto'
import * as fsp from 'node:fs/promises'
import { Readable } from 'node:stream'
import { protocol, type WebContents } from 'electron'
import '../protocol-schemes'
import { streamMediaMimeFor } from '../../shared/file-signature'
import type { FileStreamAuthorizeInput } from '../../shared/ipc'
import { tMain } from '../i18n'
import { engineHost } from '../engine/host'
import { engineTargetError, type EngineIdentity } from '../engine/protocol'
import { assertSafeExternalReadPath } from './file-service'

/**
 * `aether-file://<token>` streams one audio/video file with HTTP Range support, so a
 * player seeks natively and no file size has to be capped. Local files come straight
 * from disk; remote-engine files are proxied from the engine's stream route. Each
 * grant is bound to the window that asked for it; the unguessable token is the only
 * way to reach the file, and it dies with that window or an explicit release.
 */
export const FILE_STREAM_SCHEME = 'aether-file'
const MAX_GRANTS_PER_OWNER = 256
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,160}$/

type FileStreamGrant = { ownerId: number; mime: string } & (
  | { kind: 'local'; path: string }
  | { kind: 'engine'; sessionId: string; path: string; bindingEpoch?: string; expectedEngine: EngineIdentity })

const grants = new Map<string, FileStreamGrant>()
const owners = new Set<number>()
let protocolRegistered = false

function trackOwner(owner: WebContents): void {
  if (owners.has(owner.id)) return
  owners.add(owner.id)
  const release = (): void => {
    for (const [token, grant] of grants) if (grant.ownerId === owner.id) grants.delete(token)
  }
  owner.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) release()
  })
  owner.on('render-process-gone', release)
  owner.once('destroyed', () => {
    release()
    owners.delete(owner.id)
  })
}

function issue(owner: WebContents, grant: FileStreamGrant): string {
  trackOwner(owner)
  // The same window streaming the same file reuses its grant so a re-render keeps <video> stable.
  for (const [token, existing] of grants) {
    if (existing.ownerId === owner.id && existing.kind === grant.kind && existing.path === grant.path &&
        (grant.kind === 'local' || (existing as { sessionId?: string }).sessionId === grant.sessionId)) {
      return `${FILE_STREAM_SCHEME}://${token}`
    }
  }
  const owned = [...grants.values()].filter(g => g.ownerId === owner.id)
  while (owned.length >= MAX_GRANTS_PER_OWNER) {
    const oldest = owned.shift()
    if (oldest) for (const [token, g] of grants) if (g === oldest) { grants.delete(token); break }
  }
  const token = randomBytes(24).toString('hex')
  grants.set(token, grant)
  return `${FILE_STREAM_SCHEME}://${token}`
}

/** Issue a window-bound playback URL for a local audio/video file. */
export async function authorizeFileStream(filePath: string, owner: WebContents): Promise<{ url: string; size: number }> {
  const mime = streamMediaMimeFor(filePath)
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0') || !mime) {
    throw new Error(tMain('fsService.invalidExternalPath'))
  }
  assertSafeExternalReadPath(filePath)
  const real = await fsp.realpath(filePath)
  assertSafeExternalReadPath(real)
  const stat = await fsp.stat(real)
  if (!stat.isFile()) throw new Error(tMain('fsService.cannotPreviewFolder'))
  return { url: issue(owner, { kind: 'local', ownerId: owner.id, path: real, mime }), size: stat.size }
}

/** Issue a window- and engine-bound playback URL for a file inside a remote engine's bound workspace. */
export async function authorizeEngineFileStream(input: FileStreamAuthorizeInput, owner: WebContents): Promise<{ url: string; size: number }> {
  if (!input || typeof input !== 'object' || !input.expectedEngine ||
      typeof input.sessionId !== 'string' || !ID_PATTERN.test(input.sessionId) ||
      typeof input.path !== 'string' || !input.path.trim() || input.path.includes('\0') || /[\\/]/.test(input.path.slice(0, 1)) ||
      input.path.split(/[\\/]+/).includes('..')) {
    throw new Error(tMain('mediaSave.invalidPlayParams'))
  }
  const snapshot = engineHost.getSnapshot()
  const changed = engineTargetError(snapshot, input.expectedEngine)
  if (changed || snapshot.phase !== 'ready') throw new Error(changed || tMain('engine.notReadyMedia'))
  const mime = streamMediaMimeFor(input.path)
  if (!mime) throw new Error(tMain('fsService.invalidExternalPath'))
  // A HEAD request confirms the file exists and gives the size without transferring content.
  const query = new URLSearchParams({ sessionId: input.sessionId, path: input.path, ...(input.bindingEpoch ? { bindingEpoch: input.bindingEpoch } : {}) })
  const headers = await engineHost.prepareRequestHeaders(snapshot.baseUrl, 'general')
  const probe = await fetch(`${snapshot.baseUrl}/api/v1/workspace/file/stream?${query}`, { method: 'HEAD', headers, redirect: 'error', signal: engineHost.requestSignal })
  await probe.body?.cancel()
  if (!probe.ok) throw new Error(probe.status === 404 ? tMain('fsService.fileNotFound') : `stream ${probe.status}`)
  return {
    url: issue(owner, { kind: 'engine', ownerId: owner.id, sessionId: input.sessionId, path: input.path, bindingEpoch: input.bindingEpoch, expectedEngine: {
      mode: snapshot.mode, baseUrl: snapshot.baseUrl, instanceId: snapshot.instanceId, accountId: snapshot.accountId ?? null }, mime }),
    size: Number(probe.headers.get('content-length')) || 0
  }
}

export function releaseFileStream(url: unknown, owner: WebContents): void {
  if (typeof url !== 'string' || !url.startsWith(`${FILE_STREAM_SCHEME}://`)) return
  const token = url.slice(FILE_STREAM_SCHEME.length + 3)
  const grant = grants.get(token)
  if (grant?.ownerId === owner.id) grants.delete(token)
}

function parseRange(header: string | null, size: number): { start: number; end: number } | null | 'invalid' {
  const range = /^bytes=(\d*)-(\d*)$/.exec(header ?? '')
  if (!range || (!range[1] && !range[2])) return null
  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))
  const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
  return start > end || start >= size ? 'invalid' : { start, end }
}

async function serveLocal(grant: FileStreamGrant & { kind: 'local' }, request: Request): Promise<Response> {
  const handle = await fsp.open(grant.path, 'r').catch(() => null)
  if (!handle) return new Response('Not Found', { status: 404 })
  try {
    const { size } = await handle.stat()
    const range = parseRange(request.headers.get('range'), size)
    if (range === 'invalid') return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } })
    const start = range?.start ?? 0
    const end = range?.end ?? size - 1
    const headers = new Headers({
      'content-type': grant.mime,
      'accept-ranges': 'bytes',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-length': String(Math.max(0, end - start + 1)),
      // The window-bound token is the access check; anonymous CORS lets image tools read pixels back.
      'access-control-allow-origin': '*',
      ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {})
    })
    if (request.method === 'HEAD' || size === 0) return new Response(null, { status: range ? 206 : 200, headers })
    // FileHandle.createReadStream closes the handle itself when the stream ends.
    const body = Readable.toWeb(handle.createReadStream({ start, end })) as ReadableStream
    return new Response(body, { status: range ? 206 : 200, headers })
  } catch (error) {
    await handle.close().catch(() => {})
    if (request.signal.aborted) return new Response(null, { status: 204 })
    throw error
  }
}

async function serveEngine(grant: FileStreamGrant & { kind: 'engine' }, request: Request): Promise<Response> {
  const snapshot = engineHost.getSnapshot()
  if (snapshot.phase !== 'ready' || engineTargetError(snapshot, grant.expectedEngine)) {
    return new Response('Engine context changed', { status: 403 })
  }
  try {
    const headers = await engineHost.prepareRequestHeaders(snapshot.baseUrl, 'general')
    const after = engineHost.getSnapshot()
    if (after.phase !== 'ready' || engineTargetError(after, grant.expectedEngine)) {
      return new Response('Engine context changed', { status: 403 })
    }
    const range = request.headers.get('range')
    if (range) headers['Range'] = range
    const query = new URLSearchParams({ sessionId: grant.sessionId, path: grant.path, ...(grant.bindingEpoch ? { bindingEpoch: grant.bindingEpoch } : {}) })
    const signal = request.signal ? AbortSignal.any([engineHost.requestSignal, request.signal]) : engineHost.requestSignal
    const upstream = await fetch(`${after.baseUrl}/api/v1/workspace/file/stream?${query}`, { method: 'GET', headers, redirect: 'error', signal })
    const responseHeaders = new Headers({ 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'content-type': grant.mime, 'access-control-allow-origin': '*' })
    for (const name of ['content-length', 'content-range', 'accept-ranges']) {
      const value = upstream.headers.get(name)
      if (value) responseHeaders.set(name, value)
    }
    return new Response(request.method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers: responseHeaders })
  } catch (error) {
    if (request.signal.aborted || engineHost.requestSignal.aborted) return new Response(null, { status: 204 })
    console.error('[file-stream] upstream request failed ' + (error instanceof Error ? error.message : String(error)))
    return new Response('Media stream unavailable', { status: 502 })
  }
}

/** Register once after app.whenReady(). */
export function registerFileStreamProtocol(): void {
  if (protocolRegistered) return
  protocolRegistered = true
  protocol.handle(FILE_STREAM_SCHEME, async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method Not Allowed', { status: 405 })
    const grant = grants.get(new URL(request.url).hostname)
    if (!grant) return new Response('Not Found', { status: 404 })
    return grant.kind === 'local' ? serveLocal(grant, request) : serveEngine(grant, request)
  })
}
