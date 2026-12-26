/** Narrow bridge to Monaco 0.56 menu style and context-menu dismissal hooks. */
declare module 'monaco-editor/base/browser/ui/menu/menu' {
  export class Menu {
    styleSheet?: HTMLStyleElement
    /** Monaco owns this style payload; the bridge only forwards it unchanged. */
    initializeOrUpdateStyleSheet(container: HTMLElement, style: unknown): void
  }
}

declare module 'monaco-editor/platform/contextview/browser/contextMenuHandler' {
  export interface ContextMenuDelegate {
    domForShadowRoot?: HTMLElement
    onHide?: (didCancel: boolean) => void
  }
  export class ContextMenuHandler {
    lastContainer: HTMLElement | null
    contextViewService: {
      hideContextView(data?: boolean): void
    }
    showContextMenu(delegate: ContextMenuDelegate): void
  }
}
