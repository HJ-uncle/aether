import { useMemo, useSyncExternalStore, type JSX, type MouseEvent } from 'react'
import { useT } from '@renderer/core/i18n'
import type { ChatMessage } from '@renderer/core/engine/useChat'
import { getPendingSteers, subscribeSteerQueue } from '@renderer/core/engine/steer-queue'
import { projectRootFollowupDisplay, type RootFollowupDisplay } from '@renderer/core/engine/root-followup-display'
import { SessionUserMessageBody } from './MessageContent'
import type { ChatFileContext } from './shared/chat-link'
import './root-followup-receipts.css'

export function useRootFollowupReceipts(sessionId: string, messages: readonly ChatMessage[]): RootFollowupDisplay[] {
  const pending = useSyncExternalStore(
    subscribeSteerQueue,
    () => getPendingSteers(sessionId)
  )
  return useMemo(
    () => projectRootFollowupDisplay({ sessionId, messages, pending }),
    [sessionId, messages, pending]
  )
}

export function RootFollowupReceipt({ item, fileContext, onFileLink }: {
  item: RootFollowupDisplay; fileContext: ChatFileContext; onFileLink?: (event: MouseEvent<HTMLElement>) => void
}): JSX.Element {
  const t = useT()
  return <div className="work-message--user work-root-followup-receipt" role="group" aria-label={t('conversation.core.followup.ariaLabel')}
    data-request-key={item.requestKey} data-delivery-state={item.state} onClickCapture={onFileLink}>
    <SessionUserMessageBody message={item.message} root={fileContext.workspaceRoot ?? null} fileContext={fileContext}>
      <p className="work-root-followup-receipt__status" role="status">{item.label}</p>
    </SessionUserMessageBody>
  </div>
}
