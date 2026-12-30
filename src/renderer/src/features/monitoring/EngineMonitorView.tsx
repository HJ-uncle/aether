import { useMemo, useRef, useState, type JSX } from 'react'
import type { EngineSnapshot } from '@shared/ipc'
import { useApp } from '@renderer/core/app-context'
import { formatDateTime, formatTime as formatLocaleTime, useT } from '@renderer/core/i18n'
import { accountConnectionIssue, connectionDescription, connectionLabel, installProgressSummary, portDescription, runtimeSourceLabel } from '@renderer/core/engine/connection-status'
import { clearEngineLogs, useEngineLogs } from '@renderer/core/engine/log-store'
import { ErrorText } from '@renderer/ui/ErrorText'
import { Icon } from '@renderer/ui/icons'
import type { SessionTask } from '../sessions/state'
import { EngineResourceHealth } from './EngineResourceHealth'
import './engine-monitor-view.css'

function snapshotState(snapshot: EngineSnapshot): 'ready' | 'busy' | 'error' | 'idle' {
  if (snapshot.phase === 'ready') return 'ready'
  if (snapshot.phase === 'error') return accountConnectionIssue(snapshot) ? 'idle' : 'error'
  if (snapshot.phase === 'starting' || snapshot.phase === 'installing' || snapshot.phase === 'stopping') return 'busy'
  return 'idle'
}

function formatTime(value: number | null | undefined): string {
  if (!value) return '—'
  return formatDateTime(value, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function Fact({ label, value, hint, busy }: { label: string; value: string; hint?: string; busy?: boolean }): JSX.Element {
  return <div className="engine-monitor__fact" data-state={busy ? 'busy' : undefined}>
    <dt>{label}</dt><dd title={hint}>{value}{hint ? <span className="engine-monitor__fact-hint">{hint}</span> : null}</dd>
  </div>
}

function formatLogTime(value: number): string {
  return formatLocaleTime(value)
}

function EngineOutput({ mode }: { mode: EngineSnapshot['mode'] }): JSX.Element {
  const t = useT()
  const logs = useEngineLogs(true)
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const text = logs.entries.map(entry => `[${formatLogTime(entry.ts)}] ${entry.level.toUpperCase()} ${entry.line}`).join('\n')

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      setCopyStatus('copied')
    } catch {
      setCopyStatus('failed')
    }
  }

  return <details className="engine-disclosure engine-monitor__logs" role="region" aria-label={t('monitoring.logs.title')}>
    <summary>{t('monitoring.logs.title')} <small>{mode === 'remote' ? t('monitoring.logs.remoteEngine') : logs.entries.length ? t('monitoring.logs.count', { count: logs.entries.length }) : t('monitoring.logs.emptyBadge')}</small></summary>
    <div className="engine-disclosure__body">
      {mode === 'remote' ? <p className="engine-monitor__logs-empty">{t('monitoring.logs.remoteHint')}</p> : <>
        <div className="engine-monitor__log-actions">
          <button type="button" className="btn btn--sm" disabled={!logs.entries.length} onClick={() => void copy()}>
            <Icon name={copyStatus === 'copied' ? 'check' : 'copy'} size={14} />{copyStatus === 'copied' ? t('monitoring.logs.copied') : copyStatus === 'failed' ? t('monitoring.logs.copyFailed') : t('monitoring.logs.copy')}
          </button>
          <button type="button" className="btn btn--sm" disabled={!logs.entries.length} onClick={() => {
            clearEngineLogs()
            setCopyStatus('idle')
          }}>{t('monitoring.logs.clear')}</button>
        </div>
        {logs.discarded ? <p className="engine-monitor__logs-note">{t('monitoring.logs.discarded', { count: logs.discarded })}</p> : null}
        <div className="engine-monitor__log-output" role="log" aria-label={t('monitoring.logs.outputAria')}>
          {logs.entries.length ? logs.entries.map(entry => <div key={entry.id} className="engine-monitor__log-line" data-level={entry.level}>
            <time>{formatLogTime(entry.ts)}</time>
            <span>{entry.level.toUpperCase()}</span>
            <code>{entry.line}</code>
          </div>) : <p className="engine-monitor__logs-empty">{t('monitoring.logs.empty')}</p>}
        </div>
      </>}
    </div>
  </details>
}

/** Resource monitoring reuses the existing connection and Work snapshots. */
export function EngineMonitorView({ tasks }: { tasks: readonly SessionTask[] }): JSX.Element {
  const t = useT()
  const { engine } = useApp()
  const snapshot = engine.snapshot
  const state = snapshotState(snapshot)
  const installProgress = installProgressSummary(snapshot)
  const refresh = useRef<(() => Promise<void>) | null>(null)
  const [busy, setBusy] = useState(false)
  const [heartbeat, setHeartbeat] = useState<{ failures: number; threshold: number } | null>(null)
  const { running, waiting } = useMemo(() => {
    let running = 0, waiting = 0
    for (const task of tasks) {
      if (task.archived) continue
      if (task.status === 'running') running += 1
      else if (task.status === 'waiting') waiting += 1
    }
    return { running, waiting }
  }, [tasks])

  return <div className="work-page work-page--monitor">
    <div className="work-page__inner">
      <header className="engine-monitor__heading">
        <div><span className="engine-monitor__eyebrow">{t('monitoring.eyebrow')}</span><h1>{t('monitoring.title')}</h1></div>
        <div className="engine-resource__heading-actions" role="group" aria-label={t('monitoring.actionsAria')}>
          <button type="button" className="btn btn--sm engine-monitor__refresh-all" disabled={busy || snapshot.phase !== 'ready'} aria-busy={busy} onClick={() => void refresh.current?.()}>
            <Icon name="refresh" size={14} />{busy ? t('monitoring.sampling') : t('monitoring.refreshAll')}
          </button>
        </div>
      </header>

      <dl className="engine-monitor__overview" role="region" aria-label={t('monitoring.overview.aria')}>
        <div className="engine-monitor__status" data-state={state}>
          <dt>{t('monitoring.overview.status')}</dt><dd><span className="engine-monitor__status-dot" aria-hidden="true" />{connectionLabel(snapshot)}<span className="engine-monitor__status-mode"> · {snapshot.mode === 'embedded' ? t('monitoring.overview.localEngine') : t('monitoring.overview.otherEngine')}</span></dd>
        </div>
        <Fact label="PID" value={snapshot.mode === 'embedded' && snapshot.phase === 'ready' && snapshot.pid ? String(snapshot.pid) : '—'} hint={snapshot.mode === 'remote' ? t('monitoring.overview.pidRemote') : snapshot.adopted ? t('monitoring.overview.pidAdopted') : snapshot.pid && snapshot.phase === 'ready' ? t('monitoring.overview.pidSpawned') : t('monitoring.overview.pidNone')} />
        <Fact label={t('monitoring.overview.port')} value={snapshot.port ? String(snapshot.port) : '—'} hint={portDescription(snapshot)} />
        <Fact label={t('monitoring.overview.activeTasks')} value={String(running)} hint={t('monitoring.overview.waitingTasks', { count: waiting })} busy={running > 0} />
        <Fact label={t('monitoring.overview.version')} value={snapshot.phase === 'ready' ? snapshot.version || t('monitoring.common.unknown') : '—'} hint={snapshot.buildId || undefined} />
        <Fact label={t('monitoring.overview.consecutiveFailures')} value={heartbeat ? `${heartbeat.failures} / ${heartbeat.threshold}` : '—'} hint={t('monitoring.overview.consecutiveFailuresHint')} />
      </dl>

      {installProgress ? <div className="engine-monitor__install" role="status" aria-live="polite">
        <div className="engine-monitor__install-head">
          <span>{installProgress.message}</span>
          {installProgress.percent !== null ? <span className="engine-monitor__install-percent">{installProgress.percent}%</span> : null}
        </div>
        <div
          className="engine-monitor__install-track"
          role="progressbar"
          aria-label={t('monitoring.overview.installProgressAria')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={installProgress.percent ?? undefined}
        >
          <div className="engine-monitor__install-fill" style={{ width: `${installProgress.percent ?? 100}%` }} />
        </div>
      </div> : null}
      {connectionDescription(snapshot) ? <p className="sg__note" role="status">{connectionDescription(snapshot)}</p> : null}
      {snapshot.error ? <div className="engine-monitor__error" role="alert"><Icon name="alert-circle" size={14} /><ErrorText message={snapshot.error} fallback={t('monitoring.overview.errorFallback')} /></div> : null}

      <EngineResourceHealth snapshot={snapshot} refreshRef={refresh} onBusy={setBusy} onHeartbeat={setHeartbeat} />

      <EngineOutput mode={snapshot.mode} />

      <details className="engine-disclosure engine-monitor__identity" role="region" aria-label={t('monitoring.identity.aria')}>
        <summary>{t('monitoring.identity.summary')} <span className="engine-disclosure__hint" data-open="false">{t('monitoring.identity.expand')}</span><span className="engine-disclosure__hint" data-open="true">{t('monitoring.identity.collapse')}</span></summary>
        <div className="engine-disclosure__body">
          <dl>
            <div><dt>{t('monitoring.identity.instance')}</dt><dd>{snapshot.phase === 'ready' ? snapshot.instanceId || '—' : '—'}</dd></div>
            <div><dt>{t('monitoring.identity.databaseFile')}</dt><dd title={snapshot.phase === 'ready' && snapshot.mode === 'embedded' ? snapshot.dataDir || undefined : undefined}>{snapshot.mode === 'remote' ? t('monitoring.identity.remoteUnavailable') : snapshot.phase === 'ready' ? snapshot.dataDir || '—' : '—'}</dd></div>
            <div><dt>{t('monitoring.identity.runtimeSource')}</dt><dd>{snapshot.mode === 'remote' || snapshot.phase === 'ready' ? runtimeSourceLabel(snapshot) : '—'}</dd></div>
            <div><dt>{t('monitoring.identity.updatedAt')}</dt><dd>{formatTime(snapshot.updatedAt)}</dd></div>
          </dl>
        </div>
      </details>
    </div>
  </div>
}
