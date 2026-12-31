import { tMain } from './i18n'

export type RendererRecoveryAction = 'ignore' | 'reload' | 'prompt'

const RECOVERABLE_REASONS = new Set([
  'crashed',
  'oom',
  'abnormal-exit',
  'launch-failed',
  'integrity-failure'
])

export interface RendererRecoveryOptions {
  maxAutoReloads?: number
  windowMs?: number
  gpuCooldownMs?: number
}

export interface UnresponsiveRendererTarget {
  isDestroyed(): boolean
  webContents: {
    isDestroyed(): boolean
    forcefullyCrashRenderer(): void
    reload(): void
  }
}

/**
 * A navigation request alone cannot recover a renderer whose event loop is
 * wedged. Terminate that renderer first; the caller reloads after the
 * render-process-gone event has been delivered.
 */
export function forceCrashUnresponsiveRenderer(
  target: UnresponsiveRendererTarget,
  onError?: (error: unknown) => void
): boolean {
  if (target.isDestroyed() || target.webContents.isDestroyed()) return false
  try {
    target.webContents.forcefullyCrashRenderer()
    return true
  } catch (error) {
    onError?.(error)
    return false
  }
}

export function reloadRendererAfterCrash(
  target: UnresponsiveRendererTarget,
  onError?: (error: unknown) => void
): boolean {
  if (target.isDestroyed() || target.webContents.isDestroyed()) return false
  try {
    target.webContents.reload()
    return true
  } catch (error) {
    onError?.(error)
    return false
  }
}

type UnresponsiveRecoveryDialogOptions = {
  type: 'warning'
  title: string
  message: string
  detail: string
  buttons: string[]
  defaultId: number
  cancelId: number
  noLink: boolean
}

export interface UnresponsiveRecoveryDialogCopy {
  title: string
  message: string
  detail: string
  keepWaiting: string
  reload: string
}

/**
 * Keep the unresponsive prompt independent from the hung BrowserWindow. The
 * native dialog must be able to receive a click even while its former owner is
 * not processing renderer input.
 */
export async function showUnresponsiveRecoveryDialog(
  showMessageBox: (options: UnresponsiveRecoveryDialogOptions) => Promise<{ response: number }>,
  onReload: () => void,
  copy?: UnresponsiveRecoveryDialogCopy
): Promise<void> {
  const { response } = await showMessageBox({
    type: 'warning',
    title: copy?.title ?? tMain('unresponsive.title'),
    message: copy?.message ?? tMain('unresponsive.message'),
    detail: copy?.detail ?? tMain('unresponsive.detail'),
    buttons: [copy?.keepWaiting ?? tMain('unresponsive.keepWaiting'), copy?.reload ?? tMain('unresponsive.reload')],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  })
  if (response === 1) onReload()
}

/**
 * Decides whether a crashed renderer should auto-reload or escalate to a native
 * recovery dialog so a frameless window never stays permanently blank/black.
 */
export class RendererRecoveryTracker {
  private readonly maxAutoReloads: number
  private readonly windowMs: number
  private readonly gpuCooldownMs: number
  private crashTimestamps: number[] = []
  private lastGpuRecoveryAt = -Infinity

  constructor(options: RendererRecoveryOptions = {}) {
    this.maxAutoReloads = Math.max(0, options.maxAutoReloads ?? 2)
    this.windowMs = Math.max(1_000, options.windowMs ?? 60_000)
    this.gpuCooldownMs = Math.max(1_000, options.gpuCooldownMs ?? 15_000)
  }

  onRendererGone(reason: string, now = Date.now(), quitting = false): RendererRecoveryAction {
    if (quitting || !RECOVERABLE_REASONS.has(reason)) return 'ignore'
    this.prune(now)
    if (this.crashTimestamps.length < this.maxAutoReloads) {
      this.crashTimestamps.push(now)
      return 'reload'
    }
    return 'prompt'
  }

  shouldRecoverGpu(type: string, reason: string, now = Date.now(), quitting = false): boolean {
    if (quitting || type !== 'GPU' || !RECOVERABLE_REASONS.has(reason)) return false
    if (now - this.lastGpuRecoveryAt < this.gpuCooldownMs) return false
    this.lastGpuRecoveryAt = now
    return true
  }

  reset(): void {
    this.crashTimestamps = []
  }

  recentCrashCount(now = Date.now()): number {
    this.prune(now)
    return this.crashTimestamps.length
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs
    this.crashTimestamps = this.crashTimestamps.filter(ts => ts >= cutoff)
  }
}

export function describeRendererGoneReason(reason: string): string {
  switch (reason) {
    case 'oom':
      return tMain('crashDialog.reason.oom')
    case 'crashed':
      return tMain('crashDialog.reason.crashed')
    case 'abnormal-exit':
      return tMain('crashDialog.reason.abnormalExit')
    case 'launch-failed':
      return tMain('crashDialog.reason.launchFailed')
    case 'integrity-failure':
      return tMain('crashDialog.reason.integrityFailure')
    default:
      return tMain('crashDialog.reason.other', { reason })
  }
}

export interface BroadcastTargetWebContents {
  isDestroyed(): boolean
  isCrashed?: () => boolean
  mainFrame?: { detached?: boolean; isDestroyed?: () => boolean } | null
}

/**
 * After render-process-gone, a BrowserWindow's WebContents can still report
 * isDestroyed() === false while its mainFrame is already disposed. Checking
 * crashed/detached before calling webContents.send prevents Electron from
 * spamming "Render frame was disposed before WebFrameMain could be accessed".
 */
export function canBroadcastToWebContents(wc: BroadcastTargetWebContents): boolean {
  if (wc.isDestroyed() || wc.isCrashed?.()) return false
  try {
    const frame = wc.mainFrame
    if (!frame || frame.detached || frame.isDestroyed?.()) return false
    return true
  } catch {
    return false
  }
}
