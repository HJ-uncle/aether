import { ErrorText } from '@renderer/ui/ErrorText'
import { useEffect, useState, useSyncExternalStore, type JSX } from 'react'
import type { AutomationReceipt } from '@shared/automation'
import { useApp } from '@renderer/core/app-context'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { formatDateTime, useT } from '@renderer/core/i18n'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { getAutomation, type AutomationJob } from './automation-client'
import { scheduleLabel } from './automation-draft'
import { isCompletedOnceJob } from './session-automations'
import { openAutomationEditor } from './automation-navigation'
import './automations.css'

/** A receipt identifies a saved plan; its current status always comes from the engine. */
export function AutomationCard({ receipt }: { receipt: AutomationReceipt }): JSX.Element {
  const t = useT()
  const { ready } = useApp()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const isDeleted = receipt.operation === 'deleted'
  const [job, setJob] = useState<AutomationJob | null>(null), [error, setError] = useState(''), [loading, setLoading] = useState(!isDeleted), [retry, setRetry] = useState(0)
  const [loadedSource, setLoadedSource] = useState<number | null>(null)
  useEffect(() => {
    if (isDeleted) { setJob(null); setError(''); setLoading(false); return }
    let alive = true
    setJob(null); setError(''); setLoading(ready); setLoadedSource(null)
    const stamp = getEngineSource()
    if (!ready) return () => { alive = false }
    void getAutomation(receipt.jobId).then(value => { if (alive && stamp === getEngineSource()) { setJob(value); setLoadedSource(stamp); setLoading(false) } })
      .catch(cause => { if (alive && stamp === getEngineSource()) { setError(cause instanceof Error ? cause.message : t('automations.card.loadError')); setLoadedSource(stamp); setLoading(false) } })
    return () => { alive = false }
  }, [receipt.jobId, receipt.operation, isDeleted, ready, source, retry, t])
  if (isDeleted) {
    const targetText = receipt.snapshot?.targetKind === 'session'
      ? t('automations.card.targetSession')
      : receipt.snapshot?.targetKind === 'workspace'
        ? t('automations.card.targetWorkspace')
        : receipt.snapshot?.targetKind === 'standalone'
          ? t('automations.card.targetStandalone')
          : ''
    const statusText = receipt.status === 'not_found'
      ? t('automations.card.notFound')
      : t('automations.card.deletedHistoryKept')
    return <div className="automation-card automation-card--deleted" data-job-id={receipt.jobId} data-operation="deleted">
      <span className="automation-card__icon"><Icon name="trash" size={20} /></span>
      <div className="automation-card__body">
        <strong>{receipt.snapshot?.name || t('automations.card.deletedTitle')}</strong>
        <span>{receipt.snapshot?.scheduleSummary || t('automations.card.jobId', { id: receipt.jobId })}{targetText ? ` · ${targetText}` : ''}</span>
        <small>{statusText}</small>
      </div>
    </div>
  }
  // Source changes invalidate display and actions in the first render, before effects run.
  const currentJob = ready && loadedSource === source && job?.id === receipt.jobId ? job : null
  const currentError = loadedSource === source ? error : ''
  const currentLoading = ready && (loading || loadedSource !== source)
  return <div className="automation-card" data-job-id={receipt.jobId}>
    <span className="automation-card__icon">{currentLoading ? <Spinner size={20} /> : <Icon name="clock-outline" size={22} />}</span>
    <div className="automation-card__body"><strong>{currentJob?.name || t('automations.card.defaultTitle')}</strong>
      <span>{currentLoading ? t('automations.card.loading') : currentError ? <ErrorText message={currentError} /> : (!ready ? t('automations.card.connectEngine') : currentJob ? scheduleLabel(currentJob) : t('automations.card.unavailable'))}</span>
      {currentJob ? <small>{currentJob.configuration?.toolProfile === 'code' ? t('automations.card.pendingToolScope') : currentJob.enabled ? currentJob.nextRunAt ? t('automations.card.nextRun', { time: formatDateTime(currentJob.nextRunAt) }) : t('automations.card.enabledNextPending') : isCompletedOnceJob(currentJob) ? t('automations.card.completedOnce') : t('automations.card.pausedFuture')}</small> : null}
    </div>
    {currentError ? <button className="btn btn--sm" type="button" onClick={() => setRetry(value => value + 1)}>{t('automations.common.retry')}</button> : <button className="btn btn--sm" type="button" disabled={!currentJob} onClick={() => openAutomationEditor(receipt.jobId)}>{t('automations.common.open')}</button>}
  </div>
}
