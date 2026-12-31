import { useEffect, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { ErrorText } from '@renderer/ui/ErrorText'
import { sanitizeDiagnostic } from '@renderer/core/errors/issue-diagnostics'
import type { GitRepositoryOperation } from '@renderer/core/git/git-repository-operation'
import { Spinner } from '@renderer/ui/ui-primitives'
import { Icon } from '@renderer/ui/icons'
import { t, useT } from '@renderer/core/i18n'
import './git-repository-notice.css'

/** 当 Git 原始 stderr 未命中中文规则时，清洗噪声行后直接展示关键报错，避免被通用兜底文案吞掉。 */
export function gitNoticeFallback(raw: string): string {
  const sanitized = sanitizeDiagnostic(raw)
  const lines = sanitized
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^hint:/i.test(line))
  const summary = lines.slice(0, 2).join(' ').slice(0, 200)
  return summary || t('git.notice.fallbackError')
}

export function GitRepositoryNotice({ operation, onRefresh, onDismiss, onOpenOutput }: {
  operation: GitRepositoryOperation | null
  onRefresh: () => void | Promise<void>
  onDismiss?: () => void
  onOpenOutput?: () => void
}): JSX.Element | null {
  if (!operation) return null
  return <RepositoryNotice operation={operation} onRefresh={onRefresh} onDismiss={onDismiss} onOpenOutput={onOpenOutput} />
}
function RepositoryNotice({ operation, onRefresh, onDismiss, onOpenOutput }: {
  operation: GitRepositoryOperation
  onRefresh: () => void | Promise<void>
  onDismiss?: () => void
  onOpenOutput?: () => void
}): JSX.Element | null {
  const t = useT()
  const state = useSyncExternalStore(operation.subscribe, operation.getSnapshot)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState('')
  const currentOperation = useRef(operation)
  currentOperation.current = operation
  const refreshInFlight = useRef<GitRepositoryOperation | null>(null)
  useEffect(() => { setRefreshing(false); setRefreshError('') }, [operation])
  const refresh = async (): Promise<void> => {
    if (refreshInFlight.current === operation || state.pending) return
    refreshInFlight.current = operation
    setRefreshing(true); setRefreshError('')
    try { await onRefresh() }
    catch (error) {
      if (currentOperation.current === operation) setRefreshError(error instanceof Error ? error.message : t('git.notice.refreshFailed'))
    }
    finally {
      if (refreshInFlight.current === operation) refreshInFlight.current = null
      if (currentOperation.current === operation) setRefreshing(false)
    }
  }
  if (state.phase === 'running' || state.phase === 'succeeded' && !state.actionError) return null
  const unsafe = state.failure?.executionDisposition !== 'not_started'
  const failureCode = state.failure?.errorCode
  const headline = state.phase === 'succeeded' ? t('git.notice.completed', { label: state.label })
    : failureCode === 'git-busy' ? t('git.notice.repoBusy')
    : t('git.notice.incomplete', { label: state.label })
  const description = state.phase === 'succeeded' ? t('git.notice.completedDesc') : unsafe ? t('git.notice.unsafeDesc') : t('git.notice.notStartedDesc')
  const pendingText = state.pending === 'retry' ? t('git.notice.retrying') : t('git.notice.executing')
  const busy = Boolean(state.pending || refreshing)
  return (
    <section className="git-repository-notice" aria-label={t('git.notice.regionAria')}>
      <div className="git-repository-notice__content" role="status" aria-live="polite" aria-atomic="true">
        <Icon name={state.phase === 'succeeded' ? 'check' : 'info'} size={16} />
        <div className="git-repository-notice__body">
          <strong>{headline}</strong>
          {state.failure?.error && state.phase === 'failed' && <div className="git-repository-notice__error"><ErrorText message={state.failure.error} fallback={gitNoticeFallback(state.failure.error)} /></div>}
          <p>{description}</p>
        </div>
        {onDismiss && (
          <button
            type="button"
            className="git-repository-notice__close"
            aria-label={t('git.common.dismissNotice')}
            title={t('git.common.dismissNotice')}
            disabled={busy}
            onClick={onDismiss}
          >
            <Icon name="close" size={14} />
          </button>
        )}
      </div>
      {state.actionError && <p className="git-repository-notice__error" role="alert">{state.actionError}</p>}
      {refreshError && <p className="git-repository-notice__error" role="alert">{refreshError}</p>}
      <div className="git-repository-notice__actions">
        {busy ? <span role="status"><Spinner size={12} />{refreshing ? t('git.notice.refreshing') : pendingText}</span> : <>
          {state.retryAllowed && <button type="button" className="btn btn--primary" onClick={() => void operation.retry()}>{t('git.notice.retryAction')}</button>}
          <button type="button" className="btn" onClick={() => void refresh()}>{t('git.notice.refreshRepo')}</button>
          {onOpenOutput && <button type="button" className="btn" onClick={onOpenOutput}>{t('git.notice.viewLog')}</button>}
        </>}
      </div>
    </section>
  )
}
