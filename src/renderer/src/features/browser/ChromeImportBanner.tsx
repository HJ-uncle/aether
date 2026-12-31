import { useCallback, useEffect, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import type { ChromeCookieSyncStatus } from '@shared/browser'
import { Icon } from '@renderer/ui/icons'
import { Dialog } from '@renderer/ui/Dialog'
import { writeClipboardText } from '@renderer/core/clipboard'
import { toast } from '@renderer/core/toast'

const DISMISS_STORAGE_KEY = 'aether.browser.chromeImportBannerDismissed'

function readDismissed(): boolean {
  try {
    return window.localStorage.getItem(DISMISS_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function writeDismissed(value: boolean): void {
  try {
    if (value) window.localStorage.setItem(DISMISS_STORAGE_KEY, '1')
    else window.localStorage.removeItem(DISMISS_STORAGE_KEY)
  } catch {
    /* ignore storage errors */
  }
}

export function extractSyncHost(url?: string): string {
  if (!url) return ''
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    const host = parsed.hostname.toLowerCase()
    if (!host || host === 'localhost' || /^(\d+\.){3}\d+$/.test(host)) return ''
    const parts = host.split('.')
    return parts.length >= 2 ? parts.slice(-2).join('.') : host
  } catch {
    return ''
  }
}

function browserLabel(browser?: 'chrome' | 'msedge'): string {
  return browser === 'msedge' ? 'Edge' : 'Chrome'
}

function extensionsUrlFor(browser?: 'chrome' | 'msedge'): string {
  return browser === 'msedge' ? 'edge://extensions' : 'chrome://extensions'
}

function ChromeMark({ size = 18 }: { size?: number }): JSX.Element {
  return (
    <svg
      className="browser-chrome-import__logo"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="10" fill="#EA4335" />
      <path d="M12 12L20.66 7A10 10 0 0 1 12 22Z" fill="#FBBC05" />
      <path d="M12 12L12 22A10 10 0 0 1 3.34 7Z" fill="#34A853" />
      <path d="M12 7.5H20.9A10 10 0 0 0 3.1 7.5L7.6 15.2Z" fill="#EA4335" />
      <circle cx="12" cy="12" r="4.8" fill="#FFFFFF" />
      <circle cx="12" cy="12" r="3.6" fill="#4285F4" />
    </svg>
  )
}

export function ChromeImportDialog({
  open,
  currentUrl,
  onClose,
  onImported
}: {
  open: boolean
  currentUrl?: string
  onClose: () => void
  onImported?: () => void
}): JSX.Element {
  const t = useT()
  const [status, setStatus] = useState<ChromeCookieSyncStatus | null>(null)
  const [loading, setLoading] = useState(false)
  const [openingSetup, setOpeningSetup] = useState(false)
  const currentHost = extractSyncHost(currentUrl)
  const [scope, setScope] = useState<'current' | 'all'>(currentHost ? 'current' : 'all')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const refreshStatus = useCallback(async (quiet = false): Promise<void> => {
    if (!quiet) setLoading(true)
    try {
      const next = await window.aether.browser.chromeSyncStatus()
      setStatus(next)
    } catch (reason: unknown) {
      if (!quiet) setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (!quiet) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    setError('')
    setScope(currentHost ? 'current' : 'all')
    void refreshStatus(false)
  }, [open, currentHost, refreshStatus])

  // Auto-detect connection as soon as Chrome starts, extension is re-enabled, or folder is dropped.
  useEffect(() => {
    if (!open || status?.extensionConnected) return
    const timer = window.setInterval(() => {
      void refreshStatus(true)
    }, 1500)
    return () => window.clearInterval(timer)
  }, [open, status?.extensionConnected, refreshStatus])

  const diagnosis = status?.diagnosis ?? 'extension_not_installed'
  const bName = browserLabel(status?.detectedBrowser)
  const extUrl = extensionsUrlFor(status?.detectedBrowser)

  const handleLaunchBrowserOnly = async (): Promise<void> => {
    setOpeningSetup(true)
    setError('')
    try {
      const res = await window.aether.browser.chromeSyncOpenSetup({
        openFolder: false,
        copyUrl: false,
        browser: status?.detectedBrowser
      })
      if (res.openedChrome) {
        toast.info(t('browser.chromeImport.launching', { browser: bName }))
      } else {
        setError(t('browser.chromeImport.launchFailed', { browser: bName }))
      }
      void refreshStatus(true)
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setOpeningSetup(false)
    }
  }

  const handleOpenEnableGuide = async (): Promise<void> => {
    setOpeningSetup(true)
    setError('')
    try {
      const res = await window.aether.browser.chromeSyncOpenSetup({
        openFolder: false,
        copyUrl: true,
        browser: status?.detectedBrowser
      })
      const targetUrl = res.extensionsUrl || extUrl
      await writeClipboardText(targetUrl).catch(() => undefined)
      toast.info(t('browser.chromeImport.enableGuideCopied', { url: targetUrl, browser: bName }))
      void refreshStatus(true)
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setOpeningSetup(false)
    }
  }

  const handleOneClickInstallSetup = async (): Promise<void> => {
    setOpeningSetup(true)
    setError('')
    try {
      const res = await window.aether.browser.chromeSyncOpenSetup({
        openFolder: true,
        copyUrl: true,
        browser: status?.detectedBrowser
      })
      const targetUrl = res.extensionsUrl || extUrl
      await writeClipboardText(targetUrl).catch(() => undefined)
      if (res.openedChrome) {
        toast.info(t('browser.chromeImport.installGuideOpened', { url: targetUrl, browser: bName }))
      } else {
        toast.info(t('browser.chromeImport.installGuideFallback', { url: targetUrl, browser: bName }))
      }
      void refreshStatus(true)
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setOpeningSetup(false)
    }
  }

  const handleCopyExtensionsUrl = async (): Promise<void> => {
    try {
      await writeClipboardText(extUrl)
      toast.success(t('browser.chromeImport.copiedUrl', { url: extUrl }))
    } catch {
      /* ignore */
    }
  }

  const handleCopyPath = async (): Promise<void> => {
    if (!status?.extensionDir) return
    try {
      await writeClipboardText(status.extensionDir)
      toast.success(t('browser.chromeImport.copiedPath'))
    } catch {
      /* ignore */
    }
  }

  const runSync = async (): Promise<void> => {
    if (busy || !status?.extensionConnected) return
    setBusy(true)
    setError('')
    try {
      const res = await window.aether.browser.chromeSyncCookies(
        scope === 'current' && currentHost ? { domains: [currentHost] } : undefined
      )
      if (res.status === 'success' || res.status === 'partial-success') {
        toast.success(
          scope === 'current' && currentHost
            ? t('browser.view.syncedHost', { host: currentHost, count: res.imported })
            : t('browser.view.syncedDomains', { count: res.domainsImported })
        )
        onClose()
        onImported?.()
      } else if (res.status === 'no-data') {
        setError(
          scope === 'current' && currentHost
            ? t('browser.chromeImport.noDataHost', { browser: bName, host: currentHost })
            : t('browser.chromeImport.noDataAll', { browser: bName })
        )
      } else {
        setError(res.error || t('browser.chromeImport.syncFailed', { browser: bName }))
        void refreshStatus(true)
      }
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  const connected = diagnosis === 'connected'

  const dialogTitle =
    connected
      ? t('browser.chromeImport.titleConnected', { browser: bName })
      : diagnosis === 'chrome_not_running'
        ? t('browser.chromeImport.titleNotRunning', { browser: bName })
        : diagnosis === 'extension_disabled'
          ? t('browser.chromeImport.titleDisabled', { browser: bName })
          : diagnosis === 'extension_sleeping'
            ? t('browser.chromeImport.titleSleeping', { browser: bName })
            : t('browser.chromeImport.titleInstall')

  const renderFooter = (): JSX.Element => {
    if (connected) {
      return (
        <>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            {t('browser.common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy || loading}
            onClick={() => void runSync()}
          >
            {busy ? t('browser.chromeImport.syncing') : error ? t('browser.common.retry') : t('browser.chromeImport.syncNow')}
          </button>
        </>
      )
    }
    if (diagnosis === 'chrome_not_running') {
      return (
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('browser.chromeImport.later')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={openingSetup || loading}
            onClick={() => void handleLaunchBrowserOnly()}
          >
            {openingSetup ? t('browser.chromeImport.starting') : t('browser.chromeImport.startBrowser', { browser: bName })}
          </button>
        </>
      )
    }
    if (diagnosis === 'extension_disabled') {
      return (
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('browser.chromeImport.later')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={openingSetup || loading}
            onClick={() => void handleOpenEnableGuide()}
          >
            {openingSetup ? t('browser.settings.openingWindow') : t('browser.chromeImport.openToEnable', { browser: bName })}
          </button>
        </>
      )
    }
    if (diagnosis === 'extension_sleeping') {
      return (
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('browser.common.close')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={loading}
            onClick={() => void refreshStatus(false)}
          >
            {loading ? t('browser.chromeImport.checking') : t('browser.chromeImport.checkNow')}
          </button>
        </>
      )
    }
    return (
      <>
        <button type="button" className="btn" onClick={onClose}>
          {t('browser.chromeImport.later')}
        </button>
        <button
          type="button"
          className="btn btn--primary"
          disabled={openingSetup || loading || !status?.supported}
          onClick={() => void handleOneClickInstallSetup()}
        >
          {openingSetup ? t('browser.settings.openingWindow') : t('browser.chromeImport.openChromeAndFolder')}
        </button>
      </>
    )
  }

  return (
    <Dialog
      open={open}
      closeDisabled={busy}
      title={dialogTitle}
      width={384}
      onClose={onClose}
      footer={renderFooter()}
    >
      <div className="chrome-import-dialog">
        {loading && !status ? (
          <p className="chrome-import-dialog__note">{t('browser.chromeImport.checkingStatus')}</p>
        ) : status && !status.supported ? (
          <p className="chrome-import-dialog__note">{t('browser.chromeImport.windowsOnly')}</p>
        ) : connected ? (
          <>
            <div className="chrome-import-dialog__source">
              <ChromeMark size={20} />
              <div className="chrome-import-dialog__source-text">
                <strong className="chrome-import-dialog__status-title">
                  <span className="chrome-import-dialog__dot is-connected" aria-hidden="true" />
                  {t('browser.chromeImport.connectedHeading', { browser: bName })}
                </strong>
                <span>{t('browser.chromeImport.connectedSub')}</span>
              </div>
            </div>

            {currentHost ? (
              <div className="chrome-import-dialog__scope" role="radiogroup" aria-label={t('browser.chromeImport.scopeAria')}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={scope === 'current'}
                  className={`chrome-import-dialog__seg${scope === 'current' ? ' is-active' : ''}`}
                  disabled={busy}
                  onClick={() => {
                    setScope('current')
                    setError('')
                  }}
                >
                  {t('browser.chromeImport.scopeHost', { host: currentHost })}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={scope === 'all'}
                  className={`chrome-import-dialog__seg${scope === 'all' ? ' is-active' : ''}`}
                  disabled={busy}
                  onClick={() => {
                    setScope('all')
                    setError('')
                  }}
                >
                  {t('browser.chromeImport.scopeAll')}
                </button>
              </div>
            ) : null}

            <p className="chrome-import-dialog__note">
              {t('browser.chromeImport.connectedNote', { browser: bName })}
            </p>
          </>
        ) : diagnosis === 'chrome_not_running' ? (
          <>
            <div className="chrome-import-dialog__source">
              <ChromeMark size={20} />
              <div className="chrome-import-dialog__source-text">
                <strong className="chrome-import-dialog__status-title">
                  <span className="chrome-import-dialog__dot" aria-hidden="true" />
                  {t('browser.chromeImport.notRunningHeading', { browser: bName })}
                </strong>
                <span>{t('browser.chromeImport.notRunningSub', { profile: status?.detectedProfile ?? 'Default', browser: bName })}</span>
              </div>
            </div>
            <p className="chrome-import-dialog__note">
              {t('browser.chromeImport.notRunningNote', { browser: bName })}
            </p>
          </>
        ) : diagnosis === 'extension_disabled' ? (
          <>
            <div className="chrome-import-dialog__source">
              <ChromeMark size={20} />
              <div className="chrome-import-dialog__source-text">
                <strong className="chrome-import-dialog__status-title">
                  <span className="chrome-import-dialog__dot" aria-hidden="true" />
                  {t('browser.chromeImport.disabledHeading')}
                </strong>
                <span>{t('browser.chromeImport.disabledSub', { profile: status?.detectedProfile ?? 'Default' })}</span>
              </div>
            </div>
            <p className="chrome-import-dialog__note">
              {t('browser.chromeImport.disabledNotePrefix', { browser: bName })}<code>Ctrl+V</code>{t('browser.chromeImport.disabledNoteMid')}<code>{extUrl}</code>{t('browser.chromeImport.disabledNoteSuffix')}
            </p>
          </>
        ) : diagnosis === 'extension_sleeping' ? (
          <>
            <div className="chrome-import-dialog__source">
              <ChromeMark size={20} />
              <div className="chrome-import-dialog__source-text">
                <strong className="chrome-import-dialog__status-title">
                  <span className="chrome-import-dialog__dot" aria-hidden="true" />
                  {t('browser.chromeImport.sleepingHeading')}
                </strong>
                <span>{t('browser.chromeImport.sleepingSub', { browser: bName })}</span>
              </div>
            </div>
            <p className="chrome-import-dialog__note">
              {t('browser.chromeImport.sleepingNote', { browser: bName })}
            </p>
          </>
        ) : (
          <>
            <div className="chrome-import-dialog__source">
              <ChromeMark size={20} />
              <div className="chrome-import-dialog__source-text">
                <strong className="chrome-import-dialog__status-title">
                  <span className="chrome-import-dialog__dot" aria-hidden="true" />
                  {t('browser.chromeImport.notInstalledHeading')}
                </strong>
                <span>{t('browser.chromeImport.notInstalledSub')}</span>
              </div>
            </div>

            <ol className="chrome-import-dialog__steps">
              <li>
                {t('browser.chromeImport.step1Prefix')}<strong>{t('browser.chromeImport.step1Button')}</strong>{t('browser.chromeImport.step1Mid1')}<code>Ctrl+V</code>{t('browser.chromeImport.step1Mid2')}<code>{extUrl}</code>{t('browser.chromeImport.step1Mid3')}<strong>{t('browser.chromeImport.step1DevMode')}</strong>{t('browser.chromeImport.step1Suffix')}
              </li>
              <li>
                {t('browser.chromeImport.step2Prefix')}<code>chrome-cookie-sync</code> <strong>{t('browser.chromeImport.step2Bold')}</strong>{t('browser.chromeImport.step2Suffix')}
              </li>
            </ol>

            <div className="chrome-import-dialog__setup-actions">
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => void handleCopyExtensionsUrl()}
              >
                {t('browser.chromeImport.copyUrl', { url: extUrl })}
              </button>
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => void handleCopyPath()}
              >
                {t('browser.chromeImport.copyFolderPath')}
              </button>
            </div>
          </>
        )}

        {error ? (
          <p className="chrome-import-dialog__error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  )
}

export function ChromeImportBanner({
  currentUrl,
  panelOpen,
  onPanelOpenChange,
  onImported
}: {
  currentUrl?: string
  panelOpen: boolean
  onPanelOpenChange: (open: boolean) => void
  onImported: () => void
}): JSX.Element | null {
  const t = useT()
  const [status, setStatus] = useState<ChromeCookieSyncStatus | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [dismissed, setDismissed] = useState(readDismissed)
  const [quickSyncing, setQuickSyncing] = useState(false)

  const currentHost = extractSyncHost(currentUrl)

  useEffect(() => {
    let alive = true
    void window.aether.browser
      .chromeSyncStatus()
      .then((next) => {
        if (alive) setStatus(next)
      })
      .catch(() => {
        if (alive) setStatus(null)
      })
      .finally(() => {
        if (alive) setLoaded(true)
      })
    return () => {
      alive = false
    }
  }, [])

  const dismissBanner = (): void => {
    setDismissed(true)
    writeDismissed(true)
  }

  const handleBannerAction = async (): Promise<void> => {
    if (quickSyncing) return
    if (status?.diagnosis === 'chrome_not_running') {
      setQuickSyncing(true)
      try {
        await window.aether.browser.chromeSyncOpenSetup({
          openFolder: false,
          copyUrl: false,
          browser: status.detectedBrowser
        })
        toast.info(t('browser.chromeImport.launching', { browser: browserLabel(status.detectedBrowser) }))
        onPanelOpenChange(true)
      } finally {
        setQuickSyncing(false)
      }
      return
    }
    if (!status?.extensionConnected) {
      onPanelOpenChange(true)
      return
    }
    setQuickSyncing(true)
    try {
      const res = await window.aether.browser.chromeSyncCookies(
        currentHost ? { domains: [currentHost] } : undefined
      )
      if (res.status === 'success' || res.status === 'partial-success') {
        toast.success(
          currentHost
            ? t('browser.view.syncedHost', { host: currentHost, count: res.imported })
            : t('browser.view.syncedDomains', { count: res.domainsImported })
        )
        dismissBanner()
        onImported()
      } else {
        onPanelOpenChange(true)
      }
    } catch {
      onPanelOpenChange(true)
    } finally {
      setQuickSyncing(false)
    }
  }

  const showBanner = loaded && !dismissed && Boolean(status?.supported)
  const diagnosis = status?.diagnosis ?? 'extension_not_installed'
  const bName = browserLabel(status?.detectedBrowser)

  const bannerTitle =
    diagnosis === 'connected'
      ? t('browser.chromeImport.titleConnected', { browser: bName })
      : diagnosis === 'chrome_not_running'
        ? t('browser.chromeImport.notRunningHeading', { browser: bName })
        : diagnosis === 'extension_disabled'
          ? t('browser.chromeImport.bannerTitleDisabled', { browser: bName })
          : diagnosis === 'extension_sleeping'
            ? t('browser.chromeImport.titleSleeping', { browser: bName })
            : t('browser.chromeImport.bannerTitleInstall')

  const bannerDesc =
    diagnosis === 'connected'
      ? currentHost
        ? t('browser.chromeImport.bannerDescConnectedHost', { browser: bName, host: currentHost })
        : t('browser.chromeImport.bannerDescConnectedAll', { browser: bName })
      : diagnosis === 'chrome_not_running'
        ? t('browser.chromeImport.bannerDescNotRunning', { browser: bName })
        : diagnosis === 'extension_disabled'
          ? t('browser.chromeImport.bannerDescDisabled', { browser: bName })
          : diagnosis === 'extension_sleeping'
            ? t('browser.chromeImport.bannerDescSleeping', { browser: bName })
            : t('browser.chromeImport.bannerDescInstall')

  const bannerActionLabel =
    quickSyncing
      ? diagnosis === 'chrome_not_running'
        ? t('browser.chromeImport.bannerStarting')
        : t('browser.chromeImport.syncing')
      : diagnosis === 'connected'
        ? currentHost
          ? t('browser.chromeImport.bannerSyncHost', { host: currentHost })
          : t('browser.chromeImport.bannerSyncAll')
        : diagnosis === 'chrome_not_running'
          ? t('browser.chromeImport.startBrowser', { browser: bName })
          : diagnosis === 'extension_disabled'
            ? t('browser.chromeImport.bannerEnable')
            : diagnosis === 'extension_sleeping'
              ? t('browser.chromeImport.bannerCheck')
              : t('browser.chromeImport.bannerConnect')

  return (
    <>
      {showBanner ? (
        <div className="browser-chrome-import-banner" role="region" aria-label={t('browser.chromeImport.bannerRegionAria')}>
          <ChromeMark size={16} />
          <div className="browser-chrome-import-banner__text">
            <strong>{bannerTitle}</strong>
            <span>{bannerDesc}</span>
          </div>
          <button
            type="button"
            className="btn btn--sm browser-chrome-import-banner__action"
            disabled={quickSyncing}
            onClick={() => void handleBannerAction()}
          >
            {bannerActionLabel}
          </button>
          <button
            type="button"
            className="browser-tool browser-chrome-import-banner__close"
            aria-label={t('browser.chromeImport.bannerCloseAria')}
            title={t('browser.common.close')}
            onClick={dismissBanner}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      ) : null}
      <ChromeImportDialog
        open={panelOpen}
        currentUrl={currentUrl}
        onClose={() => onPanelOpenChange(false)}
        onImported={() => {
          dismissBanner()
          onImported()
        }}
      />
    </>
  )
}
