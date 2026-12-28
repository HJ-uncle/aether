import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { BrowserWindow, Session, WebContents } from 'electron'
import { BrowserWebviewGate, WEBVIEW_BOOTSTRAP_URL_PREFIX, WEBVIEW_TOKEN_PARTITION_PREFIX } from '../webview-gate'

function createFakeHostWindow() {
  const hostWebContents = new EventEmitter()
  const window = {
    isDestroyed: () => false,
    webContents: hostWebContents
  } as unknown as BrowserWindow
  return { window, hostWebContents }
}

function createFakeGuestWebContents(url: string) {
  let destroyed = false
  const guest = Object.assign(new EventEmitter(), {
    getURL: () => url,
    isDestroyed: () => destroyed,
    setWindowOpenHandler: vi.fn(),
    close: vi.fn(() => {
      destroyed = true
    })
  })
  return guest as unknown as WebContents & EventEmitter & { close: ReturnType<typeof vi.fn>; setWindowOpenHandler: ReturnType<typeof vi.fn> }
}

describe('BrowserWebviewGate', () => {
  it('blocks unauthorized, forged, and replayed <webview> attachments', () => {
    const gate = new BrowserWebviewGate()
    const { window, hostWebContents } = createFakeHostWindow()
    gate.attachWindow(window, () => {})

    // 1. Missing token
    const missingEvent = { preventDefault: vi.fn() }
    hostWebContents.emit('will-attach-webview', missingEvent, {}, { src: 'https://example.com' })
    expect(missingEvent.preventDefault).toHaveBeenCalledTimes(1)

    // 2. Forged token
    const forgedEvent = { preventDefault: vi.fn() }
    hostWebContents.emit('will-attach-webview', forgedEvent, {}, { partition: `${WEBVIEW_TOKEN_PARTITION_PREFIX}forged-id` })
    expect(forgedEvent.preventDefault).toHaveBeenCalledTimes(1)

    // 3. Valid token succeeds once, replay is blocked
    const fakeSession = { tag: 'browser-session' } as unknown as Session
    const issued = gate.issueToken('tab-1', fakeSession, 'persist:aether-browser')
    const validEvent = { preventDefault: vi.fn() }
    const webPrefs: Record<string, unknown> = { preload: '/evil.js', nodeIntegration: true, webviewTag: true }
    const params: Record<string, unknown> = {
      partition: `${WEBVIEW_TOKEN_PARTITION_PREFIX}${issued.token}`,
      allowpopups: 'true',
      disablewebsecurity: 'true',
      webpreferences: 'nodeIntegration=yes,sandbox=no',
      preload: '/evil-param.js'
    }
    hostWebContents.emit('will-attach-webview', validEvent, webPrefs, params)
    expect(validEvent.preventDefault).not.toHaveBeenCalled()
    expect(webPrefs.preload).toBeUndefined()
    expect(webPrefs.session).toBe(fakeSession)
    expect(webPrefs.sandbox).toBe(true)
    expect(webPrefs.contextIsolation).toBe(true)
    expect(webPrefs.nodeIntegration).toBe(false)
    expect(webPrefs.nodeIntegrationInSubFrames).toBe(false)
    expect(webPrefs.webSecurity).toBe(true)
    expect(webPrefs.webviewTag).toBe(false)
    expect(params.partition).toBe('persist:aether-browser')
    expect(params.allowpopups).toBe('true')
    expect(params.disablewebsecurity).toBeUndefined()
    expect(params.webpreferences).toBeUndefined()
    expect(params.preload).toBeUndefined()
    expect(params.src).toBe(`${WEBVIEW_BOOTSTRAP_URL_PREFIX}${issued.token}`)

    const replayEvent = { preventDefault: vi.fn() }
    hostWebContents.emit('will-attach-webview', replayEvent, {}, { partition: `${WEBVIEW_TOKEN_PARTITION_PREFIX}${issued.token}` })
    expect(replayEvent.preventDefault).toHaveBeenCalledTimes(1)

    issued.cancel()
  })

  it('correlates did-attach-webview by bootstrap URL token without FIFO drift and forwards mouseDown', async () => {
    const gate = new BrowserWebviewGate()
    const { window, hostWebContents } = createFakeHostWindow()
    const pointerDownTabs: string[] = []
    gate.attachWindow(window, (tabId) => pointerDownTabs.push(tabId))

    const fakeSession = {} as Session
    const tabA = gate.issueToken('tab-a', fakeSession, 'persist:aether-browser')
    const tabB = gate.issueToken('tab-b', fakeSession, 'persist:aether-browser')

    // Both trigger will-attach-webview, then tab-a never reaches did-attach-webview (race teardown).
    const paramsA: Record<string, unknown> = { partition: `${WEBVIEW_TOKEN_PARTITION_PREFIX}${tabA.token}` }
    const paramsB: Record<string, unknown> = { partition: `${WEBVIEW_TOKEN_PARTITION_PREFIX}${tabB.token}` }
    hostWebContents.emit('will-attach-webview', { preventDefault: vi.fn() }, {}, paramsA)
    hostWebContents.emit('will-attach-webview', { preventDefault: vi.fn() }, {}, paramsB)

    const guestB = createFakeGuestWebContents(String(paramsB.src))
    hostWebContents.emit('did-attach-webview', {}, guestB)

    const attachedB = await tabB.promise
    expect(attachedB).toBe(guestB)
    expect(guestB.setWindowOpenHandler).toHaveBeenCalledTimes(1)
    const defaultHandler = guestB.setWindowOpenHandler.mock.calls[0][0] as () => { action: string }
    expect(defaultHandler()).toEqual({ action: 'deny' })

    // Verify mouseDown forwards tab-b while mouseMove does not
    guestB.emit('before-mouse-event', {}, { type: 'mouseMove' })
    guestB.emit('before-mouse-event', {}, { type: 'mouseDown' })
    expect(pointerDownTabs).toEqual(['tab-b'])

    tabA.cancel()
    gate.disposeAll()
  })
})
