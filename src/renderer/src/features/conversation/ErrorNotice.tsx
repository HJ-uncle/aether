import { useMemo, useRef, useState, type JSX } from 'react'
import { useI18n } from '@renderer/core/i18n'
import { ActionMenu, type ActionMenuItem } from '@renderer/ui/ActionMenu'
import { Dialog } from '@renderer/ui/Dialog'
import { Icon } from '@renderer/ui/icons'
import { MotionPresence } from '@renderer/ui/MotionPresence'
import { Spinner } from '@renderer/ui/ui-primitives'
import { presentSessionError, sessionErrorStatusLabel, type SessionErrorContext, type SessionErrorPresentation } from './error-presenter'
import { sanitizeDiagnostic } from '../../core/errors/issue-diagnostics'
import './error-notice.css'

export type { SessionErrorPresentation }
export { presentSessionError }

type ErrorNoticeProps = {
  error: string
  context?: SessionErrorContext
  className?: string
  /** A real recovery operation owned by the caller (replay, reload, or read). */
  onRetry?: () => void | Promise<void>
  retryLabel?: string
  retryInMenu?: boolean
  taskMode?: boolean
  /** Root replies use a quiet recovery row; tool diagnostics retain their layout. */
  compact?: boolean
  onEdit?: () => void | Promise<void>
  editLabel?: string
  busy?: boolean
  busyLabel?: string
  recoveryError?: string
  /** Only the caller can confirm that a later run resolved this failure. */
  resolved?: boolean
}

export function ErrorNotice({
  error, context, className = '', onRetry, retryLabel, retryInMenu = false, compact = false, taskMode = false, onEdit, editLabel,
  busy = false, busyLabel, recoveryError = '', resolved = false
}: ErrorNoticeProps): JSX.Element | null {
  const { t, locale } = useI18n()
  const resolvedEditLabel = editLabel ?? t('conversation.core.errorNotice.editAndRetry')
  const resolvedBusyLabel = busyLabel ?? t('conversation.core.errorNotice.continuing')
  const presentation = useMemo(() => presentSessionError(error, context, taskMode), [error, context, taskMode, locale])
  const [open, setOpen] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [editing, setEditing] = useState(false)
  const actionPending = useRef(false)
  const [actionError, setActionError] = useState('')
  const [copied, setCopied] = useState(false)
  if (!error.trim()) return null
  const recovering = busy || retrying
  const actionBusy = recovering || editing
  const feedback = actionError || (recoveryError ? t('conversation.core.errorNotice.recoveryUnconfirmed') : '')
  const diagnosticDetail = recoveryError ? sanitizeDiagnostic(t('conversation.core.errorNotice.detailWithRecovery', { detail: presentation.detail, recoveryError })) : presentation.detail
  const retry = async (): Promise<void> => {
    if (!onRetry || actionPending.current || actionBusy || resolved || !presentation.retryable) return
    actionPending.current = true
    setRetrying(true)
    setActionError('')
    try {
      await onRetry()
    } catch {
      setActionError(t('conversation.core.errorNotice.recoveryUnconfirmed'))
    } finally {
      actionPending.current = false
      setRetrying(false)
    }
  }
  const edit = async (): Promise<void> => {
    if (!onEdit || actionPending.current || actionBusy || resolved) return
    actionPending.current = true
    setEditing(true)
    setActionError('')
    try {
      await onEdit()
    } catch {
      setActionError(t('conversation.core.errorNotice.cannotOpenOriginal'))
    } finally {
      actionPending.current = false
      setEditing(false)
    }
  }
  const copyDetail = async (): Promise<void> => {
    if (!navigator.clipboard?.writeText) {
      setActionError(t('conversation.core.errorNotice.copyUnsupported'))
      return
    }
    try {
      await navigator.clipboard.writeText(diagnosticDetail)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      setActionError(t('conversation.core.errorNotice.copyFailed'))
    }
  }
  const showRetry = presentation.retryable && Boolean(onRetry || recovering)
  const retryText = retryLabel ?? t('conversation.core.errorNotice.restartTask')
  const retryDisabled = actionBusy || !onRetry || resolved
  if (taskMode) {
    // After the loop guard stops a run, encourage a different approach. A
    // pending or uncertain continuation still needs its original receipt check.
    const editFirst = onEdit && (!showRetry || (presentation.preferEdit && !recovering && !recoveryError))
    const editButton = onEdit ? (
      <button type="button" className={editFirst ? 'btn btn--primary' : 'btn'} disabled={actionBusy || resolved} onClick={() => void edit()}>
        {editing ? <Spinner size={14} /> : null}
        {resolvedEditLabel}
      </button>
    ) : null
    return <MotionPresence show={!resolved} className="work-plan__failure">
      <section className={`work-error-notice work-error-notice--task${className ? ` ${className}` : ''}`}>
        <div className="work-error-notice__heading" role="status">
          <Icon name="alert-circle" size={18} aria-hidden="true" />
          <div>
            <strong>{presentation.title}</strong>
            <p className="work-error-notice__reason">{compactSummary(presentation.summary)}</p>
          </div>
        </div>
        {showRetry || onEdit ? (
          <div className="work-error-notice__actions" role="group" aria-label={t('conversation.core.errorNotice.recoveryActionsAria')}>
            {editFirst ? editButton : null}
            {showRetry ? (
              <button type="button" className={editFirst ? 'btn' : 'btn btn--primary'} disabled={retryDisabled} onClick={() => void retry()}>
                {recovering ? <Spinner size={14} /> : null}
                {recovering ? resolvedBusyLabel : retryText}
              </button>
            ) : null}
            {!editFirst ? editButton : null}
          </div>
        ) : null}
        {feedback ? <p className="work-error-notice__action-error" role="status">{compactSummary(feedback)}</p> : null}
        <details onToggle={event => setOpen(event.currentTarget.open)}>
          <summary>
            <Icon name="chevron-right" size={13} aria-hidden="true" />
            {open ? t('conversation.core.errorNotice.collapseDetails') : t('conversation.core.errorNotice.viewDetails')}
          </summary>
          {open ? <>
            <pre>{diagnosticDetail}</pre>
            <button type="button" className="btn btn--sm" disabled={copied} onClick={() => void copyDetail()}>
              {copied ? t('conversation.core.errorNotice.copiedDiagnostics') : t('conversation.core.errorNotice.copyDiagnostics')}
            </button>
          </> : null}
        </details>
      </section>
    </MotionPresence>
  }
  if (compact) {
    const menuItems: ActionMenuItem[] = [
      ...(retryInMenu && showRetry ? [{ id: 'retry', label: retryText, icon: 'play' as const, disabled: retryDisabled, onSelect: retry }] : []),
      { id: 'details', label: t('conversation.core.errorNotice.viewDetails'), icon: 'info', separatorBefore: retryInMenu && showRetry, onSelect: () => setOpen(true) },
      { id: 'copy', label: copied ? t('conversation.core.errorNotice.copiedDiagnostics') : t('conversation.core.errorNotice.copyDiagnostics'), icon: copied ? 'check' : 'copy', disabled: copied, onSelect: copyDetail },
      ...(onEdit ? [{ id: 'edit', label: resolvedEditLabel, icon: 'pencil' as const, separatorBefore: true, disabled: actionBusy, onSelect: edit }] : [])
    ]
    return <>
      <MotionPresence show={!resolved}>
        <section className={`work-error-notice work-error-notice--compact${className ? ` ${className}` : ''}`} role="status">
          <div className="work-error-notice__recovery-row">
            <p className="work-error-notice__reason">{compactSummary(presentation.summary)}</p>
            <div className="work-error-notice__recovery-actions" role="group" aria-label={t('conversation.core.errorNotice.recoveryActionsAria')}>
              {showRetry && (!retryInMenu || recovering) ? (
                <button type="button" className="btn btn--sm btn--primary" disabled={retryDisabled} onClick={() => void retry()}>
                  {recovering ? <Spinner size={12} /> : null}
                  {recovering ? resolvedBusyLabel : retryText}
                </button>
              ) : null}
              <ActionMenu label={t('conversation.core.errorNotice.moreRecoveryActionsAria')} items={menuItems} />
            </div>
          </div>
          {feedback ? <p className="work-error-notice__action-error">{compactSummary(feedback)}</p> : null}
        </section>
      </MotionPresence>
      <Dialog
        title={t('conversation.core.errorNotice.diagnosticsDialogTitle')}
        className="work-error-diagnostics"
        open={open && !resolved}
        onClose={() => setOpen(false)}
        footer={<>
          <button type="button" className="btn btn--sm" disabled={copied} onClick={() => void copyDetail()}>
            {copied ? t('conversation.core.errorNotice.copiedDiagnostics') : t('conversation.core.errorNotice.copyDiagnostics')}
          </button>
          <button type="button" className="btn btn--sm btn--primary" onClick={() => setOpen(false)}>{t('conversation.core.errorNotice.done')}</button>
        </>}
      >
        <pre className="work-error-diagnostics__detail">{diagnosticDetail}</pre>
        {feedback ? <p className="work-error-diagnostics__error" role="status">{compactSummary(feedback)}</p> : null}
      </Dialog>
    </>
  }
  return (
    <section className={`work-error-notice${className ? ` ${className}` : ''}`} role="alert">
      <div className="work-error-notice__heading">
        <Icon name="alert-circle" size={15} aria-hidden="true" />
        <div>
          <strong>{presentation.title}</strong>
          <p>{presentation.summary}</p>
        </div>
      </div>
      {presentation.status ? (
        <div className="work-error-notice__meta" aria-label={t('conversation.core.errorNotice.errorContextAria')}>
          {presentation.status ? <span>{sessionErrorStatusLabel(presentation.status)}</span> : null}
        </div>
      ) : null}
      <details
        open={open}
        onToggle={event => {
          const next = event.currentTarget.open
          setOpen(prev => (prev === next ? prev : next))
        }}
      >
        <summary
          onClick={event => {
            event.preventDefault()
            setOpen(prev => !prev)
          }}
        >{open ? t('conversation.core.errorNotice.collapseDetails') : t('conversation.core.errorNotice.viewDetails')}</summary>
        <pre>{diagnosticDetail}</pre>
      </details>
      <div className="work-error-notice__actions" role="group" aria-label={t('conversation.core.errorNotice.errorActionsAria')}>
        {onRetry && presentation.retryable ? (
          <button type="button" className="btn btn--sm btn--primary" disabled={actionBusy} onClick={() => void retry()}>
            {recovering ? t('conversation.core.errorNotice.retrying') : retryLabel ?? t('conversation.core.errorNotice.retryTask')}
          </button>
        ) : null}
        <button type="button" className="btn btn--sm" disabled={copied} onClick={() => void copyDetail()}>
          {copied ? t('conversation.core.errorNotice.copiedDiagnostics') : t('conversation.core.errorNotice.copyDiagnostics')}
        </button>
      </div>
      {actionError ? <p className="work-error-notice__action-error" role="status">{actionError}</p> : null}
    </section>
  )
}

function compactSummary(value: string): string {
  // Unknown provider errors can contain an entire response on one line. The
  // recovery row stays readable; diagnostics and copying retain the full text.
  const text = value.trim().replace(/\s+/g, ' ')
  return text.length > 240 ? `${text.slice(0, 240)}…` : text
}
