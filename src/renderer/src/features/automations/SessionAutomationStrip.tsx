import { ErrorText } from '@renderer/ui/ErrorText'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import type { CronAutomationRun, CronCapabilities, CronThinkingMode } from '@shared/automation'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { subscribeResourceCatalogueChanges } from '@renderer/core/engine/resource-catalogue'
import { formatDateTime, t as translate, useT } from '@renderer/core/i18n'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import {
  automationCapabilities,
  getAutomationRuns,
  listAutomations,
  runAutomationNow,
  setAutomationEnabled,
  type AutomationJob,
  type AutomationSession
} from './automation-client'
import { getRunLabel, scheduleLabel } from './automation-draft'
import { AutomationEditor } from './AutomationEditor'
import {
  openAutomationAgents,
  openAutomationEditor,
  openAutomationRunInApp
} from './automation-navigation'
import {
  compactScheduleLabel,
  filterSessionAutomations,
  formatNextRunCompact,
  isCompletedOnceJob,
  resolveSessionAutomationStatus
} from './session-automations'
import './automations.css'

const POLL_INTERVAL_MS = 30_000
const RECENT_RUN_LIMIT = 3

export function SessionAutomationStrip({
  sessionId,
  ready,
  workspacePath,
  agentId,
  thinkingMode,
  sessions
}: {
  sessionId: string | null
  ready: boolean
  workspacePath?: string | null
  agentId?: string
  thinkingMode?: CronThinkingMode
  sessions: AutomationSession[]
}): JSX.Element | null {
  const t = useT()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [jobs, setJobs] = useState<AutomationJob[]>([])
  const [capabilities, setCapabilities] = useState<CronCapabilities | null>(null)
  const [loadedScope, setLoadedScope] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [editorJob, setEditorJob] = useState<{ job: AutomationJob; tab: 'settings' | 'runs'; key: number } | null>(null)
  const [runs, setRuns] = useState<CronAutomationRun[]>([])
  const [runsLoading, setRunsLoading] = useState(false)
  const [runsError, setRunsError] = useState('')
  const [actionBusy, setActionBusy] = useState<'toggle' | 'run' | null>(null)
  const [actionError, setActionError] = useState('')
  const [actionNotice, setActionNotice] = useState('')

  const wrapRef = useRef<HTMLDivElement>(null)
  const generation = useRef(0)
  const runsGeneration = useRef(0)
  const editorKey = useRef(0)
  const owned = useRef(true)

  const currentScope = `${source}:${sessionId ?? ''}`
  const visibleJobs = ready && sessionId && loadedScope === currentScope ? jobs : []
  const selectedJob = selectedId ? visibleJobs.find((job) => job.id === selectedId) ?? null : null
  const hasEnabledJob = visibleJobs.some((job) => job.enabled)

  const refresh = useCallback(async (): Promise<void> => {
    const id = ++generation.current
    const stamp = getEngineSource()
    if (!ready || !sessionId) {
      setJobs([])
      setLoadedScope('')
      return
    }
    try {
      const [caps, list] = await Promise.all([automationCapabilities(), listAutomations()])
      if (!owned.current || id !== generation.current || stamp !== getEngineSource()) return
      setCapabilities(caps)
      const matched = filterSessionAutomations(list, sessionId).filter((job) => !isCompletedOnceJob(job))
      setJobs(matched)
      setLoadedScope(`${stamp}:${sessionId}`)
      setSelectedId((prev) => (prev && matched.some((item) => item.id === prev) ? prev : null))
    } catch {
      // Fail quietly so an unavailable cron endpoint never disrupts the composer.
    }
  }, [ready, sessionId])

  const loadRuns = useCallback(async (jobId: string): Promise<void> => {
    const id = ++runsGeneration.current
    const stamp = getEngineSource()
    setRunsLoading(true)
    setRunsError('')
    try {
      const page = await getAutomationRuns(jobId)
      if (!owned.current || id !== runsGeneration.current || stamp !== getEngineSource()) return
      setRuns(page.items.slice(0, RECENT_RUN_LIMIT))
    } catch (cause) {
      if (!owned.current || id !== runsGeneration.current || stamp !== getEngineSource()) return
      setRunsError(cause instanceof Error ? cause.message : translate('automations.strip.loadRunsError'))
    } finally {
      if (owned.current && id === runsGeneration.current && stamp === getEngineSource()) {
        setRunsLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    owned.current = true
    setJobs([])
    setSelectedId(null)
    setEditorJob(null)
    setRuns([])
    setRunsError('')
    setActionError('')
    setActionNotice('')
    void refresh()
    return () => {
      owned.current = false
      generation.current += 1
      runsGeneration.current += 1
    }
  }, [source, sessionId, refresh])

  useEffect(() => subscribeResourceCatalogueChanges(['automation'], () => { void refresh() }), [refresh, source])

  useEffect(() => {
    const unsubscribe = window.aether?.engine?.onNotification?.((notification) => {
      if (notification.method === 'cron.run.updated' || notification.method === 'cron.notification.created') {
        void refresh()
        if (selectedId) void loadRuns(selectedId)
      }
    })
    return () => unsubscribe?.()
  }, [refresh, loadRuns, selectedId, source])

  useEffect(() => {
    if (!ready || !sessionId || !hasEnabledJob) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refresh()
        if (selectedId) void loadRuns(selectedId)
      }
    }, POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [ready, sessionId, hasEnabledJob, selectedId, refresh, loadRuns])

  useEffect(() => {
    if (!selectedId) {
      setRuns([])
      setRunsError('')
      setActionError('')
      setActionNotice('')
      return
    }
    setActionError('')
    setActionNotice('')
    if (capabilities?.runHistory !== false) {
      void loadRuns(selectedId)
    }
  }, [selectedId, capabilities?.runHistory, loadRuns])

  useEffect(() => {
    if (!selectedId) return
    const onPointerDown = (event: MouseEvent): void => {
      if (!wrapRef.current?.contains(event.target as Node)) {
        setSelectedId(null)
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !editorJob) {
        setSelectedId(null)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [selectedId, editorJob])

  const handleToggleEnabled = async (job: AutomationJob): Promise<void> => {
    if (actionBusy) return
    const stamp = getEngineSource()
    setActionBusy('toggle')
    setActionError('')
    setActionNotice('')
    try {
      const updated = await setAutomationEnabled(job.id, !job.enabled)
      if (!owned.current || stamp !== getEngineSource()) return
      setJobs((prev) => filterSessionAutomations(prev.map((item) => (item.id === updated.id ? updated : item)), sessionId ?? ''))
      setActionNotice(updated.enabled ? t('automations.strip.resumed') : t('automations.card.pausedFuture'))
    } catch (cause) {
      if (owned.current && stamp === getEngineSource()) {
        setActionError(cause instanceof Error ? cause.message : t('automations.view.toggleError'))
      }
    } finally {
      if (owned.current && stamp === getEngineSource()) setActionBusy(null)
    }
  }

  const handleRunNow = async (job: AutomationJob): Promise<void> => {
    if (actionBusy) return
    const stamp = getEngineSource()
    setActionBusy('run')
    setActionError('')
    setActionNotice('')
    try {
      await runAutomationNow(job.id)
      if (!owned.current || stamp !== getEngineSource()) return
      setActionNotice(t('automations.strip.runNowNotice'))
      if (capabilities?.runHistory !== false) void loadRuns(job.id)
    } catch (cause) {
      if (owned.current && stamp === getEngineSource()) {
        setActionError(cause instanceof Error ? cause.message : t('automations.strip.runNowError'))
      }
    } finally {
      if (owned.current && stamp === getEngineSource()) setActionBusy(null)
    }
  }

  const handleSaved = (updated: AutomationJob): void => {
    setJobs((prev) => {
      const exists = prev.some((item) => item.id === updated.id)
      const next = exists ? prev.map((item) => (item.id === updated.id ? updated : item)) : [updated, ...prev]
      return filterSessionAutomations(next, sessionId ?? '')
    })
    void refresh()
    if (selectedId === updated.id && capabilities?.runHistory !== false) {
      void loadRuns(updated.id)
    }
  }

  const openEditor = (job: AutomationJob, tab: 'settings' | 'runs' = 'settings'): void => {
    setSelectedId(null)
    setEditorJob({ job, tab, key: ++editorKey.current })
  }

  if (!visibleJobs.length && !editorJob) return null

  const latestSelectedRun = selectedJob ? runs[0] ?? null : null
  const selectedStatus = selectedJob ? resolveSessionAutomationStatus(selectedJob, latestSelectedRun) : null
  const migrating = selectedJob?.configuration?.toolProfile === 'code'
  const canRunNow = Boolean(capabilities?.manualRun && capabilities?.executionSupported !== false && !migrating)

  return (
    <div ref={wrapRef} className="session-automation-strip-wrap">
      {selectedJob && selectedStatus ? (
        <div
          className="session-automation-popover"
          role="dialog"
          aria-label={t('automations.strip.detailsAria', { name: selectedJob.name })}
        >
          <div className="session-automation-popover__head">
            <div className="session-automation-popover__title">
              <strong>{selectedJob.name}</strong>
              <span className="session-automation-status" data-tone={selectedStatus.tone}>
                {selectedStatus.label}
              </span>
            </div>
            <button
              type="button"
              className="session-automation-popover__close"
              aria-label={t('automations.strip.closeDetailsAria')}
              onClick={() => setSelectedId(null)}
            >
              <Icon name="close" size={14} />
            </button>
          </div>

          <div className="session-automation-popover__meta">
            <span>{scheduleLabel(selectedJob)}</span>
            {selectedJob.enabled && selectedJob.nextRunAt ? (
              <small>{t('automations.card.nextRun', { time: formatDateTime(selectedJob.nextRunAt, { hour12: false }) })}</small>
            ) : !selectedJob.enabled ? (
              <small>{t('automations.card.pausedFuture')}</small>
            ) : null}
          </div>

          {selectedJob.description ? (
            <p className="session-automation-popover__desc">{selectedJob.description}</p>
          ) : null}

          {capabilities?.runHistory !== false ? (
            <div className="session-automation-popover__runs">
              <div className="session-automation-popover__runs-head">
                <span>{t('automations.strip.recentRuns')}</span>
                {runs.length > 0 ? (
                  <button
                    type="button"
                    className="automation-link"
                    onClick={() => openEditor(selectedJob, 'runs')}
                  >
                    {t('automations.strip.allRuns')}
                  </button>
                ) : null}
              </div>
              {runsLoading ? (
                <div className="session-automation-popover__runs-state">
                  <Spinner size={12} />
                  <span>{t('automations.strip.loadingRuns')}</span>
                </div>
              ) : runsError ? (
                <p className="automation-field-error"><ErrorText message={runsError} /></p>
              ) : runs.length === 0 ? (
                <p className="session-automation-popover__empty">{t('automations.strip.noRuns')}</p>
              ) : (
                <ul className="session-automation-popover__run-list">
                  {runs.map((run) => (
                    <li key={run.id}>
                      <button
                        type="button"
                        className="session-automation-popover__run-item"
                        onClick={() => {
                          setSelectedId(null)
                          openAutomationRunInApp(run)
                        }}
                      >
                        <span className={`automation-run__status automation-run__status--${run.status}`}>
                          {getRunLabel(run.status)}
                        </span>
                        <time>{formatDateTime(run.startedAt ?? run.scheduledAt, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}</time>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}

          {actionError ? <p className="automation-field-error"><ErrorText message={actionError} /></p> : null}
          {actionNotice ? <p className="session-automation-popover__notice" role="status">{actionNotice}</p> : null}

          <div className="session-automation-popover__actions">
            <button
              type="button"
              className="btn btn--sm"
              disabled={actionBusy !== null || (!selectedJob.enabled && (migrating || capabilities?.executionSupported === false))}
              onClick={() => void handleToggleEnabled(selectedJob)}
            >
              {actionBusy === 'toggle' ? <Spinner size={12} /> : <Icon name={selectedJob.enabled ? 'stop' : 'play'} size={12} />}
              {selectedJob.enabled ? t('automations.strip.pause') : t('automations.strip.resume')}
            </button>
            {canRunNow ? (
              <button
                type="button"
                className="btn btn--sm"
                disabled={actionBusy !== null}
                onClick={() => void handleRunNow(selectedJob)}
              >
                {actionBusy === 'run' ? <Spinner size={12} /> : <Icon name="play" size={12} />}
                {t('automations.view.runNow')}
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn--sm btn--primary"
              onClick={() => openEditor(selectedJob, 'settings')}
            >
              {t('automations.strip.edit')}
            </button>
            <button
              type="button"
              className="automation-link session-automation-popover__manage"
              onClick={() => {
                setSelectedId(null)
                openAutomationEditor(selectedJob.id)
              }}
            >
              {t('automations.strip.managePage')}
            </button>
          </div>
        </div>
      ) : null}

      {visibleJobs.length > 0 ? (
        <div className="session-automation-strip" role="region" aria-label={t('automations.strip.regionAria')}>
          <span className="session-automation-strip__label">
            <Icon name="clock-outline" size={13} />
            <span>{t('automations.strip.label', { count: visibleJobs.length })}</span>
          </span>
          <div className="session-automation-strip__list" role="list">
            {visibleJobs.map((job) => {
              const selected = selectedId === job.id
              const status = resolveSessionAutomationStatus(job)
              const nextCompact = job.enabled ? formatNextRunCompact(job.nextRunAt) : ''
              const meta = job.enabled ? nextCompact || compactScheduleLabel(job) : t('automations.status.paused')
              return (
                <button
                  key={job.id}
                  type="button"
                  role="listitem"
                  className={`session-automation-chip${selected ? ' is-active' : ''}`}
                  aria-expanded={selected}
                  title={`${job.name} · ${scheduleLabel(job)}`}
                  onClick={() => setSelectedId((prev) => (prev === job.id ? null : job.id))}
                >
                  <span className="session-automation-chip__dot" data-tone={status.tone} aria-hidden="true" />
                  <span className="session-automation-chip__name">{job.name}</span>
                  <span className="session-automation-chip__meta">{meta}</span>
                </button>
              )
            })}
          </div>
        </div>
      ) : null}

      {editorJob ? (
        <AutomationEditor
          key={`${source}:${editorJob.key}`}
          job={editorJob.job}
          capabilities={capabilities}
          sessions={sessions}
          currentSessionId={sessionId ?? undefined}
          currentWorkspacePath={workspacePath}
          currentAgentId={agentId}
          thinkingMode={thinkingMode}
          initialTab={editorJob.tab}
          onClose={() => setEditorJob(null)}
          onSaved={handleSaved}
          onOpenRun={(run) => {
            setEditorJob(null)
            openAutomationRunInApp(run)
          }}
          onManageAgent={() => {
            setEditorJob(null)
            openAutomationAgents()
          }}
        />
      ) : null}
    </div>
  )
}
