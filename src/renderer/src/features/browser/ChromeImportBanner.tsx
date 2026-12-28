import { useCallback, useEffect, useState, type JSX } from 'react'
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
        toast.info(`正在启动 ${bName}，启动后将自动连接`)
      } else {
        setError(`未能自动启动 ${bName}，请手动打开后等待 1～2 秒。`)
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
      toast.info(`已复制 ${targetUrl}：在 ${bName} 地址栏按 Ctrl+V 回车，重新开启「Aether 登录态同步」开关`)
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
        toast.info(`已复制 ${targetUrl}：在 ${bName} 地址栏按 Ctrl+V 回车，再拖入高亮文件夹`)
      } else {
        toast.info(`已高亮文件夹并复制 ${targetUrl}，请在 ${bName} 地址栏粘贴打开后拖入文件夹`)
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
      toast.success(`已复制 ${extUrl}`)
    } catch {
      /* ignore */
    }
  }

  const handleCopyPath = async (): Promise<void> => {
    if (!status?.extensionDir) return
    try {
      await writeClipboardText(status.extensionDir)
      toast.success('已复制文件夹路径')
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
            ? `已同步 ${currentHost} 登录态（${res.imported} 条）`
            : `已同步 ${res.domainsImported} 个站点的登录态`
        )
        onClose()
        onImported?.()
      } else if (res.status === 'no-data') {
        setError(
          scope === 'current' && currentHost
            ? `${bName} 里暂未登录 ${currentHost}，请先在 ${bName} 登录或切换「全部站点」。`
            : `${bName} 中暂未找到可同步的登录状态。`
        )
      } else {
        setError(res.error || `同步未成功，请确认 ${bName} 已打开后重试。`)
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
      ? `同步 ${bName} 登录态`
      : diagnosis === 'chrome_not_running'
        ? `启动 ${bName} 以连接`
        : diagnosis === 'extension_disabled'
          ? `重新开启 ${bName} 扩展`
          : diagnosis === 'extension_sleeping'
            ? `等待 ${bName} 扩展重连`
            : '连接 Chrome（仅需一次）'

  const renderFooter = (): JSX.Element => {
    if (connected) {
      return (
        <>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy || loading}
            onClick={() => void runSync()}
          >
            {busy ? '同步中…' : error ? '重试' : '立即同步'}
          </button>
        </>
      )
    }
    if (diagnosis === 'chrome_not_running') {
      return (
        <>
          <button type="button" className="btn" onClick={onClose}>
            稍后再说
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={openingSetup || loading}
            onClick={() => void handleLaunchBrowserOnly()}
          >
            {openingSetup ? '正在启动…' : `启动 ${bName}`}
          </button>
        </>
      )
    }
    if (diagnosis === 'extension_disabled') {
      return (
        <>
          <button type="button" className="btn" onClick={onClose}>
            稍后再说
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={openingSetup || loading}
            onClick={() => void handleOpenEnableGuide()}
          >
            {openingSetup ? '正在打开…' : `打开 ${bName} 去开启`}
          </button>
        </>
      )
    }
    if (diagnosis === 'extension_sleeping') {
      return (
        <>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={loading}
            onClick={() => void refreshStatus(false)}
          >
            {loading ? '检查中…' : '立即检查连接'}
          </button>
        </>
      )
    }
    return (
      <>
        <button type="button" className="btn" onClick={onClose}>
          稍后再说
        </button>
        <button
          type="button"
          className="btn btn--primary"
          disabled={openingSetup || loading || !status?.supported}
          onClick={() => void handleOneClickInstallSetup()}
        >
          {openingSetup ? '正在打开…' : '打开 Chrome 与文件夹'}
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
          <p className="chrome-import-dialog__note">正在检查连接状态…</p>
        ) : status && !status.supported ? (
          <p className="chrome-import-dialog__note">当前版本仅支持在 Windows 上连接 Chrome。</p>
        ) : connected ? (
          <>
            <div className="chrome-import-dialog__source">
              <ChromeMark size={20} />
              <div className="chrome-import-dialog__source-text">
                <strong className="chrome-import-dialog__status-title">
                  <span className="chrome-import-dialog__dot is-connected" aria-hidden="true" />
                  已连接 {bName}
                </strong>
                <span>不用关浏览器，点一下即可把登录态带入内置浏览器</span>
              </div>
            </div>

            {currentHost ? (
              <div className="chrome-import-dialog__scope" role="radiogroup" aria-label="同步范围">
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
                  仅 {currentHost}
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
                  全部站点
                </button>
              </div>
            ) : null}

            <p className="chrome-import-dialog__note">
              同步完成后会自动刷新当前网页；在 {bName} 点击 Aether 插件图标也可随时推送。
            </p>
          </>
        ) : diagnosis === 'chrome_not_running' ? (
          <>
            <div className="chrome-import-dialog__source">
              <ChromeMark size={20} />
              <div className="chrome-import-dialog__source-text">
                <strong className="chrome-import-dialog__status-title">
                  <span className="chrome-import-dialog__dot" aria-hidden="true" />
                  {bName} 未运行
                </strong>
                <span>已检测到扩展安装正常（{status?.detectedProfile ?? 'Default'}），启动 {bName} 后会自动连上</span>
              </div>
            </div>
            <p className="chrome-import-dialog__note">
              无需重新安装扩展，点击右下角「启动 {bName}」后等待 1～2 秒即可直接同步。
            </p>
          </>
        ) : diagnosis === 'extension_disabled' ? (
          <>
            <div className="chrome-import-dialog__source">
              <ChromeMark size={20} />
              <div className="chrome-import-dialog__source-text">
                <strong className="chrome-import-dialog__status-title">
                  <span className="chrome-import-dialog__dot" aria-hidden="true" />
                  扩展已被禁用
                </strong>
                <span>已检测到扩展（{status?.detectedProfile ?? 'Default'}），但开关目前处于关闭状态</span>
              </div>
            </div>
            <p className="chrome-import-dialog__note">
              点右下角「打开 {bName} 去开启」，在地址栏按 <code>Ctrl+V</code> 回车打开 <code>{extUrl}</code>，重新打开「Aether 登录态同步」开关即可自动连上。
            </p>
          </>
        ) : diagnosis === 'extension_sleeping' ? (
          <>
            <div className="chrome-import-dialog__source">
              <ChromeMark size={20} />
              <div className="chrome-import-dialog__source-text">
                <strong className="chrome-import-dialog__status-title">
                  <span className="chrome-import-dialog__dot" aria-hidden="true" />
                  正在等待扩展重连…
                </strong>
                <span>扩展已启用且 {bName} 正在运行，通常几秒内会自动恢复连接</span>
              </div>
            </div>
            <p className="chrome-import-dialog__note">
              若长时间未自动变绿，可在 {bName} 右上角点一下 Aether 插件图标（或点「重连」）立即唤醒。
            </p>
          </>
        ) : (
          <>
            <div className="chrome-import-dialog__source">
              <ChromeMark size={20} />
              <div className="chrome-import-dialog__source-text">
                <strong className="chrome-import-dialog__status-title">
                  <span className="chrome-import-dialog__dot" aria-hidden="true" />
                  未安装 Chrome 扩展
                </strong>
                <span>装好后这里会自动变绿，以后一键同步不用再配</span>
              </div>
            </div>

            <ol className="chrome-import-dialog__steps">
              <li>
                点右下角 <strong>「打开 Chrome 与文件夹」</strong>，在 Chrome 地址栏按 <code>Ctrl+V</code> 回车（已自动复制 <code>{extUrl}</code>），并开启右上角 <strong>开发者模式</strong>。
              </li>
              <li>
                把已高亮的 <code>chrome-cookie-sync</code> <strong>整个文件夹</strong>直接拖进 Chrome 页面即可（不用点开里面的文件）。
              </li>
            </ol>

            <div className="chrome-import-dialog__setup-actions">
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => void handleCopyExtensionsUrl()}
              >
                复制 {extUrl}
              </button>
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => void handleCopyPath()}
              >
                复制文件夹路径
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
        toast.info(`正在启动 ${browserLabel(status.detectedBrowser)}，启动后将自动连接`)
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
            ? `已同步 ${currentHost} 登录态（${res.imported} 条）`
            : `已同步 ${res.domainsImported} 个站点的登录态`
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
      ? `同步 ${bName} 登录态`
      : diagnosis === 'chrome_not_running'
        ? `${bName} 未运行`
        : diagnosis === 'extension_disabled'
          ? `${bName} 扩展已关闭`
          : diagnosis === 'extension_sleeping'
            ? `等待 ${bName} 扩展重连`
            : '免登录打开常用网站'

  const bannerDesc =
    diagnosis === 'connected'
      ? currentHost
        ? `一键把 ${bName} 的 ${currentHost} 登录状态带入当前页面`
        : `一键把 ${bName} 的登录状态带入内置浏览器`
      : diagnosis === 'chrome_not_running'
        ? `已检测到扩展安装正常，打开 ${bName} 即可同步登录态`
        : diagnosis === 'extension_disabled'
          ? `检测到扩展开关已关闭，在 ${bName} 扩展页开启即可恢复同步`
          : diagnosis === 'extension_sleeping'
            ? `扩展已启用，稍候或点击 ${bName} 扩展图标即可唤醒`
            : '连接一次 Chrome，内置浏览器即可直接免登录'

  const bannerActionLabel =
    quickSyncing
      ? diagnosis === 'chrome_not_running'
        ? '启动中…'
        : '同步中…'
      : diagnosis === 'connected'
        ? currentHost
          ? `同步 ${currentHost}`
          : '一键同步'
        : diagnosis === 'chrome_not_running'
          ? `启动 ${bName}`
          : diagnosis === 'extension_disabled'
            ? '去开启'
            : diagnosis === 'extension_sleeping'
              ? '查看状态'
              : '去连接'

  return (
    <>
      {showBanner ? (
        <div className="browser-chrome-import-banner" role="region" aria-label="Chrome 登录态同步">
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
            aria-label="关闭提示"
            title="关闭"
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
