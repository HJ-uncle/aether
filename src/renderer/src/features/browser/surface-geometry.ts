import type { WebviewRect } from './webview-host-store'

const GEOMETRY_PROPERTY_RE =
  /^(?:transform|translate|scale|rotate|width|min-width|max-width|height|min-height|max-height|inline-size|block-size|min-inline-size|max-inline-size|min-block-size|max-block-size|flex|flex-basis|flex-grow|flex-shrink|left|right|top|bottom|inset|inset-inline|inset-block|inset-inline-start|inset-inline-end|inset-block-start|inset-block-end|margin(?:-(?:left|right|top|bottom|inline|block|inline-start|inline-end|block-start|block-end))?|padding(?:-(?:left|right|top|bottom|inline|block|inline-start|inline-end|block-start|block-end))?|border(?:-(?:left|right|top|bottom|inline|block)(?:-start|-end)?)?-width|gap|column-gap|row-gap|grid-template-columns|grid-template-rows|zoom|display)$/

const CLIP_ANCESTOR_SELECTORS = ['.browser-view', '.work-task-body'] as const

function isElement(value: unknown): value is Element {
  return typeof value === 'object' && value !== null && (value as { nodeType?: unknown }).nodeType === 1
}

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && typeof (value as { nodeType?: unknown }).nodeType === 'number'
}

export function isGeometryTransitionProperty(propertyName: string): boolean {
  if (!propertyName) return true
  return GEOMETRY_PROPERTY_RE.test(propertyName)
}

/**
 * Returns true when `target` can change `element`'s viewport position or size:
 * `element` itself, any ancestor, or any direct sibling of `element` or its
 * non-body ancestors (e.g. `.work-task-primary` sliding `.work-workspace` or
 * `.work-sidebar` collapsing).
 */
export function isLayoutRelevantTarget(element: HTMLElement, target: EventTarget | null): boolean {
  if (!isElement(target)) return false
  if (target.hasAttribute?.('data-browser-webview-host')) return false
  if (target === element || target.contains(element)) return true
  const parent = target.parentElement
  const doc = element.ownerDocument
  if (!parent || parent === doc?.body || parent === doc?.documentElement) return false
  return parent.contains(element)
}

/**
 * Collects `element`, its ancestors up to `body`, and direct layout siblings
 * (excluding portals directly under `document.body` and the webview host).
 */
export function collectObservedLayoutElements(element: HTMLElement): Element[] {
  const doc = element.ownerDocument
  const observed = new Set<Element>()
  for (let cur: Element | null = element; cur && cur !== doc?.documentElement; cur = cur.parentElement) {
    if (!cur.hasAttribute?.('data-browser-webview-host')) {
      observed.add(cur)
    }
    const parent = cur.parentElement
    if (parent && parent !== doc?.body && parent !== doc?.documentElement) {
      for (const sibling of Array.from(parent.children)) {
        if (!sibling.hasAttribute?.('data-browser-webview-host')) {
          observed.add(sibling)
        }
      }
    }
  }
  return [...observed]
}

export function measureBrowserSurfaceBounds(element: HTMLElement, win: Window = window): WebviewRect {
  const rect = element.getBoundingClientRect()
  let left = Math.max(0, rect.left)
  let top = Math.max(0, rect.top)
  let right = Math.min(win.innerWidth, rect.right)
  let bottom = Math.min(win.innerHeight, rect.bottom)

  for (const selector of CLIP_ANCESTOR_SELECTORS) {
    const clip = element.closest(selector)?.getBoundingClientRect()
    if (!clip) continue
    left = Math.max(left, clip.left)
    top = Math.max(top, clip.top)
    right = Math.min(right, clip.right)
    bottom = Math.min(bottom, clip.bottom)
  }

  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top)
  }
}

function isTrackableAnimation(animation: Animation): boolean {
  if (animation.playState !== 'running') return false
  const timing = animation.effect?.getComputedTiming?.()
  if (timing && timing.iterations === Infinity) return false
  const transitionProperty = (animation as { transitionProperty?: unknown }).transitionProperty
  if (typeof transitionProperty === 'string') {
    return isGeometryTransitionProperty(transitionProperty)
  }
  return true
}

export interface SurfaceGeometryObserver {
  schedule: () => void
  dispose: () => void
}

export interface ObserveSurfaceGeometryOptions {
  window?: Window
  ResizeObserver?: typeof ResizeObserver
}

/**
 * Tracks all size and viewport-position changes affecting a `.browser-surface`
 * slot, including sibling flex transitions (where the slot keeps constant size
 * while sliding horizontally) and ancestor `translate`/`transform` animations.
 */
export function observeSurfaceGeometry(
  element: HTMLElement,
  onMeasure: () => void,
  options?: ObserveSurfaceGeometryOptions
): SurfaceGeometryObserver {
  const doc = element.ownerDocument
  const win = options?.window ?? doc?.defaultView ?? window
  const ResizeObserverCtor =
    options?.ResizeObserver ?? (win as Window & typeof globalThis).ResizeObserver ?? globalThis.ResizeObserver

  let frame = 0
  let disposed = false
  const runningAnimations = new Set<Animation>()
  const runningTransitions = new Map<Element, Map<string, number>>()
  const runningCssAnimations = new Map<Element, Set<string>>()

  const hasActiveMotions = (): boolean =>
    runningAnimations.size > 0 || runningTransitions.size > 0 || runningCssAnimations.size > 0

  const pruneInactiveMotions = (): void => {
    for (const animation of [...runningAnimations]) {
      if (animation.playState !== 'running') runningAnimations.delete(animation)
    }
    for (const [target, props] of [...runningTransitions]) {
      if (!target.isConnected) {
        runningTransitions.delete(target)
        continue
      }
      if (typeof target.getAnimations === 'function') {
        const activeProps = new Set<string>()
        for (const animation of target.getAnimations()) {
          if (animation.playState !== 'running') continue
          const transitionProperty = (animation as { transitionProperty?: unknown }).transitionProperty
          if (typeof transitionProperty === 'string') activeProps.add(transitionProperty)
        }
        for (const [prop, idleFrames] of [...props]) {
          if (activeProps.has(prop)) {
            props.set(prop, 0)
          } else if (idleFrames + 1 >= 2) {
            props.delete(prop)
          } else {
            props.set(prop, idleFrames + 1)
          }
        }
        if (props.size === 0) runningTransitions.delete(target)
      }
    }
    for (const [target] of [...runningCssAnimations]) {
      if (!target.isConnected) runningCssAnimations.delete(target)
    }
  }

  const runFrame = (): void => {
    frame = 0
    if (disposed) return
    pruneInactiveMotions()
    onMeasure()
    if (hasActiveMotions() && !disposed) {
      frame = win.requestAnimationFrame(runFrame)
    }
  }

  const schedule = (): void => {
    if (disposed || frame) return
    frame = win.requestAnimationFrame(runFrame)
  }

  const trackAnimationsOn = (target: Element): boolean => {
    if (typeof target.getAnimations !== 'function') return false
    let found = false
    for (const animation of target.getAnimations()) {
      if (!isTrackableAnimation(animation)) continue
      found = true
      if (runningAnimations.has(animation)) continue
      runningAnimations.add(animation)
      const onSettled = (): void => {
        runningAnimations.delete(animation)
        schedule()
      }
      if (animation.finished && typeof animation.finished.then === 'function') {
        void animation.finished.then(onSettled, onSettled)
      }
    }
    return found
  }

  const onTransitionStart = (event: Event): void => {
    const target = event.target
    if (!isLayoutRelevantTarget(element, target)) return
    const propertyName = (event as TransitionEvent).propertyName ?? ''
    if (!isGeometryTransitionProperty(propertyName)) return
    const targetEl = target as Element
    let props = runningTransitions.get(targetEl)
    if (!props) {
      props = new Map()
      runningTransitions.set(targetEl, props)
    }
    props.set(propertyName, 0)
    trackAnimationsOn(targetEl)
    schedule()
  }

  const onTransitionEnd = (event: Event): void => {
    const target = event.target
    if (!isLayoutRelevantTarget(element, target)) return
    const targetEl = target as Element
    const propertyName = (event as TransitionEvent).propertyName ?? ''
    const props = runningTransitions.get(targetEl)
    if (props) {
      if (propertyName) props.delete(propertyName)
      else props.clear()
      if (props.size === 0) runningTransitions.delete(targetEl)
    }
    schedule()
  }

  const onAnimationStart = (event: Event): void => {
    const target = event.target
    if (!isLayoutRelevantTarget(element, target)) return
    const targetEl = target as Element
    if (typeof targetEl.getAnimations === 'function') {
      if (trackAnimationsOn(targetEl)) schedule()
      return
    }
    const animationName = (event as AnimationEvent).animationName ?? ''
    let names = runningCssAnimations.get(targetEl)
    if (!names) {
      names = new Set()
      runningCssAnimations.set(targetEl, names)
    }
    names.add(animationName)
    schedule()
  }

  const onAnimationEnd = (event: Event): void => {
    const target = event.target
    if (!isLayoutRelevantTarget(element, target)) return
    const targetEl = target as Element
    const animationName = (event as AnimationEvent).animationName ?? ''
    const names = runningCssAnimations.get(targetEl)
    if (names) {
      if (animationName) names.delete(animationName)
      else names.clear()
      if (names.size === 0) runningCssAnimations.delete(targetEl)
    }
    schedule()
  }

  const onScroll = (event: Event): void => {
    const target = event.target
    if (target === doc || target === win || (isNode(target) && target.contains(element))) {
      schedule()
    }
  }

  const resize = ResizeObserverCtor ? new ResizeObserverCtor(schedule) : null
  let hasInitialRunningAnimation = false
  for (const node of collectObservedLayoutElements(element)) {
    resize?.observe(node)
    if (trackAnimationsOn(node)) hasInitialRunningAnimation = true
  }

  win.addEventListener('resize', schedule)
  doc?.addEventListener('scroll', onScroll, true)
  doc?.addEventListener('visibilitychange', schedule)
  doc?.addEventListener('transitionrun', onTransitionStart, true)
  doc?.addEventListener('transitionstart', onTransitionStart, true)
  doc?.addEventListener('transitionend', onTransitionEnd, true)
  doc?.addEventListener('transitioncancel', onTransitionEnd, true)
  doc?.addEventListener('animationstart', onAnimationStart, true)
  doc?.addEventListener('animationend', onAnimationEnd, true)
  doc?.addEventListener('animationcancel', onAnimationEnd, true)

  if (hasInitialRunningAnimation) schedule()

  return {
    schedule,
    dispose: () => {
      disposed = true
      if (frame) {
        win.cancelAnimationFrame(frame)
        frame = 0
      }
      resize?.disconnect()
      win.removeEventListener('resize', schedule)
      doc?.removeEventListener('scroll', onScroll, true)
      doc?.removeEventListener('visibilitychange', schedule)
      doc?.removeEventListener('transitionrun', onTransitionStart, true)
      doc?.removeEventListener('transitionstart', onTransitionStart, true)
      doc?.removeEventListener('transitionend', onTransitionEnd, true)
      doc?.removeEventListener('transitioncancel', onTransitionEnd, true)
      doc?.removeEventListener('animationstart', onAnimationStart, true)
      doc?.removeEventListener('animationend', onAnimationEnd, true)
      doc?.removeEventListener('animationcancel', onAnimationEnd, true)
      runningAnimations.clear()
      runningTransitions.clear()
      runningCssAnimations.clear()
    }
  }
}
