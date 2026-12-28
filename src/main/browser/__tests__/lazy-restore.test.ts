import { EventEmitter } from 'node:events'
import { rmSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserEvent, BrowserSurfaceOwner, BrowserTabState } from '../../../shared/browser'

const { stateDir } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync: mk } = require('node:fs') as typeof import('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir: td } = require('node:os') as typeof import('node:os')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join: j } = require('node:path') as typeof import('node:path')
  return { stateDir: mk(j(td(), 'aether-lazy-restore-')) }
})
vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => stateDir),
    isReady: vi.fn(() => true)
  },
  protocol: {
    registerSchemesAsPrivileged: vi.fn()
  },
  BrowserWindow: class {},
  nativeImage: { createFromBuffer: vi.fn() },
  session: {
    fromPartition: vi.fn(() => ({
      setPermissionCheckHandler: vi.fn(),
      setPermissionRequestHandler: vi.fn(),
      on: vi.fn(),
      clearStorageData: vi.fn(async () => undefined),
      clearCache: vi.fn(async () => undefined),
      clearAuthCache: vi.fn(async () => undefined)
    }))
  }
}))

import { BrowserService } from '../service'
import { BrowserTabStore, type PersistedBrowserTab } from '../tab-persistence'

function fakeWebContents() {
  const emitter = new EventEmitter()
  let destroyed = false
  let currentUrl = 'about:blank'
  const wc = Object.assign(emitter, {
    id: Math.floor(Math.random() * 100000),
    isDestroyed: () => destroyed,
    isLoading: () => false,
    getURL: () => currentUrl,
    getTitle: () => 'Loaded Title',
    setZoomFactor: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    setUserAgent: vi.fn(),
    disableDeviceEmulation: vi.fn(),
    enableDeviceEmulation: vi.fn(),
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
    stop: vi.fn(),
    isDevToolsOpened: () => false,
    openDevTools: vi.fn(),
    closeDevTools: vi.fn(),
    navigationHistory: {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: vi.fn(),
      goForward: vi.fn()
    },
    debugger: Object.assign(new EventEmitter(), {
      isAttached: () => false,
      attach: vi.fn(),
      detach: vi.fn(),
      sendCommand: vi.fn(async () => ({}))
    }),
    loadURL: vi.fn(async (url: string) => {
      currentUrl = url
      emitter.emit('did-start-navigation', {}, url, false, true)
      emitter.emit('did-navigate', {}, url)
      emitter.emit('did-stop-loading')
    }),
    close: vi.fn(() => {
      destroyed = true
      emitter.emit('destroyed')
    })
  })
  return wc
}

function fakeWindow() {
  const emitter = new EventEmitter()
  return Object.assign(emitter, {
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    getContentSize: () => [1200, 800] as [number, number],
    webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      sendInputEvent: vi.fn(),
      focus: vi.fn()
    })
  })
}

const seedTabs: PersistedBrowserTab[] = [
  {
    tabId: 'tab-1',
    url: 'https://www.baidu.com/',
    title: '百度一下，你就知道',
    zoomFactor: 1,
    viewport: null,
    presentation: { mode: 'work', sessionId: 'sess-1' }
  },
  {
    tabId: 'tab-2',
    url: 'https://github.com/cursor/plugins',
    title: 'cursor/plugins',
    zoomFactor: 1.25,
    viewport: { width: 1280, height: 800, mobile: false, deviceScaleFactor: 1 },
    presentation: { mode: 'work', sessionId: 'sess-1' }
  },
  {
    tabId: 'tab-3',
    url: 'https://example.com/',
    title: 'Example',
    zoomFactor: 1,
    viewport: null,
    presentation: { mode: 'work', sessionId: 'sess-1' }
  }
]

const owner: BrowserSurfaceOwner = {
  mode: 'work',
  sessionId: 'sess-1',
  engineId: 'engine-1',
  generation: 1
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('BrowserService lazy tab restoration', () => {
  it('exposes deferred tabs immediately in order, mounts only visible tab on demand, and preserves order', async () => {
    const store = new BrowserTabStore(stateDir)
    store.save(seedTabs)

    const events: BrowserEvent[] = []
    const window = fakeWindow()
    const webviewFactory = vi.fn(async () => fakeWebContents() as unknown as Electron.WebContents)
    const service = new BrowserService(
      () => window as unknown as Electron.BrowserWindow,
      (event) => events.push(event),
      undefined,
      undefined,
      webviewFactory
    )
    // Exercise the exact persisted-restore path by loading the seeded tabs into the service.
    const internal = service as unknown as {
      pendingRestore: Map<string, PersistedBrowserTab>
      tabOrder: string[]
      collectPersistedTabs: () => PersistedBrowserTab[]
    }
    for (const tab of store.load()) {
      internal.pendingRestore.set(tab.tabId, tab)
      internal.tabOrder.push(tab.tabId)
    }

    try {
      // 1. First-frame list returns all 3 tabs in exact original order as deferred placeholders.
      const initial = service.list()
      expect(initial.map((t: BrowserTabState) => [t.tabId, t.title, Boolean(t.pendingRestore), t.loading])).toEqual([
        ['tab-1', '百度一下，你就知道', true, false],
        ['tab-2', 'cursor/plugins', true, false],
        ['tab-3', 'Example', true, false]
      ])

      // 2. Activating the surface binds presentation and emits `changed` without spawning any webviews.
      service.activateSurface(owner)
      expect(webviewFactory).toHaveBeenCalledTimes(0)
      expect(events.filter((e) => e.type === 'changed').map((e) => e.tabId)).toEqual(['tab-1', 'tab-2', 'tab-3'])
      expect(events.some((e) => e.type === 'created')).toBe(false)

      // 3. Hidden or zero-sized bounds do NOT trigger hydration.
      service.setBounds({ tabId: 'tab-2', surface: owner, bounds: { x: 0, y: 0, width: 800, height: 600 }, visible: false })
      service.setBounds({ tabId: 'tab-2', surface: owner, bounds: { x: 0, y: 0, width: 0, height: 600 }, visible: true })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(webviewFactory).toHaveBeenCalledTimes(0)

      // 4. Showing tab-2 hydrates ONLY tab-2 and never steals selection via `created`.
      service.setBounds({ tabId: 'tab-2', surface: owner, bounds: { x: 0, y: 0, width: 800, height: 600 }, visible: true })
      service.setBounds({ tabId: 'tab-2', surface: owner, bounds: { x: 0, y: 0, width: 800, height: 600 }, visible: true })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(webviewFactory).toHaveBeenCalledTimes(1)
      expect(events.some((e) => e.type === 'created')).toBe(false)

      // 5. Order remains [tab-1, tab-2, tab-3] even though tab-2 hydrated before tab-1.
      expect(service.list().map((t) => [t.tabId, Boolean(t.pendingRestore)])).toEqual([
        ['tab-1', true],
        ['tab-2', false],
        ['tab-3', true]
      ])
      expect(internal.collectPersistedTabs().map((t) => t.tabId)).toEqual(['tab-1', 'tab-2', 'tab-3'])

      // 6. Updating zoom on deferred tab-1 persists without mounting its webview.
      const zoomed = await service.action({ tabId: 'tab-1', action: 'zoom', zoomFactor: 1.5 })
      expect(zoomed.zoomFactor).toBe(1.5)
      expect(zoomed.pendingRestore).toBe(true)
      expect(webviewFactory).toHaveBeenCalledTimes(1)

      // 7. Closing deferred tab-3 removes it cleanly and emits `closed` without mounting a webview.
      service.close('tab-3')
      expect(webviewFactory).toHaveBeenCalledTimes(1)
      expect(events.some((e) => e.type === 'closed' && e.tabId === 'tab-3')).toBe(true)
      expect(service.list().map((t) => t.tabId)).toEqual(['tab-1', 'tab-2'])

      // 8. Hydrating tab-1 via navigate mounts it without reordering [tab-1, tab-2].
      await service.action({ tabId: 'tab-1', action: 'navigate', url: 'https://www.baidu.com/s?wd=aether' })
      expect(webviewFactory).toHaveBeenCalledTimes(2)
      expect(service.list().map((t) => [t.tabId, Boolean(t.pendingRestore)])).toEqual([
        ['tab-1', false],
        ['tab-2', false]
      ])
    } finally {
      service.dispose()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
