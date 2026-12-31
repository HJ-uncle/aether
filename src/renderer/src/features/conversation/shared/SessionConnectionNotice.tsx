import { useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import type { RecoveryState } from '@renderer/core/engine/chat-recovery-loop'
import { getReconnectingMessages } from '@renderer/core/engine/stream-recovery-notice'
import { Spinner } from '@renderer/ui/ui-primitives'
import { Icon } from '@renderer/ui/icons'
import { sessionConnectionPresentation } from './session-connection-presentation'
import './session-connection-notice.css'

/** One shared transport fault status; initial loading is owned by the conversation placeholder. */
export function SessionConnectionNotice({ ready, sessionId, source, connection, active, reconnecting, error, onRetry, onForceUnlock }: {
  ready: boolean
  sessionId: string
  source: number
  connection: RecoveryState | null
  active: boolean
  reconnecting?: boolean
  error?: string | null
  onRetry: () => void | Promise<unknown>
  onForceUnlock?: () => void | Promise<unknown>
}): JSX.Element | null {
  const t = useT()
  const [retrying, setRetrying] = useState(false)
  const [unlocking, setUnlocking] = useState(false)
  const [retryError, setRetryError] = useState('')
  const presentation = sessionConnectionPresentation({ ready, sessionId, source, connection, active })
  if (!presentation) return null
  const detail = retryError || error || connection?.reason
  const busyAction = retrying || unlocking
  const retry = async (): Promise<void> => {
    if (busyAction) return
    setRetrying(true)
    setRetryError('')
    try { await onRetry() }
    catch (cause) { setRetryError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setRetrying(false) }
  }
  const forceUnlock = async (): Promise<void> => {
    if (busyAction || !onForceUnlock) return
    setUnlocking(true)
    setRetryError('')
    try { await onForceUnlock() }
    catch (cause) { setRetryError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setUnlocking(false) }
  }
  return <div className="session-connection-notice" aria-label={t('conversation.s2.connection.statusAria')}>
    <div className="session-connection-notice__row">
      <span aria-hidden="true">{presentation.busy || busyAction ? <Spinner size={13} /> : <Icon name="alert-circle" size={13} />}</span>
      <span role="status" aria-live="polite">{reconnecting && presentation.busy ? getReconnectingMessages() : presentation.label}</span>
      {presentation.unlock && onForceUnlock ? <button type="button" className="chat__toolbar-btn session-connection-notice__unlock" disabled={busyAction} aria-busy={unlocking} onClick={() => void forceUnlock()}>{unlocking ? t('conversation.s2.connection.unlocking') : t('conversation.s2.connection.forceUnlock')}</button> : null}
      {presentation.retry ? <button type="button" className="chat__toolbar-btn" disabled={busyAction} aria-busy={retrying} onClick={() => void retry()}>{retrying ? t('conversation.s2.connection.retrying') : t('conversation.s2.connection.reload')}</button> : null}
    </div>
    {detail ? <details><summary>{t('conversation.s2.connection.viewDetails')}</summary><p>{detail}</p></details> : null}
  </div>
}
