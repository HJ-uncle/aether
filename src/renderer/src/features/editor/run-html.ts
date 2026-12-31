import type { BrowserSurfaceOwner, BrowserTabState } from '@shared/browser'
import { getBrowserSurfaceOwner } from '@renderer/core/browser/presentation'
import { browserScopeKey, browserTabInScope } from '@renderer/core/browser/scope'
import { acceptBrowserTab, initializeBrowser, revealBrowserTab, selectBrowserTab } from '../browser/browser-store'
import { t } from '@renderer/core/i18n'

interface HtmlRunTarget { path: string; root: string; sessionId?: string; autoPreview?: boolean }
interface HtmlRunHost {
  owner(): BrowserSurfaceOwner
  initialize(): Promise<void>
  open(target: HtmlRunTarget, owner: BrowserSurfaceOwner): Promise<BrowserTabState>
  accept(tab: BrowserTabState): void
  reveal(tab: BrowserTabState, owner: BrowserSurfaceOwner): void
}

const host: HtmlRunHost = {
  owner: getBrowserSurfaceOwner,
  initialize: initializeBrowser,
  open: ({ path, root, ...options }, owner) => window.aether.browser.openFile(path, root, { owner, ...options }),
  accept: acceptBrowserTab,
  reveal: (tab) => {
    selectBrowserTab(tab.tabId)
    revealBrowserTab(tab.tabId)
  }
}

/** Preserve the initiating task across saves and IPC. Select the actual file
 * returned by openFile, even when a prior browser tab is already selected. */
export async function runHtmlFile(
  target: HtmlRunTarget,
  prepare?: () => Promise<void>,
  runtime: HtmlRunHost = host
): Promise<void> {
  const owner = { ...runtime.owner() }
  const current = (): boolean => owner.generation === runtime.owner().generation &&
    browserScopeKey(owner) === browserScopeKey(runtime.owner())
  const assertCurrent = (): void => {
    if (!current()) throw new Error(t('editor.runHtml.contextSwitched'))
  }
  await prepare?.()
  assertCurrent()
  await runtime.initialize()
  assertCurrent()
  const tab = await runtime.open(target, owner)
  runtime.accept(tab)
  // The native page retains its original scope if the user switches while it loads.
  if (!current()) return
  if (!browserTabInScope(tab, owner)) throw new Error(t('editor.runHtml.pageNotInSession'))
  runtime.reveal(tab, owner)
}
