import { useEffect, useMemo, useSyncExternalStore, type JSX, type MouseEvent } from 'react'
import { useT } from '@renderer/core/i18n'
import type { ChatMessage } from '@renderer/core/engine/useChat'
import { acknowledgeSteer, getPendingSteers, subscribeSteerQueue } from '@renderer/core/engine/steer-queue'
import { projectRootFollowupDisplay, type RootFollowupDisplay } from '@renderer/core/engine/root-followup-display'
import { FollowupMessage } from './MessageContent'
import { Spinner } from '@renderer/ui/ui-primitives'
import { Icon } from '@renderer/ui/icons'
import type { ChatFileContext } from './shared/chat-link'
import './root-followup-receipts.css'

export function useRootFollowupReceipts(sessionId: string, messages: readonly ChatMessage[]): RootFollowupDisplay[] {
  const pending = useSyncExternalStore(
    subscribeSteerQueue,
    () => getPendingSteers(sessionId)
  )
  const receipts = useMemo(
    () => projectRootFollowupDisplay({ sessionId, messages, pending }),
    [sessionId, messages, pending]
  )
  // Drop optimism only after the matching history row has committed. Removing it
  // directly from the stream callback leaves a frame with no bubble at all.
  useEffect(() => {
    if (pending.length === receipts.length) return
    const unresolved = new Set(receipts.map(item => item.requestKey))
    for (const item of pending) {
      if (!unresolved.has(item.clientMessageId)) acknowledgeSteer(sessionId, item.clientMessageId, item.runId)
    }
  }, [pending, receipts, sessionId])
  return receipts
}

export function RootFollowupReceipt({ item, sessionId, active, readOnly, fileContext, onFileLink, onRetry }: {
  item: RootFollowupDisplay; sessionId: string; active: boolean; readOnly: boolean; fileContext: ChatFileContext
  onFileLink?: (event: MouseEvent<HTMLElement>) => void
  onRetry?: (message: ChatMessage) => void
}): JSX.Element {
  const t = useT()
  const confirmed = item.state === 'added' || item.state === 'completed'
  const feedback = <>
    <span className="work-root-followup-receipt__status" role="status" title={item.error}>
      {item.state === 'sending' ? <Spinner size={13} /> : <Icon size={14} aria-hidden="true"
        name={confirmed ? 'check' : item.state === 'failed' || item.state === 'unconfirmed' ? 'alert-circle' : 'clock-outline'} />}
      {item.label}
    </span>
    {item.retryable && onRetry && active && !readOnly ? <button type="button" className="btn btn--sm" onClick={() => onRetry(item.message)}>
      {t('conversation.s2.nav.resend')}
    </button> : null}
  </>
  return <FollowupMessage message={item.message} sessionId={sessionId} active={active && confirmed} readOnly={readOnly}
    fileContext={fileContext} receipt={{ key: item.requestKey, state: item.state, feedback, onFileLink }} />
}
