/**
 * 全局单例轻提示宿主（TooltipHost）
 *
 * 通过单组 document 级事件委派统一渲染所有轻提示：
 * - 优先读取 `data-tooltip`（可选 `data-tooltip-placement`、`data-tooltip-shortcut`）；
 * - 自动平滑接管存量原生 HTML `title` 属性（悬停期间临时抑制，离开无损恢复），全站立刻统一磨砂主题；
 * - 首次悬停 400ms 防误触，连续划过相邻控件 0ms 即时切换（Warmup），点击/滚动/展开浮层立即打断；
 * - 自动跳过 Monaco、xterm、以及已有 `useHoverDetail` 富内容悬停卡的区域。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import {
  computeTooltipPosition,
  parseTooltipPlacement,
  shouldIgnoreTitleTag,
  TitleSuppressionController,
  TOOLTIP_EXCLUDED_ANCESTOR_SELECTOR,
  TOOLTIP_OPEN_DELAY_MS,
  TOOLTIP_WARMUP_WINDOW_MS,
  type TooltipPlacement,
  type TooltipPosition
} from './tooltip-model'
import './tooltip.css'

interface TooltipTarget {
  anchor: HTMLElement
  text: string
  shortcut: string | null
  placement: TooltipPlacement
  source: 'data' | 'title'
}

interface ActiveTooltip {
  anchor: HTMLElement
  text: string
  shortcut: string | null
  placement: TooltipPlacement
  source: 'data' | 'title'
}

function isAnchorExpandedOrHidden(anchor: HTMLElement): boolean {
  if (!anchor.isConnected) return true
  if (anchor.closest('[hidden], [inert], [aria-hidden="true"]')) return true
  if (anchor.getAttribute('aria-expanded') === 'true') return true
  if (anchor.closest('[data-popover-open="true"]')) return true
  if (!anchor.getClientRects().length) return true
  if (getComputedStyle(anchor).visibility === 'hidden') return true
  return false
}

function toElement(node: EventTarget | null): HTMLElement | null {
  let current: Node | null = node instanceof Node ? node : null
  while (current) {
    if (current instanceof HTMLElement) return current
    current = current.parentElement ?? current.parentNode
  }
  return null
}

function findTooltipTarget(
  start: HTMLElement | null,
  readTitle: (el: HTMLElement) => string | null
): TooltipTarget | null {
  if (!start || !start.isConnected) return null
  if (start.closest(TOOLTIP_EXCLUDED_ANCESTOR_SELECTOR)) return null

  for (let el: HTMLElement | null = start; el && el !== document.documentElement; el = el.parentElement) {
    if (el.hasAttribute('data-hover-detail-trigger')) return null

    const dataText = el.getAttribute('data-tooltip')?.trim()
    if (dataText) {
      if (isAnchorExpandedOrHidden(el)) return null
      const shortcut = el.getAttribute('data-tooltip-shortcut')?.trim() || null
      const placement = parseTooltipPlacement(el.getAttribute('data-tooltip-placement'))
      return { anchor: el, text: dataText, shortcut, placement, source: 'data' }
    }

    if (!shouldIgnoreTitleTag(el.tagName)) {
      const titleText = readTitle(el)?.trim()
      if (titleText) {
        if (isAnchorExpandedOrHidden(el)) return null
        const shortcut = el.getAttribute('data-tooltip-shortcut')?.trim() || null
        const placement = parseTooltipPlacement(el.getAttribute('data-tooltip-placement'))
        return { anchor: el, text: titleText, shortcut, placement, source: 'title' }
      }
    }
  }
  return null
}

function attachDescribedBy(el: HTMLElement, tooltipId: string): () => void {
  const previous = el.getAttribute('aria-describedby')
  const tokens = previous ? previous.split(/\s+/).filter(Boolean) : []
  if (tokens.includes(tooltipId)) return () => {}
  el.setAttribute('aria-describedby', [...tokens, tooltipId].join(' '))
  return () => {
    if (!el.isConnected) return
    const current = el.getAttribute('aria-describedby')
    if (!current) return
    const next = current.split(/\s+/).filter(token => token && token !== tooltipId)
    if (next.length) el.setAttribute('aria-describedby', next.join(' '))
    else el.removeAttribute('aria-describedby')
  }
}

export function TooltipHost(): JSX.Element | null {
  const tooltipId = useId()
  const [active, setActive] = useState<ActiveTooltip | null>(null)
  const [position, setPosition] = useState<TooltipPosition | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const activeRef = useRef<ActiveTooltip | null>(null)
  activeRef.current = active

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return

    let openTimer: number | null = null
    let warmupUntil = 0
    let pendingTarget: TooltipTarget | null = null
    let suppressedAnchor: HTMLElement | null = null
    let pointerDownRecent = false
    let pointerDownResetTimer: number | null = null

    const clearOpenTimer = (): void => {
      if (openTimer !== null) {
        window.clearTimeout(openTimer)
        openTimer = null
      }
    }

    const showTarget = (target: TooltipTarget): void => {
      clearOpenTimer()
      pendingTarget = null
      if (isAnchorExpandedOrHidden(target.anchor)) {
        setActive(null)
        setPosition(null)
        return
      }
      setActive(prev => {
        if (
          prev &&
          prev.anchor === target.anchor &&
          prev.text === target.text &&
          prev.shortcut === target.shortcut &&
          prev.placement === target.placement
        ) {
          return prev
        }
        return {
          anchor: target.anchor,
          text: target.text,
          shortcut: target.shortcut,
          placement: target.placement,
          source: target.source
        }
      })
    }

    const hideTooltip = (preserveWarmup: boolean): void => {
      clearOpenTimer()
      pendingTarget = null
      if (activeRef.current) {
        warmupUntil = preserveWarmup ? Date.now() + TOOLTIP_WARMUP_WINDOW_MS : 0
        setActive(null)
        setPosition(null)
      } else if (!preserveWarmup) {
        warmupUntil = 0
      }
    }

    const suppressor = new TitleSuppressionController<HTMLElement>(
      callback => (typeof MutationObserver !== 'undefined' ? new MutationObserver(() => callback()) : null),
      (el, nextValue) => {
        const trimmed = nextValue?.trim() ?? ''
        if (activeRef.current?.anchor === el && activeRef.current.source === 'title') {
          if (!trimmed) {
            hideTooltip(false)
          } else {
            setActive(prev => (prev && prev.anchor === el ? { ...prev, text: trimmed } : prev))
          }
        } else if (pendingTarget?.anchor === el && pendingTarget.source === 'title') {
          if (!trimmed) {
            clearOpenTimer()
            pendingTarget = null
          } else {
            pendingTarget = { ...pendingTarget, text: trimmed }
          }
        }
      }
    )

    const scheduleTarget = (target: TooltipTarget, immediate: boolean): void => {
      if (
        activeRef.current &&
        activeRef.current.anchor === target.anchor &&
        activeRef.current.text === target.text &&
        activeRef.current.shortcut === target.shortcut
      ) {
        return
      }
      if (pendingTarget && pendingTarget.anchor === target.anchor && pendingTarget.text === target.text) {
        return
      }
      clearOpenTimer()
      const warmed = Boolean(activeRef.current) || Date.now() <= warmupUntil
      if (immediate || warmed) {
        showTarget(target)
        return
      }
      pendingTarget = target
      openTimer = window.setTimeout(() => {
        openTimer = null
        if (pendingTarget === target) {
          showTarget(target)
        }
      }, TOOLTIP_OPEN_DELAY_MS)
    }

    const onPointerOver = (event: PointerEvent): void => {
      if (event.pointerType === 'touch') return
      const start = toElement(event.target)
      if (!start) return

      // 只要指针不在豁免容器内，就同步抑制当前链上的原生 title，避免展开态/富详情触发器冒出原生灰框
      if (start.closest(TOOLTIP_EXCLUDED_ANCESTOR_SELECTOR)) {
        suppressor.syncChain(null)
        suppressedAnchor = null
        hideTooltip(true)
        return
      }

      const target = findTooltipTarget(start, el => suppressor.readTitle(el))
      if (!target) {
        suppressor.syncChain(start.closest('[aria-expanded="true"], [data-popover-open="true"]') ? start : null)
        suppressedAnchor = null
        hideTooltip(true)
        return
      }

      suppressor.syncChain(target.anchor)
      if (suppressedAnchor === target.anchor) {
        // 刚点击过同一控件后，保持抑制直到移出再移入，不再重新弹出
        return
      }
      suppressedAnchor = null
      scheduleTarget(target, false)
    }

    const onPointerOut = (event: PointerEvent): void => {
      if (event.pointerType === 'touch') return
      const related = toElement(event.relatedTarget)
      const currentAnchor = activeRef.current?.anchor ?? pendingTarget?.anchor ?? suppressedAnchor
      if (related && currentAnchor && currentAnchor.contains(related)) return
      if (!related) {
        suppressor.restoreAll()
        suppressedAnchor = null
        hideTooltip(true)
      }
    }

    const onPointerDown = (event: PointerEvent): void => {
      pointerDownRecent = true
      if (pointerDownResetTimer !== null) window.clearTimeout(pointerDownResetTimer)
      pointerDownResetTimer = window.setTimeout(() => {
        pointerDownRecent = false
        pointerDownResetTimer = null
      }, 0)

      const start = toElement(event.target)
      const target = start ? findTooltipTarget(start, el => suppressor.readTitle(el)) : null
      // 点击后立即关闭提示，但保留对当前控件的原生 title 抑制直到鼠标移开，避免点击完冒出原生灰框
      suppressedAnchor = target?.anchor ?? activeRef.current?.anchor ?? pendingTarget?.anchor ?? null
      hideTooltip(false)
    }

    const onFocusIn = (event: FocusEvent): void => {
      if (pointerDownRecent) return
      const el = toElement(event.target)
      if (!el) return
      let focusVisible = false
      try {
        focusVisible = el.matches(':focus-visible')
      } catch {
        focusVisible = false
      }
      if (!focusVisible) return
      const target = findTooltipTarget(el, node => suppressor.readTitle(node))
      if (!target) return
      suppressor.syncChain(target.anchor)
      scheduleTarget(target, true)
    }

    const onFocusOut = (event: FocusEvent): void => {
      const leaving = toElement(event.target)
      const current = activeRef.current?.anchor ?? pendingTarget?.anchor
      if (current && leaving && (current === leaving || current.contains(leaving))) {
        suppressor.restoreAll()
        suppressedAnchor = null
        hideTooltip(false)
      }
    }

    const onScroll = (): void => {
      if (activeRef.current || pendingTarget) {
        hideTooltip(false)
      }
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Shift' || event.key === 'Control' || event.key === 'Alt' || event.key === 'Meta') return
      if (activeRef.current || pendingTarget) {
        hideTooltip(false)
      }
    }

    const onWindowBlur = (): void => {
      suppressor.restoreAll()
      suppressedAnchor = null
      hideTooltip(false)
    }

    const onVisibilityChange = (): void => {
      if (document.hidden) onWindowBlur()
    }

    document.addEventListener('pointerover', onPointerOver, true)
    document.addEventListener('pointerout', onPointerOut, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('focusin', onFocusIn, true)
    document.addEventListener('focusout', onFocusOut, true)
    document.addEventListener('scroll', onScroll, true)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', onWindowBlur)
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      clearOpenTimer()
      if (pointerDownResetTimer !== null) window.clearTimeout(pointerDownResetTimer)
      suppressor.restoreAll()
      document.removeEventListener('pointerover', onPointerOver, true)
      document.removeEventListener('pointerout', onPointerOut, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('focusout', onFocusOut, true)
      document.removeEventListener('scroll', onScroll, true)
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', onWindowBlur)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])

  // 关联无障碍 aria-describedby，提示关闭时无损恢复
  useEffect(() => {
    if (!active) return
    return attachDescribedBy(active.anchor, tooltipId)
  }, [active, tooltipId])

  // 在绘制前精确计算坐标；锚点失效或展开了关联浮层时立即关闭
  useLayoutEffect(() => {
    if (!active) {
      setPosition(null)
      return
    }
    const panel = panelRef.current
    if (!panel) return

    const update = (): void => {
      if (isAnchorExpandedOrHidden(active.anchor)) {
        setActive(null)
        setPosition(null)
        return
      }
      const anchorRect = active.anchor.getBoundingClientRect()
      if (
        anchorRect.bottom <= 0 ||
        anchorRect.top >= window.innerHeight ||
        anchorRect.right <= 0 ||
        anchorRect.left >= window.innerWidth
      ) {
        setActive(null)
        setPosition(null)
        return
      }
      const next = computeTooltipPosition(
        anchorRect,
        { width: panel.offsetWidth, height: panel.offsetHeight },
        { width: window.innerWidth, height: window.innerHeight },
        active.placement
      )
      setPosition(prev => (prev && prev.left === next.left && prev.top === next.top && prev.side === next.side ? prev : next))
    }

    update()
    window.addEventListener('resize', update)
    const observer =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            if (isAnchorExpandedOrHidden(active.anchor)) {
              setActive(null)
              setPosition(null)
              return
            }
            if (active.source === 'data') {
              const nextText = active.anchor.getAttribute('data-tooltip')?.trim() ?? ''
              const nextShortcut = active.anchor.getAttribute('data-tooltip-shortcut')?.trim() || null
              if (!nextText) {
                setActive(null)
                setPosition(null)
                return
              }
              if (nextText !== active.text || nextShortcut !== active.shortcut) {
                setActive(prev => (prev && prev.anchor === active.anchor ? { ...prev, text: nextText, shortcut: nextShortcut } : prev))
                return
              }
            }
            update()
          })
        : null
    observer?.observe(active.anchor, {
      attributes: true,
      attributeFilter: ['data-tooltip', 'data-tooltip-shortcut', 'aria-expanded', 'hidden', 'inert', 'aria-hidden']
    })
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [active])

  if (!active || typeof document === 'undefined') return null

  return createPortal(
    <div
      ref={panelRef}
      id={tooltipId}
      role="tooltip"
      className="app-tooltip"
      data-tooltip-host="true"
      data-placement={position?.side ?? 'bottom'}
      data-positioned={position ? 'true' : undefined}
      style={{
        left: position?.left ?? 0,
        top: position?.top ?? 0,
        visibility: position ? 'visible' : 'hidden'
      }}
    >
      <span className="app-tooltip__text">{active.text}</span>
      {active.shortcut ? <kbd className="app-tooltip__shortcut">{active.shortcut}</kbd> : null}
    </div>,
    document.body
  )
}
