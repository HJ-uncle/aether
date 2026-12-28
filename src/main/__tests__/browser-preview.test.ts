import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Session } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isReady: () => true },
  protocol: { registerSchemesAsPrivileged: vi.fn() }
}))

import { BrowserPreviewServer, type BrowserPreviewAccess } from '../browser-preview'
import { WORKSPACE_PREVIEW_SCHEME } from '../../shared/browser'

function createMockSession(): {
  session: Session
  handlers: Map<string, (request: Request) => Promise<Response> | Response>
  handleSpy: ReturnType<typeof vi.fn>
  unhandleSpy: ReturnType<typeof vi.fn>
} {
  const handlers = new Map<string, (request: Request) => Promise<Response> | Response>()
  const handleSpy = vi.fn((scheme: string, handler: (request: Request) => Promise<Response> | Response) => {
    if (handlers.has(scheme)) throw new Error(`Attempted to register a second handler for '${scheme}'`)
    handlers.set(scheme, handler)
  })
  const unhandleSpy = vi.fn((scheme: string) => {
    handlers.delete(scheme)
  })
  const session = {
    protocol: {
      handle: handleSpy,
      unhandle: unhandleSpy
    }
  } as unknown as Session
  return { session, handlers, handleSpy, unhandleSpy }
}

describe('BrowserPreviewServer custom protocol', () => {
  let root: string

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'aether-browser-preview-')))
    mkdirSync(join(root, 'assets'), { recursive: true })
    writeFileSync(join(root, 'plugin-ai-create.html'), '<!doctype html><h1>Preview</h1><script src="./assets/app.js"></script>')
    writeFileSync(join(root, 'assets', 'app.js'), 'window.ok = true;')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const makeAccess = (targetRoot: string, validRef = { valid: true }): BrowserPreviewAccess => ({
    key: `test:${targetRoot}`,
    root: targetRoot,
    async validate() {
      if (!validRef.valid) throw new Error('revoked')
    }
  })

  it('serves workspace HTML and relative/root assets over aether-preview:// without HTTP ports', async () => {
    const preview = new BrowserPreviewServer()
    const access = makeAccess(root)
    const url = await preview.open(join(root, 'plugin-ai-create.html'), root, access)

    expect(url).toMatch(new RegExp(`^${WORKSPACE_PREVIEW_SCHEME}://[a-f0-9]{48}/plugin-ai-create\\.html$`))
    expect(url).not.toContain('127.0.0.1')

    // Reopening the same file under the same access key reuses the same origin/URL.
    const reopened = await preview.open(join(root, 'plugin-ai-create.html'), root, access)
    expect(reopened).toBe(url)

    const display = preview.resolveDisplayInfo(url)
    expect(display?.name).toBe('plugin-ai-create.html')
    expect(display?.path).toBe(join(root, 'plugin-ai-create.html'))

    const htmlRes = await preview.respond(new Request(url))
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get('content-type')).toContain('text/html')
    expect(await htmlRes.text()).toContain('<h1>Preview</h1>')

    const parsed = new URL(url)
    const origin = `${parsed.protocol}//${parsed.host}`
    const jsRes = await preview.respond(new Request(`${origin}/assets/app.js`))
    expect(jsRes.status).toBe(200)
    expect(jsRes.headers.get('content-type')).toContain('text/javascript')
    expect(await jsRes.text()).toBe('window.ok = true;')

    const headRes = await preview.respond(new Request(url, { method: 'HEAD' }))
    expect(headRes.status).toBe(200)
    expect(await headRes.text()).toBe('')

    const postRes = await preview.respond(new Request(url, { method: 'POST' }))
    expect(postRes.status).toBe(405)

    preview.dispose()
  })

  it('rejects traversal, unknown origins, and revoked workspace bindings', async () => {
    const preview = new BrowserPreviewServer()
    const state = { valid: true }
    const url = await preview.open(join(root, 'plugin-ai-create.html'), root, makeAccess(root, state))
    const parsed = new URL(url)
    const origin = `${parsed.protocol}//${parsed.host}`

    expect((await preview.respond(new Request(`${WORKSPACE_PREVIEW_SCHEME}://${'f'.repeat(48)}/plugin-ai-create.html`))).status).toBe(404)
    expect((await preview.respond(new Request(`${origin}/..%2F..%2Fsecret.txt`))).status).toBe(403)
    expect(() => preview.normalize(`${WORKSPACE_PREVIEW_SCHEME}://${'f'.repeat(48)}/index.html`, origin)).toThrow()

    state.valid = false
    expect((await preview.respond(new Request(url))).status).toBe(404)

    preview.dispose()
    expect((await preview.respond(new Request(url))).status).toBe(503)
  })

  it('multiplexes multiple preview instances on one shared Electron session without double registration', async () => {
    const { session, handlers, handleSpy, unhandleSpy } = createMockSession()
    const first = new BrowserPreviewServer()
    const second = new BrowserPreviewServer()

    first.attach(session)
    second.attach(session)
    expect(handleSpy).toHaveBeenCalledTimes(1)

    const url1 = await first.open(join(root, 'plugin-ai-create.html'), root, makeAccess(root))
    const url2 = await second.open(join(root, 'plugin-ai-create.html'), root, makeAccess(root))
    const handler = handlers.get(WORKSPACE_PREVIEW_SCHEME)!

    expect((await handler(new Request(url1))).status).toBe(200)
    expect((await handler(new Request(url2))).status).toBe(200)

    first.dispose()
    expect(unhandleSpy).not.toHaveBeenCalled()
    expect((await handler(new Request(url1))).status).toBe(404)
    expect((await handler(new Request(url2))).status).toBe(200)

    second.dispose()
    expect(unhandleSpy).toHaveBeenCalledTimes(1)
  })
})
