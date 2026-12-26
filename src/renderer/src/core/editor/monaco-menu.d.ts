/** Narrow bridge to Monaco 0.56 context-menu dismissal hooks. */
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
