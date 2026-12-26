import { ContextMenuHandler } from 'monaco-editor/platform/contextview/browser/contextMenuHandler'
import { isMacPlatform } from '../platform/platform'

let initialized = false

/**
 * 原生菜单外观由全局 assets/monaco-menu.css 接管（monacoContextViewOptions 关闭了
 * useShadowDOM，菜单渲染在编辑器容器的 light DOM 中），这里只保留外部点击关闭。
 *
 * Standalone Monaco 禁用 blockMouse 后，它自己的冒泡阶段 mousedown 监听会在
 * defaultPrevented 时跳过，而编辑器 MouseHandler 恰好会对内容区点击 preventDefault，
 * 菜单因此卡住不关。改在捕获阶段关闭，且不拦下这次点击，外部单击既关菜单又立即生效。
 */
export function setupMonacoMenuStyles(): void {
  if (initialized) return
  initialized = true

  const showContextMenu = ContextMenuHandler.prototype.showContextMenu
  ContextMenuHandler.prototype.showContextMenu = function (delegate): void {
    const originalOnHide = delegate.onHide
    const ownerWindow =
      delegate.domForShadowRoot instanceof HTMLElement
        ? (delegate.domForShadowRoot.ownerDocument.defaultView ?? window)
        : window
    let active = false
    const cleanup = (): void => {
      if (!active) return
      active = false
      ownerWindow.removeEventListener('mousedown', onOutsideMouseDown, true)
    }
    const onOutsideMouseDown = (event: MouseEvent): void => {
      if (event.button === 2 || (isMacPlatform() && event.button === 0 && event.ctrlKey)) return
      const container = this.lastContainer
      if (!container) {
        cleanup()
        return
      }
      const path = typeof event.composedPath === 'function' ? event.composedPath() : []
      const inside =
        path.length > 0
          ? path.includes(container)
          : event.target instanceof Node && container.contains(event.target)
      if (inside) return
      cleanup()
      this.contextViewService.hideContextView(true)
    }
    let closedDuringShow = false
    showContextMenu.call(this, {
      ...delegate,
      onHide: (didCancel) => {
        closedDuringShow = true
        cleanup()
        originalOnHide?.(didCancel)
      }
    })
    if (!closedDuringShow && this.lastContainer) {
      active = true
      ownerWindow.addEventListener('mousedown', onOutsideMouseDown, true)
    }
  }
}
