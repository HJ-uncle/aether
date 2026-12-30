import { ErrorText } from '@renderer/ui/ErrorText'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import type { CronAutomationRun, CronCapabilities, CronThinkingMode } from '@shared/automation'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { subscribeResourceCatalogueChanges } from '@renderer/core/engine/resource-catalogue'
import { formatDateTime, t as translate, useT } from '@renderer/core/i18n'
import { Dialog } from '@renderer/ui/Dialog'
import { useMotionPresence, useMotionValue } from '@renderer/ui/MotionPresence'
import { ActionMenu } from '@renderer/ui/ActionMenu'
import { Icon } from '@renderer/ui/icons'
import { DismissButton } from '@renderer/ui/InlineNotice'
import { Spinner } from '@renderer/ui/ui-primitives'
import { Toggle } from '../settings/SettingsGroup'
import { automationCapabilities, deleteAutomation, deleteCompletedAutomations, getAutomation, getAutomationNotifications, listAutomations, runAutomationNow, setAutomationEnabled,
  type AutomationJob, type AutomationSession } from './automation-client'
import { automationTimeoutLabel, scheduleLabel } from './automation-draft'
import { isCompletedOnceJob } from './session-automations'
import { AutomationEditor } from './AutomationEditor'
import { AutomationInbox } from './AutomationInbox'
import './automations.css'

export function AutomationsView(props: {
  ready: boolean
  sessions: AutomationSession[]
  currentSessionId?: string
  currentWorkspacePath?: string | null
  currentAgentId?: string
  thinkingMode?: CronThinkingMode
  openRequest?: { jobId: string; revision: number } | null
  openInboxRequest?: number
  onOpenRun: (run: CronAutomationRun) => void | Promise<void>
  onManageAgent: () => void
  onUnreadCountChange?: (count: number) => void
  newRequest?: number
}): JSX.Element {
  const t = useT()
  const { ready, sessions, currentSessionId, currentWorkspacePath, currentAgentId, thinkingMode, openRequest, openInboxRequest, onOpenRun, onManageAgent, onUnreadCountChange } = props
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [jobs, setJobs] = useState<AutomationJob[]>([]), [capabilities, setCapabilities] = useState<CronCapabilities | null>(null)
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'active' | 'paused' | 'completed' | 'all'>('active')
  const [cleaningCompleted, setCleaningCompleted] = useState(false)
  const [cleanupError, setCleanupError] = useState<{ removed: number; total: number; message: string } | null>(null)
  const [editor, setEditor] = useState<{ job?: AutomationJob; tab: 'settings' | 'runs'; key: number } | null>(null)
  const [removing, setRemoving] = useState<AutomationJob | AutomationJob[] | null>(null)
  const [busy, setBusy] = useState<string | null>(null), [runningNowId, setRunningNowId] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ text: string; job?: AutomationJob } | null>(null)
  const [inbox, setInbox] = useState(false), [unreadCount, setUnreadCount] = useState(0)
  const [loadedSource, setLoadedSource] = useState<number | null>(null)
  const handledRequest = useRef<number | null>(null)
  const generation = useRef(0), owned = useRef(true), mutationPending = useRef<{ source: number } | null>(null), editorKey = useRef(0)
  const loadedOnce = useRef(false)
  const togglingIds = useRef(new Set<string>())
  const refresh = useCallback(async (silent = false): Promise<void> => {
    const id = ++generation.current, stamp = getEngineSource()
    if (!ready) { setLoading(false); return }
    if (!silent && !loadedOnce.current) setLoading(true)
    try {
      const [caps, list] = await Promise.all([automationCapabilities(), listAutomations()])
      if (!owned.current || id !== generation.current || stamp !== getEngineSource()) return
      loadedOnce.current = true
      setCapabilities(caps); setJobs(list); setLoadedSource(stamp); setError('')
      if (caps?.persistentNotifications) {
        const feed = await getAutomationNotifications()
        if (owned.current && id === generation.current && stamp === getEngineSource()) {
          setUnreadCount(feed.unreadCount)
          onUnreadCountChange?.(feed.unreadCount)
        }
      }
    } catch (cause) { if (owned.current && id === generation.current && stamp === getEngineSource()) setError(cause instanceof Error ? cause.message : translate('automations.view.loadError')) }
    finally { if (owned.current && id === generation.current && stamp === getEngineSource()) setLoading(false) }
  }, [ready])
  useEffect(() => subscribeResourceCatalogueChanges(['automation'], () => { void refresh(true) }), [refresh, source])
  useEffect(() => {
    const unsubscribe = window.aether?.engine?.onNotification?.(notification => {
      if (notification.method === 'cron.run.updated' || notification.method === 'cron.notification.created') {
        void refresh(true)
      }
    })
    return () => unsubscribe?.()
  }, [refresh, source])
  useEffect(() => {
    if (openInboxRequest) setInbox(true)
  }, [openInboxRequest])
  useEffect(() => {
    setBusy(null); setRunningNowId(null); setCleaningCompleted(false); setCleanupError(null); setNotice(null)
    owned.current = true; loadedOnce.current = false; setJobs([]); setCapabilities(null); setLoadedSource(null); setEditor(null); setRemoving(null); setInbox(false); setUnreadCount(0); setError(''); handledRequest.current = null
    void refresh()
    return () => { owned.current = false; mutationPending.current = null; generation.current += 1 }
  }, [source, refresh])
  const updateJob = useCallback((job: AutomationJob): void => setJobs(previous => previous.some(item => item.id === job.id) ? previous.map(item => item.id === job.id ? job : item) : [job, ...previous]), [])
  useEffect(() => {
    if (!openRequest || !ready || loading || handledRequest.current === openRequest.revision) return
    handledRequest.current = openRequest.revision
    let alive = true
    const stamp = getEngineSource()
    const known = jobs.find(job => job.id === openRequest.jobId)
    if (known) { setEditor({ job: known, tab: 'settings', key: ++editorKey.current }); return }
    void getAutomation(openRequest.jobId).then(job => {
      if (alive && stamp === getEngineSource()) { updateJob(job); setEditor({ job, tab: 'settings', key: ++editorKey.current }) }
    }).catch(cause => { if (alive && stamp === getEngineSource()) setError(cause instanceof Error ? cause.message : t('automations.view.openError')) })
    return () => { alive = false }
    // Requests are explicit navigation events; list refreshes must not reopen a closed draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequest?.revision, ready, loading])
  const toggleJob = (job: AutomationJob, nextEnabled: boolean): void => {
    const stamp = getEngineSource()
    if (togglingIds.current.has(job.id)) return
    togglingIds.current.add(job.id)
    setError('')
    updateJob({ ...job, enabled: nextEnabled })
    void setAutomationEnabled(job.id, nextEnabled)
      .then(updated => { if (owned.current && stamp === getEngineSource()) updateJob(updated) })
      .catch(cause => {
        if (owned.current && stamp === getEngineSource()) {
          updateJob(job)
          setError(cause instanceof Error ? cause.message : t('automations.view.toggleError'))
        }
      })
      .finally(() => { togglingIds.current.delete(job.id) })
  }
  const mutate = async (job: AutomationJob, remove = false): Promise<void> => {
    const stamp = getEngineSource()
    if (mutationPending.current?.source === stamp) return
    // A new connection can act immediately; a late result must only release its own lock.
    const operation = { source: stamp }
    mutationPending.current = operation; setBusy(job.id)
    try {
      if (remove) {
        await deleteAutomation(job.id)
        if (owned.current && stamp === getEngineSource()) { setJobs(previous => previous.filter(item => item.id !== job.id)); setRemoving(null) }
      } else {
        const updated = await setAutomationEnabled(job.id, !job.enabled)
        if (owned.current && stamp === getEngineSource()) updateJob(updated)
      }
      if (owned.current && stamp === getEngineSource()) setError('')
    } catch (cause) { if (owned.current && stamp === getEngineSource()) setError(cause instanceof Error ? cause.message : t('automations.error.operationFailed')) }
    finally { if (mutationPending.current === operation) mutationPending.current = null; if (owned.current && stamp === getEngineSource()) setBusy(null) }
  }
  const runNow = async (job: AutomationJob): Promise<void> => {
    const stamp = getEngineSource()
    if (runningNowId) return
    setRunningNowId(job.id); setError(''); setNotice(null)
    try {
      await runAutomationNow(job.id)
      if (!owned.current || stamp !== getEngineSource()) return
      setNotice({ text: t('automations.view.runNowStarted', { name: job.name }), job })
      void refresh(true)
    } catch (cause) {
      if (owned.current && stamp === getEngineSource()) setError(cause instanceof Error ? cause.message : t('automations.view.runNowError'))
    } finally {
      if (owned.current && stamp === getEngineSource()) setRunningNowId(null)
    }
  }
  const currentScope = loadedSource === source
  const completedJobs = currentScope ? jobs.filter(isCompletedOnceJob) : []
  const pausedJobs = currentScope ? jobs.filter(job => !job.enabled && !isCompletedOnceJob(job)) : []
  const activeJobs = currentScope ? jobs.filter(job => job.enabled) : []
  const scopedJobs = currentScope
    ? filter === 'active'
      ? activeJobs
      : filter === 'paused'
        ? pausedJobs
        : filter === 'completed'
          ? completedJobs
          : jobs
    : []
  const visibleJobs = scopedJobs.filter(job => !query.trim() || `${job.name} ${job.description ?? ''} ${job.message}`.toLowerCase().includes(query.trim().toLowerCase()))
  const clearCompleted = async (cleanup: AutomationJob[]): Promise<void> => {
    if (!cleanup.length || !ready || !currentScope || source !== getEngineSource() || mutationPending.current?.source === source) return
    const operation = { source }
    const isCurrent = (): boolean => owned.current && source === getEngineSource() && mutationPending.current === operation
    mutationPending.current = operation
    setCleaningCompleted(true); setCleanupError(null); setError(''); setNotice(null)
    try {
      const result = await deleteCompletedAutomations(cleanup, isCurrent)
      if (!result || !isCurrent()) return
      // A list fetched during cleanup must not bring back already deleted jobs.
      generation.current += 1
      setJobs(previous => previous.filter(item => !result.removed.has(item.id)))
      if (result.error) {
        setCleanupError({ removed: result.removed.size, total: cleanup.length, message: result.error })
        void refresh(true)
      } else {
        setNotice({ text: t('automations.view.completedCleaned', { count: result.removed.size }) })
      }
    } finally {
      if (isCurrent()) { setCleaningCompleted(false); setRemoving(null) }
      if (mutationPending.current === operation) mutationPending.current = null
    }
  }
  const open = (job?: AutomationJob, tab: 'settings' | 'runs' = 'settings'): void => setEditor({ job, tab, key: ++editorKey.current })
  useEffect(() => {
    if (props.newRequest && ready && currentScope && !loading && (capabilities || currentSessionId)) open()
  }, [props.newRequest, ready, currentScope, loading, capabilities, currentSessionId])
  return <section className="automations-view" aria-label={t('automations.view.ariaLabel')}>
    <header className="automations-toolbar"><div><p>{t('automations.view.subtitle')}</p></div><div>
      {capabilities?.persistentNotifications ? <button className="btn" type="button" aria-pressed={inbox} onClick={() => setInbox(value => !value)}>{t('automations.inbox.title')}{unreadCount ? <span className="automation-unread">{unreadCount}</span> : null}</button> : null}
      <button className="btn" type="button" disabled={!ready || loading} onClick={() => void refresh()} aria-label={t('automations.view.refreshAria')}><Icon name="refresh" size={14} /></button>
      <button className="btn btn--primary" type="button" disabled={!ready || loading || !currentScope || (!capabilities && !currentSessionId)} title={!capabilities && !currentSessionId ? t('automations.view.legacyEngineCreateHint') : undefined} onClick={() => open()}><Icon name="plus" size={15} />{t('automations.view.create')}</button>
    </div></header>
    {error ? <div className="automation-error" role="alert"><span><ErrorText message={error} /></span><button className="btn btn--sm" type="button" disabled={loading} onClick={() => void refresh()}>{t('automations.common.retry')}</button>{currentScope ? <DismissButton onDismiss={() => setError('')} /> : null}</div> : null}
    {cleanupError ? <div className="automation-error" role="alert">
      <span>{t('automations.view.clearCompletedStopped', { removed: cleanupError.removed, total: cleanupError.total })} <ErrorText message={cleanupError.message} /></span>
      <DismissButton onDismiss={() => setCleanupError(null)} />
    </div> : null}
    {notice ? <div className="automation-notice" role="status"><span>{notice.text}</span>{notice.job && capabilities?.runHistory ? <button className="btn btn--sm" type="button" onClick={() => { const targetJob = notice.job!; setNotice(null); open(targetJob, 'runs') }}>{t('automations.view.viewRuns')}</button> : null}<DismissButton onDismiss={() => setNotice(null)} /></div> : null}
    {!ready ? <div className="automation-empty"><Icon name="engine" size={26} /><h3>{t('automations.view.engineNotReadyTitle')}</h3><p>{t('automations.view.engineNotReadyDesc')}</p></div> : inbox && capabilities?.persistentNotifications ? <AutomationInbox key={source} onUnreadCount={count => { setUnreadCount(count); onUnreadCountChange?.(count) }} onOpenRun={onOpenRun} /> : !currentScope && error && !loading ? null : !currentScope ? <p className="automation-loading" role="status"><Spinner size={18} />{t('automations.view.loading')}</p> : <>
      {jobs.length ? <div className="automations-toolbar__filters" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <div role="tablist" aria-label={t('automations.view.filterAria')} style={{ display: 'flex', gap: 6 }}>
          <button type="button" role="tab" aria-selected={filter === 'active'} className={`btn btn--sm${filter === 'active' ? ' btn--primary' : ''}`} onClick={() => setFilter('active')}>{t('automations.view.filterActive')} {activeJobs.length}</button>
          <button type="button" role="tab" aria-selected={filter === 'paused'} className={`btn btn--sm${filter === 'paused' ? ' btn--primary' : ''}`} onClick={() => setFilter('paused')}>{t('automations.status.paused')} {pausedJobs.length}</button>
          <button type="button" role="tab" aria-selected={filter === 'completed'} className={`btn btn--sm${filter === 'completed' ? ' btn--primary' : ''}`} onClick={() => setFilter('completed')}>{t('automations.status.completed')} {completedJobs.length}</button>
          <button type="button" role="tab" aria-selected={filter === 'all'} className={`btn btn--sm${filter === 'all' ? ' btn--primary' : ''}`} onClick={() => setFilter('all')}>{t('automations.view.filterAll')} {jobs.length}</button>
        </div>
        {completedJobs.length > 0 ? <button type="button" className="btn btn--sm" disabled={cleaningCompleted || Boolean(busy)} onClick={() => setRemoving(completedJobs)}>{cleaningCompleted ? <Spinner size={13} /> : <Icon name="trash" size={13} />}{t('automations.view.clearCompleted')}</button> : null}
        <label className="automations-search ui-input-shell ui-input-shell--compact" style={{ flex: 1, minWidth: 200 }}><Icon name="search" size={15} /><input className="ui-input-field" aria-label={t('automations.view.searchAria')} value={query} placeholder={t('automations.view.searchPlaceholder')} onChange={event => setQuery(event.target.value)} /></label>
      </div> : null}
      {visibleJobs.length ? <div className="automation-list">{visibleJobs.map(job => {
        const needsToolConfirm = job.configuration?.toolProfile === 'code'
        const completedOnce = isCompletedOnceJob(job)
        const nextLabel = needsToolConfirm
          ? t('automations.view.nextPendingToolConfirm')
          : job.enabled
            ? job.nextRunAt ? t('automations.view.nextAt', { time: formatDateTime(job.nextRunAt) }) : t('automations.view.nextPending')
            : completedOnce ? t('automations.card.completedOnce') : t('automations.status.paused')
        const lastLabel = job.lastRunAt ? t('automations.view.lastAt', { time: formatDateTime(job.lastRunAt) }) : ''
        const toggleDisabled = !job.enabled && (needsToolConfirm || capabilities?.executionSupported === false)
        const canRunNow = Boolean(capabilities?.manualRun && capabilities.executionSupported && !needsToolConfirm)
        return <article className="automation-list-row" data-job-id={job.id} key={job.id}>
          <span className="automation-list-row__icon"><Icon name="clock-outline" size={20} /></span>
          <button className="automation-list-row__main" type="button" onClick={() => open(job)} aria-label={t('automations.view.editAria', { name: job.name })}>
            <span className="automation-list-row__name"><strong>{job.name}</strong><span className="automation-state" data-enabled={job.enabled}>{needsToolConfirm ? t('automations.view.statePendingConfirm') : job.enabled ? t('automations.status.enabled') : completedOnce ? t('automations.status.completed') : t('automations.status.paused')}</span></span>
            <span className="automation-list-row__description">{job.description || job.message}</span>
            <span className="automation-list-row__schedule">{t('automations.view.scheduleMeta', { schedule: scheduleLabel(job), duration: automationTimeoutLabel(job.timeoutSeconds), next: nextLabel, last: lastLabel })}</span>
          </button>
          <div className="automation-list-row__actions">
            {canRunNow ? <button className="btn btn--sm" type="button" disabled={Boolean(runningNowId) || busy === job.id} title={t('automations.view.runNowTitle')} aria-label={t('automations.view.runNowAria', { name: job.name })} onClick={() => void runNow(job)}>{runningNowId === job.id ? <Spinner size={13} /> : <Icon name="play" size={13} />}{t('automations.view.runNowShort')}</button> : null}
            <Toggle label={t('automations.view.toggleEnabledAria', { name: job.name })} checked={job.enabled} disabled={toggleDisabled} onChange={enabled => toggleJob(job, enabled)} />
            <ActionMenu label={t('automations.view.moreActionsAria', { name: job.name })} disabled={busy === job.id} items={[
              ...(canRunNow ? [{ id: 'run-now', label: t('automations.view.runNow'), icon: 'play' as const, onSelect: () => void runNow(job) }] : []),
              { id: 'edit', label: t('automations.view.editPlan'), icon: 'pencil', onSelect: () => open(job) },
              ...(capabilities?.runHistory ? [{ id: 'runs', label: t('automations.runs.title'), icon: 'output' as const, onSelect: () => open(job, 'runs') }] : []),
              { id: 'delete', label: t('automations.view.deletePlan'), icon: 'trash', danger: true, separatorBefore: true, onSelect: () => setRemoving(job) }
            ]} />
          </div>
        </article>
      })}</div> : <div className="automation-empty">
        <Icon name="clock-outline" size={28} />
        {!jobs.length ? <>
          <h3>{t('automations.view.emptyTitle')}</h3>
          <p>{capabilities?.targets.includes('standalone') ? t('automations.view.emptyStandaloneDesc') : t('automations.view.emptySessionDesc')}</p>
        </> : !scopedJobs.length ? <>
          <h3>{t('automations.view.emptyFilterTitle')}</h3>
          <button type="button" className="btn btn--sm" onClick={() => { setFilter('all'); setQuery('') }}>{t('automations.view.showAll')}</button>
        </> : <>
          <h3>{t('automations.view.emptySearchTitle')}</h3>
          <p>{t('automations.view.emptySearchDesc')}</p>
          <button type="button" className="btn btn--sm" onClick={() => setQuery('')}>{t('automations.view.clearSearch')}</button>
        </>}
      </div>}
    </>}
    {editor && currentScope ? <AutomationEditor key={`${source}:${editor.key}`} job={editor.job} capabilities={capabilities} sessions={sessions} currentSessionId={currentSessionId} currentWorkspacePath={currentWorkspacePath} currentAgentId={currentAgentId} thinkingMode={thinkingMode} initialTab={editor.tab} onClose={() => setEditor(null)} onSaved={updateJob} onOpenRun={onOpenRun} onManageAgent={() => { setEditor(null); onManageAgent() }} /> : null}
    {ready && currentScope ? <AutomationRemovalDialog key={source} target={removing} busy={Boolean(busy) || cleaningCompleted}
      onClose={() => setRemoving(null)} onRemove={target => Array.isArray(target) ? clearCompleted(target) : mutate(target, true)} /> : null}
  </section>
}

function AutomationRemovalDialog({ target, busy, onClose, onRemove }: {
  target: AutomationJob | AutomationJob[] | null; busy: boolean; onClose: () => void; onRemove: (target: AutomationJob | AutomationJob[]) => Promise<void>
}): JSX.Element | null {
  const t = useT()
  const open = Boolean(target)
  const retained = useMotionValue(target)
  const motion = useMotionPresence(open)
  if (!motion.present || !retained) return null
  const batch = Array.isArray(retained)
  const title = batch ? t('automations.view.clearCompletedTitle', { count: retained.length }) : t('automations.deleteDialog.title')
  return <Dialog open={open} title={title} closeDisabled={busy} onClose={() => { if (!busy) onClose() }} footer={<>
    <button className="btn" type="button" disabled={!open || busy} onClick={onClose}>{t('automations.common.cancel')}</button>
    <button className="btn btn--danger" type="button" disabled={!open || busy} onClick={() => { if (target) void onRemove(target) }}>
      {busy ? <Spinner size={14} /> : null}{batch ? t('automations.view.clearCompletedConfirm') : t('automations.view.deletePlan')}
    </button>
  </>}><p>{batch ? t('automations.view.clearCompletedBody') : t('automations.deleteDialog.message', { name: retained.name })}</p></Dialog>
}
