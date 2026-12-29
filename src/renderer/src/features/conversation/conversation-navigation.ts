import { t } from '@renderer/core/i18n'

const listeners = new Set<(url: string) => void>()

/** Cross-mode references use Work's existing task-selection and link validation. */
export function requestOpenConversation(url: string): void {
  if (!listeners.size) throw new Error(t('conversation.core.navigation.notReady'))
  for (const listener of listeners) listener(url)
}

export function onOpenConversationRequest(listener: (url: string) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
