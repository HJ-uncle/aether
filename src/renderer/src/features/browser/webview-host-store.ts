import type { BrowserViewport } from '@shared/browser'

export interface WebviewRect {
  x: number
  y: number
  width: number
  height: number
}

export interface WebviewSlotLayout {
  bounds: WebviewRect
  viewport: BrowserViewport | null
  hostZoom: number
  visible: boolean
  borderRadius: string
}

export interface MountedWebviewEntry {
  tabId: string
  attachToken: string
}

export interface ResolvedWebviewPresentation {
  mode: 'visible' | 'paint-lease' | 'hidden'
  rect: WebviewRect
  borderRadius: string
}

const DEFAULT_FALLBACK_RECT: WebviewRect = { x: 0, y: 0, width: 800, height: 600 }

/**
 * Projects a browser slot CSS rectangle into the exact `<webview>` CSS box.
 * When device emulation is active inside a zoomed host (`hostZoom !== 1`),
 * compute scale in physical DIP space (`slot * hostZoom`) and divide back by
 * `hostZoom` so the guest viewport and CDP click coordinates stay 1:1 aligned.
 */
export function projectWebviewBox(
  surfaceBounds: WebviewRect,
  viewport: BrowserViewport | null | undefined,
  hostZoom = 1
): WebviewRect {
  const x = Math.round(surfaceBounds.x)
  const y = Math.round(surfaceBounds.y)
  const width = Math.max(0, Math.round(surfaceBounds.width))
  const height = Math.max(0, Math.round(surfaceBounds.height))
  if (!viewport || width <= 0 || height <= 0) {
    return { x, y, width, height }
  }
  const zoom = Number.isFinite(hostZoom) && hostZoom > 0 ? hostZoom : 1
  const dipW = width * zoom
  const dipH = height * zoom
  const scale = Math.min(1, dipW / viewport.width, dipH / viewport.height)
  const cssW = Math.max(1, Math.round((viewport.width * scale) / zoom))
  const cssH = Math.max(1, Math.round((viewport.height * scale) / zoom))
  return {
    x: x + Math.round((width - cssW) / 2),
    y,
    width: cssW,
    height: cssH
  }
}

export function resolveWebviewPresentation(
  slot: WebviewSlotLayout | undefined,
  lastSizedRect: WebviewRect | undefined,
  hasPaintLease: boolean
): ResolvedWebviewPresentation {
  if (slot && slot.visible && slot.bounds.width > 0 && slot.bounds.height > 0) {
    return {
      mode: 'visible',
      rect: projectWebviewBox(slot.bounds, slot.viewport, slot.hostZoom),
      borderRadius: slot.borderRadius
    }
  }
  const fallback =
    slot && slot.bounds.width > 0 && slot.bounds.height > 0
      ? projectWebviewBox(slot.bounds, slot.viewport, slot.hostZoom)
      : lastSizedRect && lastSizedRect.width > 0 && lastSizedRect.height > 0
        ? lastSizedRect
        : DEFAULT_FALLBACK_RECT
  if (hasPaintLease) {
    return {
      mode: 'paint-lease',
      rect: { x: 0, y: 0, width: fallback.width, height: fallback.height },
      borderRadius: '0px'
    }
  }
  return {
    mode: 'hidden',
    rect: fallback,
    borderRadius: slot?.borderRadius ?? '0px'
  }
}

const mounted = new Map<string, MountedWebviewEntry>()
const slots = new Map<string, WebviewSlotLayout>()
const lastSizedRects = new Map<string, WebviewRect>()
const paintLeases = new Map<string, Set<string>>()
const pendingFocusTabs = new Set<string>()
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of listeners) listener()
}

export function subscribeWebviewHost(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function mountWebviewEntry(tabId: string, attachToken: string): void {
  mounted.set(tabId, { tabId, attachToken })
  notify()
}

export function unmountWebviewEntry(tabId: string): void {
  pendingFocusTabs.delete(tabId)
  const changed = mounted.delete(tabId) || slots.delete(tabId) || lastSizedRects.delete(tabId) || paintLeases.delete(tabId)
  if (changed) notify()
}

export function requestWebviewFocus(tabId: string): void {
  pendingFocusTabs.add(tabId)
  notify()
}

export function consumeWebviewFocusRequest(tabId: string): boolean {
  return pendingFocusTabs.delete(tabId)
}

export function setWebviewSlotLayout(tabId: string, layout: WebviewSlotLayout | null): void {
  if (!layout) {
    if (slots.delete(tabId)) notify()
    return
  }
  slots.set(tabId, layout)
  if (layout.bounds.width > 0 && layout.bounds.height > 0) {
    lastSizedRects.set(tabId, projectWebviewBox(layout.bounds, layout.viewport, layout.hostZoom))
  }
  notify()
}

export function setWebviewPaintLease(tabId: string, requestId: string, active: boolean): void {
  let set = paintLeases.get(tabId)
  if (active) {
    if (!set) {
      set = new Set()
      paintLeases.set(tabId, set)
    }
    set.add(requestId)
    notify()
    return
  }
  if (!set) return
  if (set.delete(requestId)) {
    if (set.size === 0) paintLeases.delete(tabId)
    notify()
  }
}

export function getMountedWebviewEntries(): MountedWebviewEntry[] {
  return [...mounted.values()]
}

export function getWebviewPresentation(tabId: string): ResolvedWebviewPresentation {
  const leases = paintLeases.get(tabId)
  return resolveWebviewPresentation(slots.get(tabId), lastSizedRects.get(tabId), Boolean(leases && leases.size > 0))
}

let bridgeWired = false
const leaseFrames = new Map<string, number>()

function dispatchGuestPointerDismiss(): void {
  const target = document.body
  if (!target) return
  target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
  target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
}

/**
 * Wires the singleton IPC event bridge before `activateSurface()` runs so
 * restored-tab `mount-webview` events emitted on startup or dev reload are
 * captured even before `<BrowserWebviewHost />` completes its first React mount.
 */
export function ensureWebviewHostBridge(): void {
  if (bridgeWired || typeof window === 'undefined' || !window.aether?.browser?.onEvent) return
  bridgeWired = true
  window.aether.browser.onEvent((event) => {
    if (event.type === 'mount-webview') {
      mountWebviewEntry(event.tabId, event.attachToken)
      return
    }
    if (event.type === 'unmount-webview' || event.type === 'closed') {
      unmountWebviewEntry(event.tabId)
      return
    }
    if (event.type === 'paint-lease') {
      const key = `${event.tabId}:${event.requestId}`
      const existingFrame = leaseFrames.get(key)
      if (existingFrame !== undefined) {
        cancelAnimationFrame(existingFrame)
        leaseFrames.delete(key)
      }
      setWebviewPaintLease(event.tabId, event.requestId, event.active)
      if (event.active) {
        const f1 = requestAnimationFrame(() => {
          const f2 = requestAnimationFrame(() => {
            leaseFrames.delete(key)
            void window.aether?.browser?.confirmPaintLease(event.tabId, event.requestId).catch(() => undefined)
          })
          leaseFrames.set(key, f2)
        })
        leaseFrames.set(key, f1)
      }
      return
    }
    if (event.type === 'reveal') {
      requestWebviewFocus(event.tabId)
      return
    }
    if (event.type === 'guest-pointer-down') {
      dispatchGuestPointerDismiss()
    }
  })
}

export function resetWebviewHostStoreForTests(): void {
  mounted.clear()
  slots.clear()
  lastSizedRects.clear()
  paintLeases.clear()
  pendingFocusTabs.clear()
  for (const frame of leaseFrames.values()) cancelAnimationFrame(frame)
  leaseFrames.clear()
  notify()
}
