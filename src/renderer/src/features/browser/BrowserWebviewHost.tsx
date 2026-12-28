import { useEffect, useRef, type JSX } from 'react'
import {
  consumeWebviewFocusRequest,
  ensureWebviewHostBridge,
  getMountedWebviewEntries,
  getWebviewPresentation,
  subscribeWebviewHost
} from './webview-host-store'

const WEBVIEW_TOKEN_PARTITION_PREFIX = 'aether-wv-token:'

interface HostedWebviewNode {
  attachToken: string
  wrapper: HTMLDivElement
  webview: HTMLElement
}

function applyWrapperStyle(wrapper: HTMLDivElement, tabId: string): void {
  const presentation = getWebviewPresentation(tabId)
  const { rect, mode, borderRadius } = presentation
  wrapper.style.left = `${rect.x}px`
  wrapper.style.top = `${rect.y}px`
  wrapper.style.width = `${rect.width}px`
  wrapper.style.height = `${rect.height}px`
  wrapper.style.borderRadius = borderRadius
  if (mode === 'visible') {
    wrapper.style.visibility = 'visible'
    wrapper.style.opacity = '1'
    wrapper.style.pointerEvents = 'auto'
    wrapper.style.zIndex = '1'
  } else if (mode === 'paint-lease') {
    wrapper.style.visibility = 'visible'
    wrapper.style.opacity = '0.001'
    wrapper.style.pointerEvents = 'none'
    wrapper.style.zIndex = '0'
  } else {
    wrapper.style.visibility = 'hidden'
    wrapper.style.opacity = '1'
    wrapper.style.pointerEvents = 'none'
    wrapper.style.zIndex = '0'
  }
}

export function BrowserWebviewHost(): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null)
  const nodesRef = useRef<Map<string, HostedWebviewNode>>(new Map())

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const nodes = nodesRef.current
    ensureWebviewHostBridge()

    const syncDom = (): void => {
      const entries = getMountedWebviewEntries()
      const activeIds = new Set(entries.map((entry) => entry.tabId))

      for (const [tabId, node] of nodes) {
        if (!activeIds.has(tabId)) {
          node.wrapper.remove()
          nodes.delete(tabId)
        }
      }

      for (const entry of entries) {
        let node = nodes.get(entry.tabId)
        if (!node || node.attachToken !== entry.attachToken) {
          node?.wrapper.remove()
          const wrapper = document.createElement('div')
          wrapper.className = 'browser-webview-host__frame'
          wrapper.dataset.browserWebviewTab = entry.tabId
          const webview = document.createElement('webview')
          webview.setAttribute('partition', `${WEBVIEW_TOKEN_PARTITION_PREFIX}${entry.attachToken}`)
          // Required so `<a target="_blank">` and `window.open()` reach main-process
          // `setWindowOpenHandler` (which opens a controlled tab and denies native popups).
          webview.setAttribute('allowpopups', '')
          webview.setAttribute('src', 'about:blank')
          wrapper.appendChild(webview)
          applyWrapperStyle(wrapper, entry.tabId)
          root.appendChild(wrapper)
          node = { attachToken: entry.attachToken, wrapper, webview }
          nodes.set(entry.tabId, node)
        } else {
          applyWrapperStyle(node.wrapper, entry.tabId)
        }
        if (getWebviewPresentation(entry.tabId).mode === 'visible' && consumeWebviewFocusRequest(entry.tabId)) {
          node.webview.focus()
        }
      }
    }

    const unsubscribeStore = subscribeWebviewHost(syncDom)
    syncDom()

    return () => {
      unsubscribeStore()
      for (const node of nodes.values()) node.wrapper.remove()
      nodes.clear()
    }
  }, [])

  return <div ref={rootRef} className="browser-webview-host" data-browser-webview-host="true" />
}
