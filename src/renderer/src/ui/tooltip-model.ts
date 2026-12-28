/**
 * 全局轻提示纯模型与原生 title 抑制控制器。
 *
 * 与 React/Portal 解耦，便于单测直接验证定位翻转、豁免边界和原生 title 暂存/恢复。
 */

export type TooltipPlacement = 'auto' | 'top' | 'bottom' | 'left' | 'right'
export type TooltipSide = 'top' | 'bottom' | 'left' | 'right'

export interface RectLike {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface SizeLike {
  width: number
  height: number
}

export interface ViewportLike {
  width: number
  height: number
}

export interface TooltipPosition {
  left: number
  top: number
  side: TooltipSide
}

export const TOOLTIP_GAP = 6
export const TOOLTIP_MARGIN = 8
export const TOOLTIP_OPEN_DELAY_MS = 400
export const TOOLTIP_WARMUP_WINDOW_MS = 260

const IGNORED_TITLE_TAGS = new Set(['IFRAME', 'FRAME', 'OBJECT', 'EMBED', 'AUDIO', 'VIDEO'])

/** 已有自有悬停体系或不应弹出轻提示的区域。 */
export const TOOLTIP_EXCLUDED_ANCESTOR_SELECTOR =
  '.monaco-editor, .xterm, [data-tooltip-disabled="true"], [role="tooltip"], [data-hover-detail="true"]'

export function parseTooltipPlacement(raw: string | null | undefined): TooltipPlacement {
  switch (raw) {
    case 'top':
    case 'bottom':
    case 'left':
    case 'right':
    case 'auto':
      return raw
    default:
      return 'auto'
  }
}

export function shouldIgnoreTitleTag(tagName: string): boolean {
  return IGNORED_TITLE_TAGS.has(tagName.toUpperCase())
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.max(min, Math.min(value, max))
}

/**
 * 计算轻提示坐标：
 * - 默认优先放下方（与原生 tooltip 习惯一致），下方放不下且上方更宽裕时自动翻到上方；
 * - 水平/垂直按锚点居中对齐并钳制进视口留边，避免贴边按钮把提示顶出窗口。
 */
export function computeTooltipPosition(
  anchor: RectLike,
  panel: SizeLike,
  viewport: ViewportLike,
  placement: TooltipPlacement = 'auto',
  gap = TOOLTIP_GAP,
  margin = TOOLTIP_MARGIN
): TooltipPosition {
  const spaceAbove = anchor.top - gap - margin
  const spaceBelow = viewport.height - anchor.bottom - gap - margin
  const spaceLeft = anchor.left - gap - margin
  const spaceRight = viewport.width - anchor.right - gap - margin

  let side: TooltipSide
  if (placement === 'left' || placement === 'right') {
    const preferred = placement
    const preferredSpace = preferred === 'left' ? spaceLeft : spaceRight
    const oppositeSpace = preferred === 'left' ? spaceRight : spaceLeft
    if (panel.width <= preferredSpace || preferredSpace >= oppositeSpace) {
      side = preferred
    } else {
      side = preferred === 'left' ? 'right' : 'left'
    }
  } else {
    const preferred: 'top' | 'bottom' = placement === 'top' ? 'top' : 'bottom'
    const preferredSpace = preferred === 'bottom' ? spaceBelow : spaceAbove
    const oppositeSpace = preferred === 'bottom' ? spaceAbove : spaceBelow
    if (panel.height <= preferredSpace || preferredSpace >= oppositeSpace) {
      side = preferred
    } else {
      side = preferred === 'bottom' ? 'top' : 'bottom'
    }
  }

  let left: number
  let top: number

  if (side === 'top' || side === 'bottom') {
    const centeredLeft = anchor.left + (anchor.width - panel.width) / 2
    left = clamp(centeredLeft, margin, viewport.width - panel.width - margin)
    const rawTop = side === 'bottom' ? anchor.bottom + gap : anchor.top - gap - panel.height
    top = clamp(rawTop, margin, viewport.height - panel.height - margin)
  } else {
    const centeredTop = anchor.top + (anchor.height - panel.height) / 2
    top = clamp(centeredTop, margin, viewport.height - panel.height - margin)
    const rawLeft = side === 'right' ? anchor.right + gap : anchor.left - gap - panel.width
    left = clamp(rawLeft, margin, viewport.width - panel.width - margin)
  }

  return {
    left: Math.round(left),
    top: Math.round(top),
    side
  }
}

/**
 * 供测试与 DOM 运行时共用的最小元素接口，避免在 Node 环境强依赖完整 HTMLElement 实现。
 */
export interface TitleElementLike {
  readonly tagName: string
  readonly isConnected: boolean
  readonly parentElement: TitleElementLike | null
  getAttribute(name: string): string | null
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
}

export interface AttributeObserverLike<E extends TitleElementLike = TitleElementLike> {
  observe(target: E, options: MutationObserverInit): void
  disconnect(): void
}

export type AttributeObserverFactory<E extends TitleElementLike = TitleElementLike> = (
  callback: () => void
) => AttributeObserverLike<E> | null

interface SuppressedEntry<E extends TitleElementLike> {
  value: string
  observer: AttributeObserverLike<E> | null
}

/**
 * 临时抑制指针所在元素及其祖先链上的原生 HTML `title` 属性：
 * 1. 阻止浏览器弹出与主题割裂的原生灰框（包括子元素悬停时浏览器向上查找祖先 `title` 的情况）；
 * 2. 若悬停期间业务代码（如 React 重渲染）更新了 `title`，立即捕获新值并通知外部同步提示文案；
 * 3. 指针离开、窗口失焦或宿主卸载时无损写回最新 `title`，保持 DOM 语义与测试选择器不受破坏。
 */
export class TitleSuppressionController<E extends TitleElementLike = HTMLElement> {
  private readonly suppressed = new Map<E, SuppressedEntry<E>>()
  private internalMutation = false

  constructor(
    private readonly createObserver: AttributeObserverFactory<E>,
    private readonly onLiveTitleChange?: (element: E, nextValue: string | null) => void
  ) {}

  /** 读取元素当前真实 title（优先返回被抑制前/悬停中捕获的最新值）。 */
  readTitle(element: E): string | null {
    const entry = this.suppressed.get(element)
    if (entry !== undefined) return entry.value
    return element.getAttribute('title')
  }

  /** 对指定节点及其祖先链上所有非豁免的带 title 元素启用抑制，并恢复已不在链上的元素。 */
  syncChain(leaf: E | null): void {
    const needed = new Set<E>()
    for (let node: TitleElementLike | null = leaf; node; node = node.parentElement) {
      const el = node as E
      if (shouldIgnoreTitleTag(el.tagName)) continue
      if (this.suppressed.has(el)) {
        needed.add(el)
        continue
      }
      const raw = el.getAttribute('title')
      if (raw !== null && raw.length > 0) {
        needed.add(el)
      }
    }

    for (const el of [...this.suppressed.keys()]) {
      if (!needed.has(el)) {
        this.restoreElement(el)
      }
    }

    for (const el of needed) {
      if (!this.suppressed.has(el)) {
        this.suppressElement(el)
      }
    }
  }

  restoreAll(): void {
    for (const el of [...this.suppressed.keys()]) {
      this.restoreElement(el)
    }
  }

  get suppressedCount(): number {
    return this.suppressed.size
  }

  private suppressElement(el: E): void {
    const raw = el.getAttribute('title')
    if (raw === null) return

    const entry: SuppressedEntry<E> = { value: raw, observer: null }
    this.suppressed.set(el, entry)

    const observer = this.createObserver(() => {
      if (this.internalMutation) return
      const current = this.suppressed.get(el)
      if (!current) return
      const updated = el.getAttribute('title')
      if (updated === null) {
        // 外部显式移除了 title：停止抑制并通知宿主关闭提示
        current.observer?.disconnect()
        this.suppressed.delete(el)
        this.onLiveTitleChange?.(el, null)
        return
      }
      current.value = updated
      this.withInternalMutation(() => {
        el.removeAttribute('title')
      })
      this.onLiveTitleChange?.(el, updated)
    })

    entry.observer = observer
    this.withInternalMutation(() => {
      el.removeAttribute('title')
    })
    observer?.observe(el, { attributes: true, attributeFilter: ['title'] })
  }

  private restoreElement(el: E): void {
    const entry = this.suppressed.get(el)
    if (!entry) return
    entry.observer?.disconnect()
    this.suppressed.delete(el)
    if (el.isConnected) {
      this.withInternalMutation(() => {
        if (el.getAttribute('title') === null) {
          el.setAttribute('title', entry.value)
        }
      })
    }
  }

  private withInternalMutation(fn: () => void): void {
    this.internalMutation = true
    try {
      fn()
    } finally {
      this.internalMutation = false
    }
  }
}
