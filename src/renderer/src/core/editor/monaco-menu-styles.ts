import { Menu } from 'monaco-editor/base/browser/ui/menu/menu'
import { ContextMenuHandler } from 'monaco-editor/platform/contextview/browser/contextMenuHandler'
import menuStyles from '../../assets/monaco-menu.css?inline'
import { isMacPlatform } from '../platform/platform'

/** Convert :root selectors to Shadow DOM equivalents while keeping html attribute rules working. */
export function toShadowMenuStyles(css: string): string {
  return css
    .replace(/:root(\[[^\]]+\])/g, ':host-context($1)')
    .replaceAll(':root', ':host')
}

const shadowStyles = toShadowMenuStyles(menuStyles)
let initialized = false

export function setupMonacoMenuStyles(): void {
  if (initialized) return
  initialized = true

  const initializeStyleSheet = Menu.prototype.initializeOrUpdateStyleSheet
  // Monaco 0.56 invokes this hook before constructing and measuring its scroll
  // surface, including submenus. Synchronous styles preserve its fixed Shadow
  // DOM placement without a later restyle invalidating scrollbar measurements.
  Menu.prototype.initializeOrUpdateStyleSheet = function (container, style): void {
    initializeStyleSheet.call(this, container, style)
    if (container.getRootNode() instanceof ShadowRoot && this.styleSheet) {
      this.styleSheet.textContent = `${this.styleSheet.textContent ?? ''}\n${shadowStyles}`
    }
  }

  const showContextMenu = ContextMenuHandler.prototype.showContextMenu
  // Standalone Monaco disables blockMouse and its bubble-phase mousedown listener
  // ignores defaultPrevented events. Monaco's own MouseHandler calls preventDefault()
  // on content/gutter clicks, leaving the menu stuck open. Dismiss on capture instead
  // without blocking the click so a single left-click closes and acts immediately.
  ContextMenuHandler.prototype.showContextMenu = function (delegate): void {
    const handler = this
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
      const container = handler.lastContainer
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
      handler.contextViewService.hideContextView(true)
    }
    let closedDuringShow = false
    showContextMenu.call(handler, {
      ...delegate,
      onHide: (didCancel) => {
        closedDuringShow = true
        cleanup()
        originalOnHide?.(didCancel)
      }
    })
    if (!closedDuringShow && handler.lastContainer) {
      active = true
      ownerWindow.addEventListener('mousedown', onOutsideMouseDown, true)
    }
  }
}
