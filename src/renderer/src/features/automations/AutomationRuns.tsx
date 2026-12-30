import { ErrorText } from '@renderer/ui/ErrorText'
import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import type { CronAutomationRun, CronCapabilities } from '@shared/automation'
import { Icon } from '@renderer/ui/icons'
import { DismissButton } from '@renderer/ui/InlineNotice'
import { Spinner } from '@renderer/ui/ui-primitives'
import { getEngineSource } from '@renderer/core/engine/source'
import { formatDateTime, t as translate, useT } from '@renderer/core/i18n'
import { archiveAutomationRun, cancelAutomationRun, cleanupAutomationRunWorktree, getAutomationRuns, unarchiveAutomationRun } from './automation-client'
import { getRunLabel } from './automation-draft'

const date = (value?: number): string => value ? formatDateTime(value) : '—'
const active = (run: CronAutomationRun): boolean => ['claimed', 'running', 'waiting'].includes(run.status)
export function AutomationRuns({ jobId, capabilities, onOpenRun }: {
  jobId: string
  capabilities: CronCapabilities
  onOpenRun: (run: CronAutomationRun) => void | Promise<void>
}): JSX.Element {
  const t = useT()
  const [runs, setRuns] = useState<CronAutomationRun[]>([])
  const [hideArchived, setHideArchived] = useState(false)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const generation = useRef(0), pending = useRef(false), owned = useRef(true)
  const load = useCallback(async (cursor?: string, quiet = false): Promise<void> => {
    if (pending.current) return
    pending.current = true
    const stamp = ++generation.current, source = getEngineSource()
    if (!quiet) setLoading(true)
    try {
      const page = await getAutomationRuns(jobId, cursor, !hideArchived)
      if (!owned.current || stamp !== generation.current || source !== getEngineSource()) return
      setRuns(previous => cursor || quiet
        ? [...new Map([...previous, ...page.items].map(run => [run.id, run])).values()]
          .filter(run => !hideArchived || !run.archivedAt)
          .sort((a, b) => b.scheduledAt - a.scheduledAt)
        : page.items)
      if (!quiet) setNextCursor(page.nextCursor)
      setError('')
    } catch (cause) {
      if (owned.current && stamp === generation.current && source === getEngineSource()) setError(cause instanceof Error ? cause.message : translate('automations.runs.loadError'))
    } finally {
      pending.current = false
      if (owned.current && stamp === generation.current) setLoading(false)
    }
  }, [jobId, hideArchived])
  useEffect(() => {
    owned.current = true
    setRuns([]); setNextCursor(null)
    void load()
    return () => { owned.current = false; generation.current += 1 }
  }, [load])
  useEffect(() => {
    const unsubscribe = window.aether?.engine?.onNotification?.(notification => {
      if (notification.method !== 'cron.run.updated') return
      const params = notification.params as { jobId?: unknown } | undefined
      if (!params?.jobId || params.jobId === jobId) void load(undefined, true)
    })
    return () => unsubscribe?.()
  }, [jobId, load])
  useEffect(() => {
    if (!runs.some(active)) return
    const timer = window.setInterval(() => { if (!document.hidden) void load(undefined, true) }, 5000)
    return () => window.clearInterval(timer)
  }, [runs, load])
  const perform = async (run: CronAutomationRun, stop: boolean): Promise<void> => {
    if (busy) return
    const source = getEngineSource()
    setBusy(run.id)
    try {
      if (stop) {
        const updated = await cancelAutomationRun(run.id)
        if (owned.current && source === getEngineSource()) setRuns(previous => previous.map(item => item.id === updated.id ? updated : item))
      } else await onOpenRun(run)
    } catch (cause) {
      if (owned.current && source === getEngineSource()) setError(cause instanceof Error ? cause.message : t('automations.error.operationFailed'))
    } finally { if (owned.current && source === getEngineSource()) setBusy(null) }
  }
  const performCleanupWorktree = async (run: CronAutomationRun): Promise<void> => {
    if (busy) return
    const source = getEngineSource()
    setBusy(run.id)
    try {
      const updated = await cleanupAutomationRunWorktree(run.id, Boolean(run.worktreeBranch))
      if (owned.current && source === getEngineSource()) setRuns(previous => previous.map(item => item.id === updated.id ? updated : item))
    } catch (cause) {
      if (owned.current && source === getEngineSource()) setError(cause instanceof Error ? cause.message : t('automations.runs.cleanupWorktreeError'))
    } finally { if (owned.current && source === getEngineSource()) setBusy(null) }
  }
  const performArchiveToggle = async (run: CronAutomationRun): Promise<void> => {
    if (busy) return
    const source = getEngineSource()
    setBusy(run.id)
    try {
      const updated = run.archivedAt
        ? await unarchiveAutomationRun(run.id)
        : await archiveAutomationRun(run.id, {
          cleanupWorktree: Boolean(run.worktreePath && run.worktreeState === 'cleanup_failed')
        })
      if (owned.current && source === getEngineSource()) {
        setRuns(previous => previous
          .map(item => item.id === updated.id ? updated : item)
          .filter(item => !hideArchived || !item.archivedAt))
      }
    } catch (cause) {
      if (owned.current && source === getEngineSource()) setError(cause instanceof Error ? cause.message : t('automations.runs.archiveError'))
    } finally { if (owned.current && source === getEngineSource()) setBusy(null) }
  }
  return <section className="automation-runs" aria-label={t('automations.runs.ariaLabel')}>
    <header className="automation-section-heading"><div><h3>{t('automations.runs.title')}</h3><p>{t('automations.runs.description')}</p></div>
      <div className="automation-runs__header-actions">
        {capabilities.autoArchive ? <label className="automation-toggle"><input type="checkbox" checked={hideArchived} onChange={event => setHideArchived(event.target.checked)} />{t('automations.runs.hideArchived')}</label> : null}
        <button type="button" className="btn btn--sm" disabled={loading} onClick={() => void load()}><Icon name="refresh" size={14} />{t('automations.runs.refresh')}</button>
      </div>
    </header>
    {error ? <div className="automation-error" role="alert"><span><ErrorText message={error} /></span><button className="btn btn--sm" type="button" onClick={() => void load()}>{t('automations.common.retry')}</button><DismissButton onDismiss={() => setError('')} /></div> : null}
    {!runs.length && loading ? <p className="automation-loading" role="status"><Spinner size={16} />{t('automations.runs.loading')}</p> : !runs.length ? <div className="automation-empty"><Icon name="clock-outline" size={24} /><h3>{t('automations.runs.emptyTitle')}</h3><p>{t('automations.runs.emptyDescription')}</p></div> : <div className="automation-runs__list">
      {runs.map(run => <article className="automation-run" key={run.id} data-run-id={run.id} data-status={run.status}>
        <div className="automation-run__heading"><strong className={`automation-run__status automation-run__status--${run.status}`}>
          {run.status === 'running' || run.status === 'claimed' ? <Spinner size={14} /> : <Icon name={run.status === 'succeeded' ? 'check' : run.status === 'waiting' ? 'chat' : run.status === 'failed' || run.status === 'interrupted' ? 'alert-circle' : 'clock-outline'} size={14} />}
          {getRunLabel(run.status)}{run.triggerKind === 'manual' ? <span className="automation-run__badge">{t('automations.runs.badgeManual')}</span> : null}{run.archivedAt ? <span className="automation-run__badge">{t('automations.runs.badgeArchived')}</span> : null}</strong><time dateTime={new Date(run.scheduledAt).toISOString()}>{date(run.scheduledAt)}</time></div>
        <div className="automation-run__facts"><span>Agent <b>{run.snapshot.effectiveAgentName || run.snapshot.effectiveAgentId || run.snapshot.agentId || t('automations.runs.engineDefault')}</b></span>
          <span>{t('automations.runs.effectiveModel')} <b>{run.snapshot.effectiveModelId || t('automations.runs.modelResolvedAtRuntime')}</b></span>
          {run.snapshot.heartbeatOutcome ? <span>{t('automations.runs.heartbeatOutcome')} <b>{run.snapshot.heartbeatOutcome === 'ok' ? t('automations.runs.heartbeatOk') : t('automations.runs.heartbeatAlerted')}</b></span> : null}
          {run.snapshot.coalescedFrom ? <span>{t('automations.runs.coalescedFrom')} <b>{date(run.snapshot.coalescedFrom)}</b></span> : null}
          {run.worktreeState ? <span>Worktree <b>{run.worktreeState === 'retained_dirty' ? `${t('automations.runs.worktreeRetainedDirty')}${run.worktreeBranch ? ` (${run.worktreeBranch})` : ''}` : run.worktreeState === 'cleaned' ? t('automations.runs.worktreeCleaned') : run.worktreeState === 'cleanup_failed' ? t('automations.runs.worktreeCleanupFailed') : t('automations.runs.worktreeActive')}</b></span> : null}
          {run.snapshot.worktreeDiffSummary ? <span>{t('automations.runs.worktreeDiff')} <b>{run.snapshot.worktreeDiffSummary}</b></span> : null}
          {run.deadlineAt && active(run) ? <span>{t('automations.runs.deadline')} <b>{date(run.deadlineAt)}</b></span> : null}</div>
        {run.reason ? <p className="automation-run__reason"><ErrorText message={run.reason} /></p> : null}
        {run.jobDeleted ? <p className="automation-note">{t('automations.runs.jobDeletedNote')}</p> : null}
        <footer><button className="btn btn--sm" type="button" disabled={Boolean(busy) || !run.rootRunId} onClick={() => void perform(run, false)}>{busy === run.id ? <Spinner size={13} /> : <Icon name="chat" size={13} />}{t('automations.runs.openChat')}</button>
          {capabilities.ownedCancellation && run.rootRunId && ['running', 'waiting'].includes(run.status) ? <button className="btn btn--sm" type="button" disabled={Boolean(busy)} onClick={() => void perform(run, true)}><Icon name="stop" size={13} />{t('automations.runs.stopRun')}</button> : null}
          {!active(run) && run.worktreePath && (run.worktreeState === 'retained_dirty' || run.worktreeState === 'cleanup_failed') ? <button className="btn btn--sm" type="button" disabled={Boolean(busy)} onClick={() => void performCleanupWorktree(run)}><Icon name="trash" size={13} />{t('automations.runs.cleanupWorktree')}</button> : null}
          {!active(run) && capabilities.autoArchive ? <button className="btn btn--sm" type="button" disabled={Boolean(busy)} onClick={() => void performArchiveToggle(run)}><Icon name="archive" size={13} />{run.archivedAt ? t('automations.runs.unarchive') : t('automations.runs.archive')}</button> : null}</footer>
      </article>)}
    </div>}
    {nextCursor ? <button type="button" className="btn automation-load-more" disabled={loading} onClick={() => void load(nextCursor)}>{loading ? <Spinner size={14} /> : null}{t('automations.runs.loadMore')}</button> : null}
  </section>
}
