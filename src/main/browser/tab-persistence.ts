import { app } from 'electron'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BrowserConnectInput } from '../../shared/browser-api'
import type { BrowserTabState, BrowserViewport } from '../../shared/browser'
import { validateViewport, validateZoom } from './validation'

export interface PersistedBrowserTab {
  tabId: string
  url: string
  title: string
  zoomFactor: number
  viewport: BrowserViewport | null
  presentation: {
    mode: 'code' | 'work'
    sessionId: string | null
  }
}

interface PersistedBrowserTabFile {
  version: 1
  tabs: PersistedBrowserTab[]
}

const MAX_PERSISTED_TABS = 16

export function isPersistableBrowserUrl(url: string): boolean {
  if (typeof url !== 'string' || !url.trim() || url.length > 8192) return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export function toPersistedBrowserTab(tab: BrowserTabState): PersistedBrowserTab | null {
  if (tab.localFile || tab.previewFile || tab.pluginPage) return null
  if (!tab.presentation) return null
  if (!isPersistableBrowserUrl(tab.url)) return null
  if (typeof tab.tabId !== 'string' || !tab.tabId.trim() || tab.tabId.length > 128) return null
  return {
    tabId: tab.tabId,
    url: tab.url,
    title: typeof tab.title === 'string' && tab.title.trim() ? tab.title.slice(0, 200) : tab.url,
    zoomFactor: Number.isFinite(tab.zoomFactor) ? Math.min(2, Math.max(0.5, tab.zoomFactor)) : 1,
    viewport: tab.viewport ? { ...tab.viewport } : null,
    presentation: {
      mode: tab.presentation.mode === 'code' ? 'code' : 'work',
      sessionId: typeof tab.presentation.sessionId === 'string' && tab.presentation.sessionId.trim()
        ? tab.presentation.sessionId
        : null
    }
  }
}

export function sanitizePersistedBrowserTabs(raw: unknown): PersistedBrowserTab[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { tabs?: unknown }).tabs)
      ? (raw as { tabs: unknown[] }).tabs
      : []
  const seen = new Set<string>()
  const result: PersistedBrowserTab[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const tabId = typeof rec.tabId === 'string' ? rec.tabId.trim() : ''
    const url = typeof rec.url === 'string' ? rec.url.trim() : ''
    if (!tabId || tabId.length > 128 || seen.has(tabId) || !isPersistableBrowserUrl(url)) continue
    const pres = rec.presentation as Record<string, unknown> | undefined
    const mode = pres?.mode === 'code' ? 'code' : pres?.mode === 'work' ? 'work' : null
    if (!mode) continue
    const sessionId = typeof pres?.sessionId === 'string' && pres.sessionId.trim() ? pres.sessionId.trim() : null
    let zoomFactor = 1
    try {
      zoomFactor = validateZoom(typeof rec.zoomFactor === 'number' ? rec.zoomFactor : 1)
    } catch {
      zoomFactor = 1
    }
    let viewport: BrowserViewport | null = null
    try {
      viewport = validateViewport((rec.viewport ?? null) as BrowserViewport | null)
    } catch {
      viewport = null
    }
    const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.slice(0, 200) : url
    seen.add(tabId)
    result.push({
      tabId,
      url,
      title,
      zoomFactor,
      viewport,
      presentation: { mode, sessionId }
    })
    if (result.length >= MAX_PERSISTED_TABS) break
  }
  return result
}

/**
 * Reconstructs a startup pending engine descriptor from `pendingSourceId`
 * (created by renderer `browserPendingSourceId(mode, baseUrl, accountId)`)
 * so restored tabs seamlessly upgrade when the engine finishes starting.
 */
export function parsePendingSourceEngine(
  pendingSourceId: string | undefined
): BrowserConnectInput['expectedEngine'] | undefined {
  if (!pendingSourceId) return undefined
  try {
    const parsed = JSON.parse(pendingSourceId) as unknown
    if (!Array.isArray(parsed) || parsed.length < 3) return undefined
    const [mode, baseUrl, accountId] = parsed
    if (mode !== 'embedded' && mode !== 'remote') return undefined
    if (typeof baseUrl !== 'string') return undefined
    return {
      mode,
      baseUrl,
      accountId: typeof accountId === 'string' ? accountId : null
    }
  } catch {
    return undefined
  }
}

export class BrowserTabStore {
  constructor(private readonly baseDir?: string) {}

  load(): PersistedBrowserTab[] {
    try {
      const parsed = JSON.parse(readFileSync(this.path(), 'utf8')) as unknown
      return sanitizePersistedBrowserTabs(parsed)
    } catch {
      return []
    }
  }

  save(tabs: PersistedBrowserTab[]): void {
    const clean = sanitizePersistedBrowserTabs(tabs)
    const payload: PersistedBrowserTabFile = { version: 1, tabs: clean }
    const file = this.path()
    const temporary = `${file}.${process.pid}.tmp`
    mkdirSync(this.dir(), { recursive: true })
    try {
      writeFileSync(temporary, JSON.stringify(payload, null, 2), 'utf8')
      renameSync(temporary, file)
    } catch {
      try { rmSync(temporary, { force: true }) } catch { /* ignore cleanup failure */ }
    }
  }

  clear(): void {
    this.save([])
  }

  private dir(): string {
    return this.baseDir ?? app.getPath('userData')
  }

  private path(): string {
    return join(this.dir(), 'browser-tabs.json')
  }
}
