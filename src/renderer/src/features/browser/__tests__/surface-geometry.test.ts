import { describe, expect, it, vi } from 'vitest'
import {
  collectObservedLayoutElements,
  isGeometryTransitionProperty,
  isLayoutRelevantTarget,
  measureBrowserSurfaceBounds,
  observeSurfaceGeometry
} from '../surface-geometry'

interface Rect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
  x: number
  y: number
}

function makeRect(left: number, top: number, width: number, height: number): Rect {
  return { left, top, right: left + width, bottom: top + height, width, height, x: left, y: top }
}

type Listener = (event: Event) => void

class FakeEventTarget {
  private readonly listeners = new Map<string, Set<Listener>>()

  addEventListener(type: string, listener: Listener): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener)
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const set = this.listeners.get(type)
    if (!set) return
    for (const listener of [...set]) {
      listener({ type, ...event } as unknown as Event)
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0
  }
}

class FakeElement extends FakeEventTarget {
  readonly nodeType = 1
  parentElement: FakeElement | null = null
  children: FakeElement[] = []
  isConnected = true
  private readonly classes: Set<string>
  private readonly attrs: Set<string>
  private rect: Rect
  private animations: Animation[] = []
  ownerDocument: FakeDocument

  constructor(
    ownerDocument: FakeDocument,
    options: { classes?: string[]; attrs?: string[]; rect?: Rect } = {}
  ) {
    super()
    this.ownerDocument = ownerDocument
    this.classes = new Set(options.classes ?? [])
    this.attrs = new Set(options.attrs ?? [])
    this.rect = options.rect ?? makeRect(0, 0, 0, 0)
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this
    this.children.push(child)
    return child
  }

  setRect(rect: Rect): void {
    this.rect = rect
  }

  getBoundingClientRect(): DOMRect {
    return this.rect as unknown as DOMRect
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name)
  }

  contains(other: unknown): boolean {
    let cur = other as FakeElement | null
    while (cur) {
      if (cur === this) return true
      cur = cur.parentElement
    }
    return false
  }

  closest(selector: string): FakeElement | null {
    const className = selector.startsWith('.') ? selector.slice(1) : selector
    let cur: FakeElement | null = this
    while (cur) {
      if (cur.classes.has(className)) return cur
      cur = cur.parentElement
    }
    return null
  }

  setAnimations(animations: Animation[]): void {
    this.animations = animations
  }

  getAnimations(): Animation[] {
    return this.animations
  }
}

class FakeDocument extends FakeEventTarget {
  readonly nodeType = 9
  readonly documentElement: FakeElement
  readonly body: FakeElement
  defaultView: FakeWindow

  constructor(win: FakeWindow) {
    super()
    this.defaultView = win
    this.documentElement = new FakeElement(this)
    this.body = new FakeElement(this)
    this.documentElement.appendChild(this.body)
  }

  contains(other: unknown): boolean {
    return this.documentElement.contains(other)
  }
}

class FakeWindow extends FakeEventTarget {
  innerWidth = 1600
  innerHeight = 987
  private nextFrameId = 1
  private readonly frames = new Map<number, FrameRequestCallback>()

  requestAnimationFrame(cb: FrameRequestCallback): number {
    const id = this.nextFrameId++
    this.frames.set(id, cb)
    return id
  }

  cancelAnimationFrame(id: number): void {
    this.frames.delete(id)
  }

  flushFrame(time = 16): number {
    const pending = [...this.frames.entries()]
    this.frames.clear()
    for (const [, cb] of pending) cb(time)
    return pending.length
  }

  get pendingFrameCount(): number {
    return this.frames.size
  }
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = []
  readonly observed = new Set<Element>()
  disconnected = false
  private readonly callback: ResizeObserverCallback

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    FakeResizeObserver.instances.push(this)
  }

  observe(target: Element): void {
    this.observed.add(target)
  }

  unobserve(target: Element): void {
    this.observed.delete(target)
  }

  disconnect(): void {
    this.disconnected = true
    this.observed.clear()
  }

  trigger(target: Element): void {
    if (this.disconnected || !this.observed.has(target)) return
    this.callback([{ target } as ResizeObserverEntry], this as unknown as ResizeObserver)
  }
}

function createWorkLayoutFixture() {
  FakeResizeObserver.instances = []
  const win = new FakeWindow()
  const doc = new FakeDocument(win)

  const root = doc.body.appendChild(new FakeElement(doc, { rect: makeRect(0, 0, 1600, 987) }))
  const toastPortal = doc.body.appendChild(new FakeElement(doc, { classes: ['toast-host'] }))
  const toastItem = toastPortal.appendChild(new FakeElement(doc, { classes: ['toast-host__item'] }))

  const workbench = root.appendChild(new FakeElement(doc, { classes: ['workbench'], rect: makeRect(0, 0, 1600, 987) }))
  const webviewHost = workbench.appendChild(
    new FakeElement(doc, { classes: ['browser-webview-host'], attrs: ['data-browser-webview-host'] })
  )
  const workView = workbench.appendChild(new FakeElement(doc, { classes: ['work-view'], rect: makeRect(0, 0, 1600, 987) }))
  const sidebar = workView.appendChild(new FakeElement(doc, { classes: ['work-sidebar'], rect: makeRect(0, 0, 0, 987) }))
  const workMain = workView.appendChild(new FakeElement(doc, { classes: ['work-main'], rect: makeRect(0, 0, 1600, 987) }))
  const taskBody = workMain.appendChild(
    new FakeElement(doc, { classes: ['work-task-body'], rect: makeRect(0, 0, 1600, 987) })
  )
  const taskPrimary = taskBody.appendChild(
    new FakeElement(doc, { classes: ['work-task-primary'], rect: makeRect(0, 0, 1435, 987) })
  )
  const conversation = taskPrimary.appendChild(new FakeElement(doc, { classes: ['work-conversation'] }))
  const messageHoverBtn = conversation.appendChild(new FakeElement(doc, { classes: ['message__actions'] }))

  const workspace = taskBody.appendChild(
    new FakeElement(doc, { classes: ['work-workspace'], rect: makeRect(1435, 0, 760, 987) })
  )
  const browserView = workspace.appendChild(
    new FakeElement(doc, { classes: ['browser-view'], rect: makeRect(1435, 36, 760, 951) })
  )
  const browserSurface = browserView.appendChild(
    new FakeElement(doc, { classes: ['browser-surface'], rect: makeRect(1435, 64, 760, 896) })
  )

  return {
    win,
    doc,
    toastPortal,
    toastItem,
    webviewHost,
    sidebar,
    taskBody,
    taskPrimary,
    conversation,
    messageHoverBtn,
    workspace,
    browserView,
    browserSurface
  }
}

function createFakeAnimation(options: {
  playState?: AnimationPlayState
  transitionProperty?: string
  iterations?: number
}) {
  let resolveFinished!: () => void
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve
  })
  const anim = {
    playState: options.playState ?? 'running',
    ...(options.transitionProperty !== undefined ? { transitionProperty: options.transitionProperty } : {}),
    effect: {
      getComputedTiming: () => ({ iterations: options.iterations ?? 1 })
    },
    finished
  }
  return {
    animation: anim as unknown as Animation,
    finish: () => {
      anim.playState = 'finished'
      resolveFinished()
    }
  }
}

describe('surface-geometry', () => {
  it('syncs bounds when a sibling resizes and shifts the surface without changing surface width or height', () => {
    const fixture = createWorkLayoutFixture()
    const observedRects: Array<{ x: number; width: number }> = []
    const measure = (): void => {
      const rect = measureBrowserSurfaceBounds(
        fixture.browserSurface as unknown as HTMLElement,
        fixture.win as unknown as Window
      )
      observedRects.push({ x: rect.x, width: rect.width })
    }

    const observer = observeSurfaceGeometry(fixture.browserSurface as unknown as HTMLElement, measure, {
      window: fixture.win as unknown as Window,
      ResizeObserver: FakeResizeObserver as unknown as typeof ResizeObserver
    })

    // Initial mid-slide measurement: workspace has final 760px width, pushed right to x=1435 -> clipped to 165px
    measure()
    expect(observedRects).toEqual([{ x: 1435, width: 165 }])

    // `.work-task-primary` shrinks to 840px while `.browser-surface` keeps the exact same 760x896 size
    fixture.taskPrimary.setRect(makeRect(0, 0, 840, 987))
    fixture.workspace.setRect(makeRect(840, 0, 760, 987))
    fixture.browserView.setRect(makeRect(840, 36, 760, 951))
    fixture.browserSurface.setRect(makeRect(840, 64, 760, 896))

    const ro = FakeResizeObserver.instances[0]
    expect(ro.observed.has(fixture.taskPrimary as unknown as Element)).toBe(true)
    ro.trigger(fixture.taskPrimary as unknown as Element)

    expect(fixture.win.flushFrame()).toBe(1)
    expect(observedRects).toEqual([
      { x: 1435, width: 165 },
      { x: 840, width: 760 }
    ])
    // Idle after settling: no stray RAF loop
    expect(fixture.win.pendingFrameCount).toBe(0)

    observer.dispose()
  })

  it('tracks in-flight transitions already running at mount (mid-transition mount) and stops when settled', async () => {
    const fixture = createWorkLayoutFixture()
    const slide = createFakeAnimation({ transitionProperty: 'translate', playState: 'running' })
    fixture.workspace.setAnimations([slide.animation])

    const measure = vi.fn()
    const observer = observeSurfaceGeometry(fixture.browserSurface as unknown as HTMLElement, measure, {
      window: fixture.win as unknown as Window,
      ResizeObserver: FakeResizeObserver as unknown as typeof ResizeObserver
    })

    // Mount immediately schedules RAF while the existing transition is running
    expect(fixture.win.pendingFrameCount).toBe(1)
    fixture.win.flushFrame(16)
    expect(measure).toHaveBeenCalledTimes(1)
    expect(fixture.win.pendingFrameCount).toBe(1)

    fixture.win.flushFrame(32)
    expect(measure).toHaveBeenCalledTimes(2)
    expect(fixture.win.pendingFrameCount).toBe(1)

    // Transition completes -> final settled measurement runs, then RAF loop stops
    slide.finish()
    await Promise.resolve()
    fixture.win.flushFrame(48)
    expect(measure).toHaveBeenCalledTimes(3)
    expect(fixture.win.pendingFrameCount).toBe(0)

    observer.dispose()
  })

  it('tracks post-mount geometry transitions on layout siblings and ignores non-layout or unrelated transitions', () => {
    const fixture = createWorkLayoutFixture()
    const measure = vi.fn()
    const observer = observeSurfaceGeometry(fixture.browserSurface as unknown as HTMLElement, measure, {
      window: fixture.win as unknown as Window,
      ResizeObserver: FakeResizeObserver as unknown as typeof ResizeObserver
    })

    // Unrelated descendant hover transition inside conversation -> ignored
    fixture.doc.dispatch('transitionrun', { target: fixture.messageHoverBtn, propertyName: 'translate' })
    expect(fixture.win.pendingFrameCount).toBe(0)

    // Portal outside app root -> ignored
    fixture.doc.dispatch('transitionrun', { target: fixture.toastItem, propertyName: 'translate' })
    expect(fixture.win.pendingFrameCount).toBe(0)

    // Non-geometry property on relevant ancestor -> ignored
    fixture.doc.dispatch('transitionrun', { target: fixture.workspace, propertyName: 'opacity' })
    expect(fixture.win.pendingFrameCount).toBe(0)

    // Infinite animation (e.g. spinner) on a relevant node -> ignored
    const spinner = createFakeAnimation({ iterations: Infinity, playState: 'running' })
    fixture.workspace.setAnimations([spinner.animation])
    fixture.doc.dispatch('animationstart', { target: fixture.workspace, animationName: 'spin' })
    expect(fixture.win.pendingFrameCount).toBe(0)

    // Relevant layout sibling transition (sidebar width) -> tracks per frame until transitionend
    const sidebarAnim = createFakeAnimation({ transitionProperty: 'width', playState: 'running' })
    fixture.sidebar.setAnimations([sidebarAnim.animation])
    fixture.doc.dispatch('transitionrun', { target: fixture.sidebar, propertyName: 'width' })
    expect(fixture.win.pendingFrameCount).toBe(1)

    fixture.win.flushFrame(16)
    expect(measure).toHaveBeenCalledTimes(1)
    expect(fixture.win.pendingFrameCount).toBe(1)

    sidebarAnim.finish()
    fixture.doc.dispatch('transitionend', { target: fixture.sidebar, propertyName: 'width' })
    fixture.win.flushFrame(32)
    expect(measure).toHaveBeenCalledTimes(2)
    expect(fixture.win.pendingFrameCount).toBe(0)

    observer.dispose()
  })

  it('filters scroll events to ancestors and excludes body portals and webview host from layout observation', () => {
    const fixture = createWorkLayoutFixture()
    const observed = collectObservedLayoutElements(fixture.browserSurface as unknown as HTMLElement)

    expect(observed).toContain(fixture.browserSurface as unknown as Element)
    expect(observed).toContain(fixture.taskPrimary as unknown as Element)
    expect(observed).toContain(fixture.sidebar as unknown as Element)
    expect(observed).not.toContain(fixture.toastPortal as unknown as Element)
    expect(observed).not.toContain(fixture.webviewHost as unknown as Element)

    expect(
      isLayoutRelevantTarget(
        fixture.browserSurface as unknown as HTMLElement,
        fixture.webviewHost as unknown as EventTarget
      )
    ).toBe(false)
    expect(isGeometryTransitionProperty('flex-shrink')).toBe(true)
    expect(isGeometryTransitionProperty('translate')).toBe(true)
    expect(isGeometryTransitionProperty('background-color')).toBe(false)

    const measure = vi.fn()
    const observer = observeSurfaceGeometry(fixture.browserSurface as unknown as HTMLElement, measure, {
      window: fixture.win as unknown as Window,
      ResizeObserver: FakeResizeObserver as unknown as typeof ResizeObserver
    })

    // Scrolling the conversation pane does not move `.browser-surface`
    fixture.doc.dispatch('scroll', { target: fixture.conversation })
    expect(fixture.win.pendingFrameCount).toBe(0)

    // Scrolling an ancestor schedules a measurement
    fixture.doc.dispatch('scroll', { target: fixture.workspace })
    expect(fixture.win.pendingFrameCount).toBe(1)
    fixture.win.flushFrame()
    expect(measure).toHaveBeenCalledTimes(1)

    // Dispose cleans up all listeners and pending frames
    observer.schedule()
    expect(fixture.win.pendingFrameCount).toBe(1)
    observer.dispose()
    expect(fixture.win.pendingFrameCount).toBe(0)
    expect(FakeResizeObserver.instances[0].disconnected).toBe(true)
    expect(fixture.doc.listenerCount('transitionrun')).toBe(0)
    expect(fixture.doc.listenerCount('scroll')).toBe(0)
  })
})
