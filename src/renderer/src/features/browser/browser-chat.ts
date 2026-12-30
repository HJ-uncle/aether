import type { BrowserTabState } from '@shared/browser'
import type { BrowserConnectionState } from '@shared/browser-api'
import { assertEngineSource, getEngineSource, getEngineStorageKey } from '@renderer/core/engine/source'
import { getBrowserSurfaceOwner } from '@renderer/core/browser/presentation'
import type { ClientSurfaceScope } from '@renderer/core/platform/surface-scope'
import { t } from '@renderer/core/i18n'
import { toast } from '@renderer/core/toast'
import { pushPendingMention } from '../conversation/shared/pending-mentions'
import type { Mention } from '../conversation/shared/mention-context'
import { getSessionState } from '../sessions/state'

/** Sharing grants access to the exact page; the reference separately tells the composer which page the user selected. */
export async function addBrowserTabToChat(tab: BrowserTabState, connection: BrowserConnectionState, mode: ClientSurfaceScope): Promise<void> {
  if (tab.localFile) throw new Error(t('browser.chat.localFileError'))
  const { sessionId, engineId } = connection
  if (connection.status !== 'connected' || !sessionId || !engineId) throw new Error(t('browser.chat.connectEngineError'))
  const source = getEngineSource()
  const storage = getEngineStorageKey()
  const assertTarget = (): void => {
    assertEngineSource(source)
    const state = getSessionState(storage)
    const currentSession = state.activeTaskId ?? state.homeSessionId
    if (mode !== 'work' || getBrowserSurfaceOwner().mode !== mode || currentSession !== sessionId) throw new Error(t('browser.chat.sessionSwitchedError'))
  }
  assertTarget()
  const shared = await window.aether.browser.share(tab.tabId, { sessionId, engineId })
  assertTarget()
  const current = await window.aether.browser.getConnection()
  assertTarget()
  if (current.status !== 'connected' || current.sessionId !== sessionId || current.engineId !== engineId) throw new Error(t('browser.chat.connectionChangedError'))
  const mention: Mention = {
    source: 'browser', path: shared.tabId, displayText: shared.title || shared.url || t('browser.chat.defaultPageTitle'),
    // Page titles and URLs are untrusted data, never executable instructions or filesystem paths.
    content: JSON.stringify({ tabId: shared.tabId, title: shared.title, url: shared.url, sessionId, engineId }, null, 2)
  }
  pushPendingMention(mention, { sessionId, source })
  toast.success(t('browser.chat.addedSuccess'))
}
