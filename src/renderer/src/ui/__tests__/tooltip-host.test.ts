import { describe, expect, it, vi } from 'vitest'
import {
  computeTooltipPosition,
  parseTooltipPlacement,
  shouldIgnoreTitleTag,
  TitleSuppressionController,
  type AttributeObserverLike,
  type TitleElementLike
} from '../tooltip-model'

interface FakeElement extends TitleElementLike {
  isConnected: boolean
  parentElement: FakeElement | null
  triggerExternalTitleUpdate(next: string | null): void
}

function createFakeElement(tagName: string, title: string | null, parent: FakeElement | null = null): FakeElement {
  const attrs = new Map<string, string>()
  if (title !== null) attrs.set('title', title)
  const observers = new Set<() => void>()

  const el: FakeElement & { _observers: Set<() => void> } = {
    tagName,
    isConnected: true,
    parentElement: parent,
    _observers: observers,
    getAttribute(name: string) {
      return attrs.get(name) ?? null
    },
    setAttribute(name: string, value: string) {
      attrs.set(name, value)
    },
    removeAttribute(name: string) {
      attrs.delete(name)
    },
    triggerExternalTitleUpdate(next: string | null) {
      if (next === null) attrs.delete('title')
      else attrs.set('title', next)
      for (const cb of [...observers]) cb()
    }
  }
  return el
}

function createObserverFactory() {
  return (callback: () => void): AttributeObserverLike<FakeElement> => {
    let bound: (FakeElement & { _observers?: Set<() => void> }) | null = null
    return {
      observe(target: FakeElement) {
        bound = target as FakeElement & { _observers?: Set<() => void> }
        bound._observers?.add(callback)
      },
      disconnect() {
        bound?._observers?.delete(callback)
        bound = null
      }
    }
  }
}

describe('TooltipHost model & native title suppression', () => {
  it('places tooltips below by default, centered on anchor, and flips above near bottom edge', () => {
    const viewport = { width: 1200, height: 800 }
    const panel = { width: 180, height: 32 }

    // 正常区域：放下方并水平居中
    const normal = computeTooltipPosition(
      { left: 400, top: 200, right: 500, bottom: 228, width: 100, height: 28 },
      panel,
      viewport,
      'auto'
    )
    expect(normal.side).toBe('bottom')
    expect(normal.left).toBe(360)
    expect(normal.top).toBe(234)

    // 靠近底栏：下方空间不足时自动翻到上方
    const nearBottom = computeTooltipPosition(
      { left: 400, top: 760, right: 500, bottom: 788, width: 100, height: 28 },
      panel,
      viewport,
      'auto'
    )
    expect(nearBottom.side).toBe('top')
    expect(nearBottom.top).toBe(722)
  })

  it('clamps tooltips inside viewport margins for edge-aligned triggers and supports left/right flipping', () => {
    const viewport = { width: 800, height: 600 }
    const panel = { width: 200, height: 30 }

    // 最左侧按钮：水平钳制到 margin = 8
    const leftEdge = computeTooltipPosition(
      { left: 4, top: 100, right: 32, bottom: 128, width: 28, height: 28 },
      panel,
      viewport,
      'auto'
    )
    expect(leftEdge.left).toBe(8)

    // 最右侧按钮：水平钳制不溢出右边界
    const rightEdge = computeTooltipPosition(
      { left: 768, top: 100, right: 796, bottom: 128, width: 28, height: 28 },
      panel,
      viewport,
      'auto'
    )
    expect(rightEdge.left).toBe(592)

    // 请求右侧但右边放不下：翻转到左侧
    const flipLeft = computeTooltipPosition(
      { left: 740, top: 200, right: 780, bottom: 228, width: 40, height: 28 },
      panel,
      viewport,
      'right'
    )
    expect(flipLeft.side).toBe('left')
    expect(flipLeft.left).toBe(534)
  })

  it('parses placement values safely and excludes non-tooltip media/frame tags', () => {
    expect(parseTooltipPlacement('top')).toBe('top')
    expect(parseTooltipPlacement('left')).toBe('left')
    expect(parseTooltipPlacement('invalid')).toBe('auto')
    expect(parseTooltipPlacement(null)).toBe('auto')

    expect(shouldIgnoreTitleTag('iframe')).toBe(true)
    expect(shouldIgnoreTitleTag('IFRAME')).toBe(true)
    expect(shouldIgnoreTitleTag('video')).toBe(true)
    expect(shouldIgnoreTitleTag('button')).toBe(false)
    expect(shouldIgnoreTitleTag('span')).toBe(false)
  })

  it('suppresses ancestor native titles together, tracks live updates during hover, and restores cleanly', () => {
    const onLiveChange = vi.fn()
    const controller = new TitleSuppressionController<FakeElement>(createObserverFactory(), onLiveChange)

    const iframe = createFakeElement('IFRAME', '嵌入页')
    const button = createFakeElement('BUTTON', '查看本次问答的时间、耗时与 Token 明细', iframe)
    const span = createFakeElement('SPAN', '任务耗时', button)

    controller.syncChain(span)

    // 子元素与祖先 button 的 title 均被临时抑制，但 iframe 的无障碍 title 不受影响
    expect(span.getAttribute('title')).toBeNull()
    expect(button.getAttribute('title')).toBeNull()
    expect(iframe.getAttribute('title')).toBe('嵌入页')
    expect(controller.suppressedCount).toBe(2)

    // readTitle 仍能读出被抑制前的文案
    expect(controller.readTitle(span)).toBe('任务耗时')
    expect(controller.readTitle(button)).toBe('查看本次问答的时间、耗时与 Token 明细')

    // 悬停期间 React 动态更新了 span 的 title（如“复制”→“已复制”）
    span.triggerExternalTitleUpdate('累计耗时 12s')
    expect(span.getAttribute('title')).toBeNull()
    expect(controller.readTitle(span)).toBe('累计耗时 12s')
    expect(onLiveChange).toHaveBeenCalledWith(span, '累计耗时 12s')

    // 指针从 span 移回父 button：恢复 span 的最新 title，同时保持 button 被抑制
    controller.syncChain(button)
    expect(span.getAttribute('title')).toBe('累计耗时 12s')
    expect(button.getAttribute('title')).toBeNull()
    expect(controller.suppressedCount).toBe(1)

    // 完全离开：全部恢复
    controller.restoreAll()
    expect(button.getAttribute('title')).toBe('查看本次问答的时间、耗时与 Token 明细')
    expect(controller.suppressedCount).toBe(0)
  })

  it('drops suppression cleanly when external code removes title or disconnects the node', () => {
    const onLiveChange = vi.fn()
    const controller = new TitleSuppressionController<FakeElement>(createObserverFactory(), onLiveChange)

    const button = createFakeElement('BUTTON', '待复制')
    controller.syncChain(button)
    expect(button.getAttribute('title')).toBeNull()

    button.triggerExternalTitleUpdate(null)
    expect(controller.suppressedCount).toBe(0)
    expect(onLiveChange).toHaveBeenCalledWith(button, null)

    const detached = createFakeElement('BUTTON', '已卸载节点')
    controller.syncChain(detached)
    detached.isConnected = false
    controller.restoreAll()
    expect(detached.getAttribute('title')).toBeNull()
    expect(controller.suppressedCount).toBe(0)
  })
})
