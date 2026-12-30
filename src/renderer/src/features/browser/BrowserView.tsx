import { ErrorText } from '@renderer/ui/ErrorText'
import { useT } from '@renderer/core/i18n'
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent
} from 'react'
import type { BrowserBoundsInput, BrowserTabState, BrowserViewport } from '@shared/browser'
import type { BrowserConnectionState } from '@shared/browser-api'
import { localBrowserInput } from '@shared/browser-local-file'
import { Icon, type IconName } from '@renderer/ui/icons'
import { DismissButton, useDismissedValue } from '@renderer/ui/InlineNotice'
import { FileGlyph } from '@renderer/features/explorer/FileGlyph'
import { Spinner } from '@renderer/ui/ui-primitives'
import { ActionMenu } from '@renderer/ui/ActionMenu'
import { toast } from '@renderer/core/toast'
import { NetworkInspector } from './NetworkInspector'
import { setWebviewSlotLayout } from './webview-host-store'
import type { ClientSurfaceScope } from '@renderer/core/platform/surface-scope'
import { getBrowserSurfaceOwner, onBrowserPresentationChanged } from '@renderer/core/browser/presentation'
import { isMacPlatform } from '@renderer/core/platform/platform'
import { openAppSettings } from '../settings/app-settings-navigation'
import {
  browserAction,
  createBrowserTab,
  getBrowserState,
  initializeBrowser,
  openBrowser,
  openLocalBrowserFile,
  openLocalBrowserDirectory,
  refreshBrowserSettings,
  selectBrowserTab,
  useBrowserState
} from './browser-store'
import { closeBrowserTab, getPluginBrowserDocument, openPluginBrowserPage, reloadBrowserTab } from './browser-store'
import { PluginBrowserSurface } from './PluginBrowserSurface'
import { addBrowserTabToChat } from './browser-chat'
import { buildBrowserElementMention } from './browser-annotation'
import { parseConsoleMessage } from './browser-console-format'
import { pushPendingMention } from '../conversation/shared/pending-mentions'
import { getEngineSource, getEngineStorageKey } from '@renderer/core/engine/source'
import { getSessionState } from '../sessions/state'
import { BrowserTabContextMenu, openBrowserTabContextMenu } from './BrowserTabContextMenu'
import { BrowserLocalPreview } from './BrowserLocalPreview'
import { BrowserDisplayMenu } from './BrowserDisplayMenu'
import { ChromeImportBanner, extractSyncHost } from './ChromeImportBanner'
import { setBrowserMenuTarget } from './browser-menu'
import './browser.css'
type Inspector = 'console' | 'network' | null

function ToolButton({
  label,
  icon,
  disabled,
  onClick,
  className = ''
}: {
  label: string
  icon: IconName
  disabled?: boolean
  onClick: () => void
  className?: string
}): JSX.Element {
  return (
    <button
      type="button"
      className={`browser-tool ${className}`}
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name={icon} size={16} />
    </button>
  )
}

export function BrowserSurface({
  tab,
  revealRequestId,
  surfaceMode = 'work'
}: {
  tab: BrowserTabState
  revealRequestId?: string
  /** The app mode that owns embedded `<webview>` surface presentation. */
  surfaceMode?: ClientSurfaceScope
}): JSX.Element {
  const t = useT()
  const host = useRef<HTMLDivElement>(null)
  const revealRequestIdRef = useRef(revealRequestId)
  revealRequestIdRef.current = revealRequestId
  const sendBoundsRef = useRef<(() => void) | null>(null)
  const viewportWidth = tab.viewport?.width ?? 0
  const viewportHeight = tab.viewport?.height ?? 0
  const viewportMobile = tab.viewport?.mobile ?? false
  const viewportScale = tab.viewport?.deviceScaleFactor ?? 1
  useLayoutEffect(() => {
    const element = host.current
    if (!element) return
    let frame = 0
    let last = ''
    let disposed = false
    const send = (): void => {
      frame = 0
      if (disposed) return
      // Hidden mode surfaces stay mounted for instant switching. They must not
      // submit a stale `visible: false` after another mode has taken ownership.
      if (getBrowserSurfaceOwner().mode !== surfaceMode) return
      const rect = element.getBoundingClientRect()
      const clip = element.closest('.browser-view')?.getBoundingClientRect() ?? rect
      const x = Math.max(0, rect.x, clip.x)
      const y = Math.max(0, rect.y, clip.y)
      const width = Math.max(0, Math.min(window.innerWidth, rect.right, clip.right) - x)
      const height = Math.max(0, Math.min(window.innerHeight, rect.bottom, clip.bottom) - y)
      const hostZoom = window.aether.browser.getHostZoomFactor()
      const viewport =
        viewportWidth && viewportHeight
          ? {
              width: viewportWidth,
              height: viewportHeight,
              mobile: viewportMobile,
              deviceScaleFactor: viewportScale
            }
          : null
      const surfaceBounds = { x, y, width, height }
      const nextVisible =
        getBrowserSurfaceOwner().mode === surfaceMode &&
        !document.hidden &&
        width > 0 &&
        height > 0
      const borderRadius = getComputedStyle(element).borderRadius || '0px'
      setWebviewSlotLayout(tab.tabId, {
        bounds: surfaceBounds,
        viewport,
        hostZoom,
        visible: nextVisible,
        borderRadius
      })

      const input: BrowserBoundsInput = {
        tabId: tab.tabId,
        surface: getBrowserSurfaceOwner(),
        revealRequestId: revealRequestIdRef.current,
        bounds: surfaceBounds,
        visible: nextVisible
      }
      const key = JSON.stringify({ ...input, hostZoom })
      if (key === last) return
      last = key
      // Main IPC converts these CSS pixels with sender.getZoomFactor() so
      // device emulation and CDP hit coordinates match the host DIP viewport.
      void window.aether.browser.setBounds(input).catch(() => undefined)
    }
    const schedule = (): void => {
      if (!frame && !disposed) frame = requestAnimationFrame(send)
    }
    const resize = new ResizeObserver(schedule)
    const disposePresentation = onBrowserPresentationChanged(schedule)
    resize.observe(element)
    window.addEventListener('resize', schedule)
    document.addEventListener('scroll', schedule, true)
    document.addEventListener('visibilitychange', schedule)
    sendBoundsRef.current = send
    send()
    return () => {
      disposed = true
      sendBoundsRef.current = null
      setWebviewSlotLayout(tab.tabId, null)
      disposePresentation()
      cancelAnimationFrame(frame)
      resize.disconnect()
      window.removeEventListener('resize', schedule)
      document.removeEventListener('scroll', schedule, true)
      document.removeEventListener('visibilitychange', schedule)
      // Do not let an unmounted hidden mode hide the view currently owned by
      // the other mode. Its layout effect will submit fresh bounds.
      if (getBrowserSurfaceOwner().mode === surfaceMode)
        void window.aether.browser
          .setBounds({
            tabId: tab.tabId,
            surface: getBrowserSurfaceOwner(),
            bounds: { x: 0, y: 0, width: 0, height: 0 },
            visible: false
          })
          .catch(() => undefined)
    }
  }, [
    tab.tabId,
    viewportWidth,
    viewportHeight,
    viewportMobile,
    viewportScale,
    surfaceMode
  ])
  // Resubmit bounds for a new reveal request without tearing down an active tab.
  useLayoutEffect(() => {
    if (revealRequestId) sendBoundsRef.current?.()
  }, [revealRequestId])
  return (
    <div ref={host} className="browser-surface" aria-label={t('browser.view.surfaceAria')}>
      <div className="browser-surface__placeholder">
        <Icon name="globe" size={28} />
        <span>
          {tab.loading
            ? t('browser.view.surfaceLoading')
            : tab.url === 'about:blank'
              ? t('browser.view.surfaceBlankHint')
              : t('browser.view.surfacePlaceholder')}
        </span>
      </div>
    </div>
  )
}

function InspectorDrawer({
  tab,
  kind,
  onClose
}: {
  tab: BrowserTabState
  kind: Exclude<Inspector, null>
  onClose: () => void
}): JSX.Element {
  const t = useT()
  const [output, setOutput] = useState<unknown>(null)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    // A document navigation starts a new console stream. Clear the previous
    // snapshot immediately so the drawer never presents old-page messages while
    // the first log from the new document is still arriving.
    setOutput(null)
    setError('')
  }, [tab.tabId, tab.navigationId, kind])
  useEffect(() => {
    let alive = true
    const read = (): void => {
      void window.aether.browser
        .read(tab.tabId, kind)
        .then((result) => {
          if (!alive) return
          if (!result.success) {
            setError(result.error ?? t('browser.view.inspectorReadError'))
            return
          }
          setOutput(result.output)
          setError('')
        })
        .catch((reason: unknown) => {
          if (alive) setError(String(reason))
        })
    }
    read()
    const timer = window.setInterval(read, 1500)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [tab.tabId, tab.navigationId, kind, revision])
  const rows = Array.isArray(output)
    ? output
    : output && typeof output === 'object' && 'entries' in output && Array.isArray(output.entries)
      ? output.entries
      : null
  return (
    <section
      className="browser-inspector"
      aria-label={kind === 'console' ? t('browser.view.consoleAria') : t('browser.common.networkPanelAria')}
    >
      <header>
        <strong>{kind === 'console' ? t('browser.common.consoleTitle') : t('browser.common.networkTitle')}</strong>
        <span>{rows ? t('browser.view.recordCount', { count: rows.length }) : t('browser.annotation.currentPage')}</span>
        <div className="browser-spacer" />
        <ToolButton
          label={t('browser.view.refreshRecords')}
          icon="refresh"
          onClick={() => setRevision((value) => value + 1)}
        />
        <ToolButton label={t('browser.common.closeInspector')} icon="close" onClick={onClose} />
      </header>
      <div className="browser-inspector__body">
        {error ? (
          <p role="alert"><ErrorText message={error} /></p>
        ) : rows?.length === 0 ? (
          <div className="browser-empty-copy">
            <p>{kind === 'console' ? t('browser.view.emptyConsole') : t('browser.view.emptyNetwork')}</p>
            {kind === 'console' ? (
              <p className="browser-empty-hint">{t('browser.view.emptyConsoleHint')}</p>
            ) : null}
          </div>
        ) : rows ? (
          rows.map((entry, index) => <LogRow key={index} entry={entry} kind={kind} />)
        ) : (
          <pre>{output === null ? t('browser.common.loadingEllipsis') : JSON.stringify(output, null, 2)}</pre>
        )}
      </div>
    </section>
  )
}

function LogRow({ entry, kind }: { entry: unknown; kind: Exclude<Inspector, null> }): JSX.Element {
  const t = useT()
  const record = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {}
  const failure =
    Boolean(record.error) ||
    record.level === 'error' ||
    (typeof record.status === 'number' && record.status >= 400)
  const rawMessage = String(
    kind === 'console'
      ? (record.message ?? JSON.stringify(entry))
      : (record.url ?? JSON.stringify(entry))
  )
  const parsed = kind === 'console' ? parseConsoleMessage(rawMessage) : null
  const displayTitle = kind === 'console' ? (parsed?.plainText ?? rawMessage) : String(record.url ?? record.message ?? '')
  return (
    <div className={`browser-log${failure ? ' is-error' : ''}`}>
      <span className="browser-log__kind">
        {String(
          kind === 'console' ? (record.level ?? t('browser.view.logFallback')) : (record.status ?? record.method ?? t('browser.view.requestFallback'))
        )}
      </span>
      <span className="browser-log__message" title={displayTitle}>
        {parsed
          ? parsed.segments.map((segment, index) =>
              segment.style ? (
                <span key={index} style={segment.style}>{segment.text}</span>
              ) : (
                segment.text
              )
            )
          : rawMessage}
      </span>
      {record.error ? <span><ErrorText message={String(record.error)} /></span> : null}
      {typeof record.durationMs === 'number' ? (
        <small>{Math.round(record.durationMs)} ms</small>
      ) : null}
    </div>
  )
}

export function BrowserView({ surfaceMode = 'work', hideTabStrip = false, tabId }: { surfaceMode?: ClientSurfaceScope; hideTabStrip?: boolean; tabId?: string } = {}): JSX.Element {
  const t = useT()
  const state = useBrowserState(surfaceMode)
  const tab = tabId !== undefined ? state.tabs.find(item => item.tabId === tabId) : state.tabs.find((item) => item.tabId === state.activeTabId) ?? state.tabs[0]
  const localPreview = !!tab?.localFile && tab.localFile.kind !== 'html'
  const pluginPreview = Boolean(tab?.pluginPage)
  const bannerError = useDismissedValue(tab?.error || state.error, tab?.tabId ?? null)
  const [address, setAddress] = useState('')
  const addressRef = useRef<HTMLInputElement>(null)
  const [inspector, setInspector] = useState<Inspector>(null)
  const [connection, setConnection] = useState<BrowserConnectionState>({ status: 'disconnected' })
  const [menu, setMenu] = useState<{
    invocation: number
    tabId: string
    x: number
    y: number
    anchor: HTMLElement
  } | null>(null)
  const menuInvocation = useRef(0)
  const [addingToChat, setAddingToChat] = useState(false)
  const addingToChatRef = useRef(false)
  const [chromeImportOpen, setChromeImportOpen] = useState(false)
  const currentSyncHost = extractSyncHost(tab?.url)
  const quickSyncCurrentSite = async (): Promise<void> => {
    try {
      const status = await window.aether.browser.chromeSyncStatus()
      if (!status.extensionConnected) {
        setChromeImportOpen(true)
        return
      }
      const res = await window.aether.browser.chromeSyncCookies(
        currentSyncHost ? { domains: [currentSyncHost] } : undefined
      )
      if (res.status === 'success' || res.status === 'partial-success') {
        toast.success(
          currentSyncHost
            ? t('browser.view.syncedHost', { host: currentSyncHost, count: res.imported })
            : t('browser.view.syncedDomains', { count: res.domainsImported })
        )
        run('reload')
      } else {
        setChromeImportOpen(true)
      }
    } catch {
      setChromeImportOpen(true)
    }
  }
  const menuTab = state.tabs.find((item) => item.tabId === menu?.tabId)
  useEffect(() => {
    void initializeBrowser().then(refreshBrowserSettings)
  }, [])
  const locationKey = `${tab?.tabId ?? ''}:${tab?.localFile?.path ?? ''}:${tab?.previewFile?.path ?? ''}:${tab?.url ?? ''}`
  const [visible, setVisible] = useState(false)
  const observed = visible
  useEffect(() => {
    const sync = (): void => setVisible(getBrowserSurfaceOwner().mode === surfaceMode)
    sync()
    return onBrowserPresentationChanged(sync)
  }, [surfaceMode])
  const [observedLocation, setObservedLocation] = useState('')
  if (observedLocation !== locationKey) {
    setObservedLocation(locationKey)
    setAddress(tab?.localFile?.path ?? tab?.previewFile?.path ?? (tab?.url === 'about:blank' ? '' : (tab?.url ?? '')))
  }
  useEffect(() => {
    if (localPreview || pluginPreview) setInspector(null)
  }, [localPreview, pluginPreview])
  useEffect(() => {
    const host = addressRef.current?.closest('.browser-view')
    if (!observed || !host?.getClientRects().length || host.closest('[hidden], [inert], [aria-hidden="true"]')) return
    const dispose = setBrowserMenuTarget({ active: true, tab: tab ?? null }, {
      focusAddress: () => {
        addressRef.current?.focus()
        addressRef.current?.select()
      }
    })
    return dispose
  }, [observed, tab])
  useEffect(() => {
    if (!state.addressFocusRequest) return
    const frame = requestAnimationFrame(() => {
      addressRef.current?.focus()
      addressRef.current?.select()
    })
    return () => cancelAnimationFrame(frame)
  }, [state.addressFocusRequest])
  useEffect(() => {
    let alive = true
    void window.aether.browser
      .getConnection()
      .then((value) => {
        if (alive) setConnection(value)
      })
      .catch(() => undefined)
    const off = window.aether.browser.onConnection(setConnection)
    return () => {
      alive = false
      off()
    }
  }, [])
  const run = (action: 'back' | 'forward' | 'reload' | 'stop' | 'devtools'): void => {
    if (!tab) return
    if (action === 'reload') browserAction(() => reloadBrowserTab(tab.tabId))
    else if (!tab.pluginPage) browserAction(async () => {
      await window.aether.browser.action({ tabId: tab.tabId, action })
      if (action === 'devtools') {
        toast.info(t('browser.view.devtoolsToggled'))
      }
    })
  }
  const openTabMenu = (
    item: BrowserTabState,
    event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLElement>
  ): void => {
    openBrowserTabContextMenu(event, (x, y, anchor) => {
      if (item.tabId !== tab?.tabId) selectBrowserTab(item.tabId)
      setMenu({ invocation: ++menuInvocation.current, tabId: item.tabId, x, y, anchor })
    })
  }
  const addToChat = (item: BrowserTabState): void => {
    if (addingToChatRef.current) return
    addingToChatRef.current = true
    setAddingToChat(true)
    browserAction(async () => {
      try {
        await addBrowserTabToChat(item, connection, surfaceMode)
      } finally {
        addingToChatRef.current = false
        setAddingToChat(false)
      }
    })
  }
  const closeTabs = (ids: readonly string[], keepTabId?: string): void => {
    // A close group is fixed at selection time. Tabs opened by another action
    // while IPC is in flight must not become accidental close targets.
    if (keepTabId) selectBrowserTab(keepTabId)
    const liveIds = ids.filter((id) => getBrowserState().tabs.some((item) => item.tabId === id))
    if (!liveIds.length) return
    browserAction(async () => {
      const results = await Promise.allSettled(liveIds.map((id) => closeBrowserTab(id)))
      const failures = results.flatMap((result) =>
        result.status === 'rejected'
          ? [result.reason instanceof Error ? result.reason.message : String(result.reason)]
          : []
      )
      if (failures.length) throw new Error(t('browser.view.closeTabsFailed', { count: failures.length, reason: failures[0] }))
    })
  }
  const duplicateTab = (item: BrowserTabState): void => {
    const document = getPluginBrowserDocument(item.tabId)
    browserAction(() => document ? openPluginBrowserPage(document.page, document.context, document.development) : window.aether.browser.duplicate(item.tabId))
  }
  const viewport = (value: BrowserViewport | null): void => {
    if (tab)
      browserAction(() =>
        window.aether.browser.action({ tabId: tab.tabId, action: 'viewport', viewport: value })
      )
  }
  const navigate = (): void => {
    const trimmed = address.trim()
    if (!trimmed) return
    if (tab?.previewFile && trimmed === tab.previewFile.path) {
      run('reload')
      return
    }
    const localPath = localBrowserInput(trimmed)
    if (localPath !== null) {
      browserAction(() => openLocalBrowserFile(localPath))
    } else if (tab && !tab.localFile && !tab.pluginPage)
      browserAction(() =>
        window.aether.browser.action({ tabId: tab.tabId, action: 'navigate', url: trimmed })
      )
    else browserAction(() => openBrowser(trimmed, { reveal: Boolean(tab?.pluginPage) }))
  }
  const [pickingElement, setPickingElement] = useState(false)
  const activeTabId = tab?.tabId
  useEffect(() => {
    setPickingElement(false)
    return () => {
      if (activeTabId) void window.aether.browser.cancelPickElement(activeTabId).catch(() => undefined)
    }
  }, [activeTabId])
  const startPickElement = (): void => {
    if (!tab || tab.localFile || tab.pluginPage) return
    if (pickingElement) {
      setPickingElement(false)
      void window.aether.browser.cancelPickElement(tab.tabId).catch(() => undefined)
      return
    }
    const targetTabId = tab.tabId
    const fallbackUrl = tab.previewFile?.path ?? tab.url
    const fallbackTitle = tab.title
    const source = getEngineSource()
    const storage = getEngineStorageKey()
    const sessionState = getSessionState(storage)
    const sessionId = sessionState.activeTaskId ?? sessionState.homeSessionId
    setPickingElement(true)
    void window.aether.browser
      .pickElement(targetTabId)
      .then((picked) => {
        setPickingElement(false)
        if (!picked) return
        const mention = buildBrowserElementMention({
          tabId: targetTabId,
          pageUrl: tab.previewFile?.path ?? (picked.pageUrl || fallbackUrl),
          pageTitle: picked.pageTitle || fallbackTitle,
          element: picked
        })
        pushPendingMention(mention, sessionId ? { sessionId, source } : undefined)
        toast.success(t('browser.view.elementAdded', { label: mention.displayText }))
      })
      .catch((error) => {
        setPickingElement(false)
        toast.error(error instanceof Error ? error.message : t('browser.view.pickElementFailed'))
      })
  }
  const aiReady =
    !tab?.localFile && !tab?.pluginPage &&
    state.settings.aiEnabled &&
    connection.status === 'connected' &&
    tab?.context?.sessionId === connection.sessionId &&
    tab?.context?.engineId === connection.engineId

  return (
    <section
      className="browser-view"
      data-browser-surface-mode={surfaceMode}
      aria-label={t('browser.view.ariaLabel')}
      onKeyDown={(event) => {
        if (!(event.ctrlKey || event.metaKey)) return
        if (event.key.toLowerCase() === 'l') {
          event.preventDefault()
          addressRef.current?.focus()
          addressRef.current?.select()
        }
        if (event.key.toLowerCase() === 'r') {
          event.preventDefault()
          run('reload')
        }
        if (event.key.toLowerCase() === 't') {
          event.preventDefault()
          browserAction(() => createBrowserTab())
        }
        if (event.key.toLowerCase() === 'w' && tab) {
          event.preventDefault()
          event.stopPropagation()
          browserAction(() => closeBrowserTab(tab.tabId))
        }
      }}
    >
      {!hideTabStrip && <div className="browser-tabs" data-scroll-axis="x" role="tablist" aria-label={t('browser.view.tabsAria')}>
        {state.tabs.map((item, index) => (
          <div
            key={item.tabId}
            data-browser-tab-id={item.tabId}
            className={`browser-tab${item.tabId === tab?.tabId ? ' is-active' : ''}`}
            onContextMenu={(event) => openTabMenu(item, event)}
            onMouseDown={(event) => {
              if (event.button !== 1) return
              event.preventDefault()
              event.stopPropagation()
              closeTabs([item.tabId])
            }}
          >
            <button
              type="button"
              role="tab"
              aria-haspopup="menu"
              aria-expanded={menu?.tabId === item.tabId}
              aria-selected={item.tabId === tab?.tabId}
              tabIndex={item.tabId === tab?.tabId ? 0 : -1}
              title={t('browser.view.tabTooltip', { target: item.localFile?.path ?? item.previewFile?.path ?? item.url })}
              onClick={() => selectBrowserTab(item.tabId)}
              onKeyDown={(event) => {
                if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                  openTabMenu(item, event)
                  return
                }
                const next =
                  event.key === 'ArrowRight'
                    ? (index + 1) % state.tabs.length
                    : event.key === 'ArrowLeft'
                      ? (index - 1 + state.tabs.length) % state.tabs.length
                      : event.key === 'Home'
                        ? 0
                        : event.key === 'End'
                          ? state.tabs.length - 1
                          : -1
                if (next < 0) return
                event.preventDefault()
                selectBrowserTab(state.tabs[next].tabId)
                const target = event.currentTarget
                  .closest('[role="tablist"]')
                  ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]
                target?.focus()
              }}
            >
              {item.loading ? <Spinner size={12} /> : item.pluginPage ? <Icon name="puzzle" size={14} /> : item.localFile
                ? item.localFile.kind === 'directory' ? <Icon name="explorer" size={14} /> : <FileGlyph name={item.localFile.path} size={14} />
                : item.previewFile ? <FileGlyph name={item.previewFile.path} size={14} />
                : <Icon name="globe" size={14} />}
              <span>{item.title || item.previewFile?.name || (item.url === 'about:blank' ? t('browser.view.newTabTitle') : item.url)}</span>
            </button>
            <button
              type="button"
              className="browser-tab__close"
              aria-label={t('browser.view.closeTabAria', { target: item.title || item.url })}
              onClick={() => browserAction(() => closeBrowserTab(item.tabId))}
            >
              <Icon name="close" size={12} />
            </button>
          </div>
        ))}
        <ToolButton
          label={t('browser.view.newTabShortcut')}
          icon="plus"
          onClick={() => browserAction(() => createBrowserTab())}
        />
        <div className="browser-spacer" />
      </div>}
      {menu && menuTab ? (
        <BrowserTabContextMenu
          // A same-position right-click during exit is a new invocation. Its
          // predecessor's delayed dismissal must not close this fresh menu.
          key={menu.invocation}
          tab={menuTab}
          tabs={state.tabs}
          x={menu.x}
          y={menu.y}
          anchor={menu.anchor}
          onClose={() => setMenu(current => current?.invocation === menu.invocation ? null : current)}
          onNew={() => browserAction(() => createBrowserTab())}
          onDuplicate={() => duplicateTab(menuTab)}
          onReload={() =>
            browserAction(() =>
              reloadBrowserTab(menuTab.tabId)
            )
          }
          onStop={() =>
            browserAction(() =>
              window.aether.browser.action({ tabId: menuTab.tabId, action: 'stop' })
            )
          }
          onDevtools={() =>
            browserAction(() =>
              window.aether.browser.action({ tabId: menuTab.tabId, action: 'devtools' })
            )
          }
          onCopyAddress={() =>
            browserAction(async () => {
              await navigator.clipboard.writeText(menuTab.localFile?.path ?? menuTab.previewFile?.path ?? menuTab.url)
              toast.success(menuTab.localFile || menuTab.previewFile ? t('browser.common.filePathCopied') : t('browser.common.urlCopied'))
            })
          }
          onAddToChat={() => addToChat(menuTab)}
          addToChatDisabled={
            !!menuTab.localFile || !!menuTab.pluginPage || addingToChat || !state.settings.aiEnabled || connection.status !== 'connected'
          }
          addToChatHint={
            menuTab.localFile
              ? t('browser.view.addHintLocal')
              : addingToChat
                ? t('browser.common.adding')
                : !state.settings.aiEnabled
                  ? t('browser.view.addHintAiDisabled')
                  : connection.status !== 'connected'
                    ? t('browser.view.addHintDisconnected')
                    : t('browser.view.addHintReady')
          }
          onCloseTab={() => closeTabs([menuTab.tabId])}
          onCloseOthers={() =>
            closeTabs(
              state.tabs.filter((item) => item.tabId !== menuTab.tabId).map((item) => item.tabId),
              menuTab.tabId
            )
          }
          onCloseRight={() =>
            closeTabs(
              state.tabs
                .slice(state.tabs.findIndex((item) => item.tabId === menuTab.tabId) + 1)
                .map((item) => item.tabId),
              menuTab.tabId
            )
          }
          onCloseAll={() => closeTabs(state.tabs.map((item) => item.tabId))}
        />
      ) : null}
      <form
        className="browser-navigation"
        onSubmit={(event) => {
          event.preventDefault()
          navigate()
        }}
      >
        <ToolButton
          label={t('browser.view.back')}
          icon="chevron-left"
          disabled={!tab?.canGoBack}
          onClick={() => run('back')}
        />
        <ToolButton
          label={t('browser.view.forward')}
          icon="chevron-right"
          disabled={!tab?.canGoForward}
          onClick={() => run('forward')}
        />
        <ToolButton
          label={
            tab?.loading
              ? t('browser.common.stopLoading')
              : t('browser.view.reloadWithShortcut', {
                  shortcut: isMacPlatform()
                    ? t('browser.view.reloadShortcutMac')
                    : t('browser.view.reloadShortcutOther')
                })
          }
          icon={tab?.loading ? 'stop' : 'refresh'}
          disabled={!tab}
          onClick={() => run(tab?.loading ? 'stop' : 'reload')}
        />
        <input
          ref={addressRef}
          className="browser-address field__input ui-input--compact"
          aria-label={t('browser.view.addressAria')}
          placeholder={t('browser.view.addressPlaceholder')}
          value={address}
          spellCheck={false}
          onChange={(event) => setAddress(event.target.value)}
          onFocus={(event) => event.currentTarget.select()}
        />
        {tab && !localPreview && !pluginPreview ? (
          <ToolButton
            label={pickingElement ? t('browser.view.pickElementCancel') : t('browser.view.pickElementStart')}
            icon="cursor-select"
            className={pickingElement ? 'is-active' : ''}
            onClick={startPickElement}
          />
        ) : null}
        {tab && !localPreview && !pluginPreview ? <BrowserDisplayMenu key={tab.tabId} tab={tab} inspector={inspector}
          onViewport={viewport} onInspector={setInspector}
          onZoom={zoomFactor => browserAction(() => window.aether.browser.action({ tabId: tab.tabId, action: 'zoom', zoomFactor }))} /> : null}
        <ActionMenu
          label={t('browser.view.moreActions')}
          items={[
            {
              id: 'open-file',
              label: t('browser.view.openLocalFile'),
              icon: 'file',
              onSelect: () => browserAction(() => openLocalBrowserFile())
            },
            {
              id: 'open-directory',
              label: t('browser.view.openLocalDirectory'),
              icon: 'explorer',
              onSelect: () => browserAction(() => openLocalBrowserDirectory())
            },
            {
              id: 'sync-chrome-current',
              label: currentSyncHost
                ? t('browser.view.quickSyncHost', { host: currentSyncHost })
                : t('browser.view.quickSyncAll'),
              icon: 'globe',
              separatorBefore: true,
              disabled: localPreview || pluginPreview,
              onSelect: () => {
                void quickSyncCurrentSite()
              }
            },
            {
              id: 'import-chrome-cookies',
              label: t('browser.view.chromeSyncOptions'),
              icon: 'sync',
              disabled: localPreview || pluginPreview,
              onSelect: () => setChromeImportOpen(true)
            },
            {
              id: 'devtools',
              label: t('browser.common.devtools'),
              description: t('browser.common.devtoolsPauseHint'),
              icon: 'code',
              separatorBefore: true,
              disabled: !tab || localPreview || pluginPreview,
              onSelect: () => run('devtools')
            },
            {
              id: 'settings',
              label: t('browser.common.browserSettings'),
              icon: 'settings',
              separatorBefore: true,
              onSelect: () => openAppSettings('browser')
            }
          ]}
        />
      </form>
      {!localPreview && !pluginPreview ? (
        <ChromeImportBanner
          currentUrl={tab?.url}
          panelOpen={chromeImportOpen}
          onPanelOpenChange={setChromeImportOpen}
          onImported={() => run('reload')}
        />
      ) : null}
      {pickingElement ? (
        <div className="browser-annotation-status" role="status">
          <span>{t('browser.view.pickingStatus')}</span>
          <button
            type="button"
            onClick={() => {
              setPickingElement(false)
              if (tab) void window.aether.browser.cancelPickElement(tab.tabId).catch(() => undefined)
            }}
          >
            {t('browser.common.cancel')}
          </button>
        </div>
      ) : null}
      {bannerError.visible ? (
        <div className="browser-error" role="alert">
          <Icon name="alert-circle" size={16} />
          <div className="browser-error__body">
            <span>{t('browser.view.openFailedTitle')}</span>
            <ErrorText message={bannerError.value ?? ''} fallback={t('browser.view.openFailedFallback')} />
          </div>
          <button type="button" className="btn" onClick={() => run('reload')}>
            {t('browser.common.retry')}
          </button>
          <DismissButton onDismiss={bannerError.dismiss} />
        </div>
      ) : null}
      {/* 同级网页和调试面板必须使用不同 key，避免更新时残留旧网页容器。 */}
      {tab?.error ? (
        <div className="browser-empty" role="status">
          <Icon name="alert-circle" size={28} />
          <p>{t('browser.view.loadFailed')}</p>
        </div>
      ) : tab && pluginPreview ? (
        <PluginBrowserSurface key={`plugin:${tab.tabId}:${tab.navigationId}`} tabId={tab.tabId} />
      ) : tab && localPreview ? (
        <BrowserLocalPreview key={`local:${tab.tabId}`} tab={tab} />
      ) : tab ? (
        <BrowserSurface
          key={`surface:${tab.tabId}`}
          tab={tab}
          surfaceMode={surfaceMode}
          revealRequestId={
            state.revealRequest?.tabId === tab.tabId ? state.revealRequest.requestId : undefined
          }
        />
      ) : (
        <div className="browser-empty">
          <Icon name="globe" size={36} />
          <h2>{t('browser.view.emptyHeading')}</h2>
          <p>{t('browser.view.emptyDescription')}</p>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() =>
              browserAction(() => openBrowser(undefined, { reveal: false }))
            }
          >
            {state.ready ? t('browser.view.openNewTab') : t('browser.view.preparing')}
          </button>
          <button type="button" className="btn" onClick={() => browserAction(() => openLocalBrowserFile())}>{t('browser.view.chooseLocalFile')}</button>
          <button type="button" className="btn" onClick={() => browserAction(() => openLocalBrowserDirectory())}>{t('browser.view.chooseLocalDirectory')}</button>
        </div>
      )}
      {tab && !localPreview && !pluginPreview && inspector === 'network' ? (
        <NetworkInspector
          key={`network:${tab.tabId}`}
          tab={tab}
          onClose={() => setInspector(null)}
        />
      ) : tab && !localPreview && !pluginPreview && inspector === 'console' ? (
        <InspectorDrawer
          key={`${tab.tabId}:${inspector}`}
          tab={tab}
          kind={inspector}
          onClose={() => setInspector(null)}
        />
      ) : null}
      <footer className="browser-status">
        <span className={`browser-status__dot${aiReady ? ' is-ready' : ''}`} />
        <span title={tab?.localFile ? t('browser.view.localPreviewTooltip') : connection.message}>
          {tab?.pluginPage ? t('browser.view.statusPlugin') : tab?.localFile
            ? t('browser.common.localPreviewTitle')
            : !state.settings.aiEnabled
              ? t('browser.view.statusAiDisabled')
              : aiReady
                ? t('browser.view.statusAiReady')
                : connection.status === 'connecting'
                  ? t('browser.view.statusAiConnecting')
                  : connection.status === 'error'
                    ? connection.message
                      ? t('browser.view.statusAiErrorWithMsg', { message: connection.message })
                      : t('browser.view.statusAiError')
                    : connection.status === 'connected'
                      ? t('browser.view.statusNotShared')
                      : t('browser.view.statusConnectHint')}
        </span>
        {tab && !tab.localFile && !tab.pluginPage && state.settings.aiEnabled && connection.status === 'connected' ? (
          <button
            type="button"
            className="browser-text-tool"
            title={t('browser.view.addToSessionTitle')}
            disabled={addingToChat}
            onClick={() => addToChat(tab)}
          >
            {addingToChat ? t('browser.common.adding') : t('browser.common.addToSession')}
          </button>
        ) : null}
        <div className="browser-spacer" />
        {localPreview ? null : tab?.viewport ? (
          <span>
            {tab.viewport.width} × {tab.viewport.height}
          </span>
        ) : (
          <span>{t('browser.view.viewportAdaptive')}</span>
        )}
      </footer>
    </section>
  )
}
