import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => tmpdir()) }
}))

import {
  BrowserTabStore,
  isPersistableBrowserUrl,
  parsePendingSourceEngine,
  sanitizePersistedBrowserTabs,
  toPersistedBrowserTab
} from '../tab-persistence'

const dirs: string[] = []
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aether-tab-store-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('BrowserTabStore & tab-persistence', () => {
  it('persists only http(s) web tabs and filters local, preview, plugin, and non-http URLs', () => {
    expect(isPersistableBrowserUrl('https://github.com/cursor/plugins')).toBe(true)
    expect(isPersistableBrowserUrl('http://127.0.0.1:5173/')).toBe(true)
    expect(isPersistableBrowserUrl('about:blank')).toBe(false)
    expect(isPersistableBrowserUrl('file:///C:/test.html')).toBe(false)
    expect(isPersistableBrowserUrl('aether-preview://local/index.html')).toBe(false)

    const valid = toPersistedBrowserTab({
      tabId: 'tab-1',
      url: 'https://github.com/cursor/plugins',
      title: 'Plugins',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      zoomFactor: 1.25,
      viewport: { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 },
      navigationId: 2,
      presentation: { mode: 'work', sessionId: 'sess-1', engineId: 'embedded:1' }
    })
    expect(valid).toEqual({
      tabId: 'tab-1',
      url: 'https://github.com/cursor/plugins',
      title: 'Plugins',
      zoomFactor: 1.25,
      viewport: { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 },
      presentation: { mode: 'work', sessionId: 'sess-1' }
    })

    // Local file / preview / plugin tabs are never persisted
    expect(toPersistedBrowserTab({
      tabId: 'tab-local',
      url: 'https://example.com',
      title: 'Local',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      zoomFactor: 1,
      viewport: null,
      navigationId: 1,
      presentation: { mode: 'work', sessionId: 'sess-1' },
      localFile: { path: 'C:/a.html', name: 'a.html', kind: 'html', size: 10 }
    })).toBeNull()
  })

  it('round-trips atomically through disk and safely falls back on corrupted files', () => {
    const dir = makeDir()
    const store = new BrowserTabStore(dir)
    expect(store.load()).toEqual([])

    store.save([
      {
        tabId: 't1',
        url: 'https://example.com/a',
        title: 'A',
        zoomFactor: 1,
        viewport: null,
        presentation: { mode: 'work', sessionId: 's1' }
      },
      {
        tabId: 't1', // duplicate tabId filtered
        url: 'https://example.com/dup',
        title: 'Dup',
        zoomFactor: 1,
        viewport: null,
        presentation: { mode: 'work', sessionId: 's1' }
      }
    ])
    expect(store.load()).toHaveLength(1)
    expect(store.load()[0].url).toBe('https://example.com/a')

    writeFileSync(join(dir, 'browser-tabs.json'), '{corrupted json', 'utf8')
    expect(store.load()).toEqual([])
    expect(sanitizePersistedBrowserTabs(null)).toEqual([])
  })

  it('reconstructs pending startup engine descriptor from pendingSourceId', () => {
    expect(parsePendingSourceEngine(JSON.stringify(['embedded', '', null]))).toEqual({
      mode: 'embedded',
      baseUrl: '',
      accountId: null
    })
    expect(parsePendingSourceEngine(JSON.stringify(['remote', 'https://api.example.com', 'acc-1']))).toEqual({
      mode: 'remote',
      baseUrl: 'https://api.example.com',
      accountId: 'acc-1'
    })
    expect(parsePendingSourceEngine('invalid')).toBeUndefined()
  })
})
