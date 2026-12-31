import { tMain } from '../i18n'
import type { BrowserWindow, Session, WebContents } from 'electron'
import { randomUUID } from 'node:crypto'

export const WEBVIEW_TOKEN_PARTITION_PREFIX = 'aether-wv-token:'
export const WEBVIEW_BOOTSTRAP_URL_PREFIX = 'about:blank#aether-wv='
const DEFAULT_ATTACH_TIMEOUT_MS = 10000

interface PendingWebviewAdmission {
  tabId: string
  token: string
  session: Session
  partition: string
  resolve: (wc: WebContents) => void
  reject: (error: Error) => void
  cleanup: () => void
  aborted: boolean
}

export interface IssuedWebviewToken {
  token: string
  promise: Promise<WebContents>
  cancel: (reason?: string) => void
}

/**
 * Enforces an explicit main-process allowlist for `<webview>` creation:
 * - Rejects any renderer-initiated `<webview>` lacking a valid one-time token.
 * - Strips attacker-supplied preload/security attributes and enforces sandboxed guest defaults.
 * - Correlates `will-attach-webview` to `did-attach-webview` via a unique bootstrap URL marker
 *   instead of a FIFO queue so rapid mount/unmount races can never shift pairings across tabs.
 */
export class BrowserWebviewGate {
  private readonly allowedByToken = new Map<string, PendingWebviewAdmission>()
  private readonly pendingByBootstrapUrl = new Map<string, PendingWebviewAdmission>()
  private readonly attachedWindows = new WeakSet<BrowserWindow>()

  attachWindow(window: BrowserWindow, onGuestPointerDown: (tabId: string) => void): void {
    if (this.attachedWindows.has(window) || window.isDestroyed()) return
    this.attachedWindows.add(window)

    window.webContents.on('will-attach-webview', (event, webPreferences, params) => {
      const rawPartition = String(params.partition ?? '')
      const match = /^aether-wv-token:([A-Za-z0-9-]+)$/.exec(rawPartition)
      const token = match ? match[1] : null
      const admission = token ? this.allowedByToken.get(token) : undefined
      if (!admission || admission.aborted) {
        event.preventDefault()
        return
      }
      this.allowedByToken.delete(token!)

      // Strip every privileged or security-weakening guest attribute before attachment.
      delete webPreferences.preload
      delete params.disablewebsecurity
      delete params.webpreferences
      delete params.preload

      webPreferences.session = admission.session
      webPreferences.sandbox = true
      webPreferences.contextIsolation = true
      webPreferences.nodeIntegration = false
      webPreferences.nodeIntegrationInSubFrames = false
      webPreferences.webSecurity = true
      webPreferences.allowRunningInsecureContent = false
      webPreferences.webviewTag = false
      webPreferences.plugins = false
      webPreferences.spellcheck = false
      webPreferences.backgroundThrottling = false
      webPreferences.safeDialogs = true

      const bootstrapUrl = `${WEBVIEW_BOOTSTRAP_URL_PREFIX}${admission.token}`
      params.partition = admission.partition
      // Allow `<a target="_blank">` / `window.open()` to reach main-process
      // `setWindowOpenHandler`; native popups are always denied there and routed
      // into controlled in-app tabs instead.
      params.allowpopups = 'true'
      params.src = bootstrapUrl
      this.pendingByBootstrapUrl.set(bootstrapUrl, admission)
    })

    window.webContents.on('did-attach-webview', (_event, guestWc) => {
      setImmediate(() => {
        if (guestWc.isDestroyed()) return
        const currentUrl = guestWc.getURL()
        let admission = this.pendingByBootstrapUrl.get(currentUrl)
        if (admission) {
          this.pendingByBootstrapUrl.delete(currentUrl)
        } else if (this.pendingByBootstrapUrl.size === 1) {
          const [onlyKey, onlyValue] = this.pendingByBootstrapUrl.entries().next().value as [string, PendingWebviewAdmission]
          this.pendingByBootstrapUrl.delete(onlyKey)
          admission = onlyValue
        }
        if (!admission || admission.aborted) {
          if (!guestWc.isDestroyed()) guestWc.close({ waitForBeforeUnload: false })
          return
        }
        admission.cleanup()
        // Default-deny native popups immediately before BrowserService installs
        // its controlled new-tab handler in `observe(entry)`.
        guestWc.setWindowOpenHandler(() => ({ action: 'deny' }))
        guestWc.on('before-mouse-event', (_mouseEvent, mouse) => {
          if (mouse.type === 'mouseDown') onGuestPointerDown(admission.tabId)
        })
        admission.resolve(guestWc)
      })
    })
  }

  issueToken(
    tabId: string,
    browserSession: Session,
    partition: string,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_ATTACH_TIMEOUT_MS
  ): IssuedWebviewToken {
    const token = randomUUID()
    const bootstrapUrl = `${WEBVIEW_BOOTSTRAP_URL_PREFIX}${token}`
    let settled = false
    let resolvePromise!: (wc: WebContents) => void
    let rejectPromise!: (error: Error) => void

    const promise = new Promise<WebContents>((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })
    // Prevent unhandled rejection if canceled before caller awaits.
    void promise.catch(() => undefined)

    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      signal?.removeEventListener('abort', onAbort)
      this.allowedByToken.delete(token)
      this.pendingByBootstrapUrl.delete(bootstrapUrl)
    }

    const admission: PendingWebviewAdmission = {
      tabId,
      token,
      session: browserSession,
      partition,
      resolve: (wc) => {
        if (settled) return
        settled = true
        cleanup()
        resolvePromise(wc)
      },
      reject: (error) => {
        if (settled) return
        settled = true
        admission.aborted = true
        cleanup()
        rejectPromise(error)
      },
      cleanup,
      aborted: false
    }

    const onAbort = (): void => {
      admission.reject(new Error(tMain('browserSvc.tabClosed')))
    }

    if (signal?.aborted) {
      admission.reject(new Error(tMain('browserSvc.tabClosed')))
    } else {
      signal?.addEventListener('abort', onAbort, { once: true })
      this.allowedByToken.set(token, admission)
      timer = setTimeout(() => {
        admission.reject(new Error(tMain('webviewGate.mountTimeout')))
      }, timeoutMs)
    }

    return {
      token,
      promise,
      cancel: (reason?: string) => {
        admission.reject(new Error(reason || tMain('browserSvc.tabClosed')))
      }
    }
  }

  disposeAll(): void {
    const pending = new Set<PendingWebviewAdmission>([
      ...this.allowedByToken.values(),
      ...this.pendingByBootstrapUrl.values()
    ])
    for (const admission of pending) {
      admission.reject(new Error(tMain('browserSvc.disposed')))
    }
    this.allowedByToken.clear()
    this.pendingByBootstrapUrl.clear()
  }
}
