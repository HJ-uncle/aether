import { useEffect, useRef, useState, type JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import { formatDateTime, formatInteger, t as tr, useT } from '@renderer/core/i18n'
import { observeIndex, reactivateProject } from '@renderer/core/engine/codegraph-activation'
import { requestOrThrow } from '@renderer/core/engine/client'
import { getEngineSource, getExpectedEngine } from '@renderer/core/engine/source'
import { isSharedGitWorkspace, normalizeGitWorkspaceKey } from '@renderer/core/git/work-repository-selection'
import type { SessionController } from '../sessions/session-presentation'
import './codegraph-settings.css'

interface Status {
  root: string
  initialized: boolean
  indexing: boolean
  run?: { phase: string; error?: string; progress?: { current: number; total: number } }
  stats?: { fileCount: number; nodeCount: number; edgeCount: number; dbSizeBytes: number }
  sync?: { enabled?: boolean; watching: boolean; syncing: boolean; pending: boolean; error?: string; lastSyncAt?: number | string }
}
type Action = 'auto' | 'sync' | 'index' | 'retry' | 'read'
type CodeGraphNote =
  | null
  | { kind: 'autoEnabled' }
  | { kind: 'autoDisabled' }
  | { kind: 'synced'; filesChanged: number; durationMs: number }
  | { kind: 'upToDate' }
  | { kind: 'indexUpdated' }

export function CodeGraphSettingsView({ controller }: { controller: SessionController }): JSX.Element {
  const t = useT()
  const { ready } = useApp()
  const path = controller.workspacePath
  const sessionId = controller.activeTask?.id
  const source = getEngineSource()
  const projectKey = path && isSharedGitWorkspace(path) ? normalizeGitWorkspaceKey(path) : path
  return <section className="cg-page">
    <p>{t('settings.codegraph.intro')}</p>
    {!ready ? <p>{t('settings.codegraph.connectEngineFirst')}</p> : !path || !sessionId ? <p>{t('settings.codegraph.openProjectFirst')}</p> :
      <Project key={JSON.stringify([source, projectKey])} {...{ source, path, pathKey: projectKey ?? path, sessionId }} />}
  </section>
}

function Project({ source, path, pathKey, sessionId }: { source: number; path: string; pathKey: string; sessionId: string }): JSX.Element {
  const t = useT()
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const [expectedEngine] = useState(getExpectedEngine)
  const [status, setStatus] = useState<Status>()
  const [failure, setFailure] = useState<{ action: Action; message: string }>()
  const [busy, setBusy] = useState<Action>()
  const [note, setNote] = useState<CodeGraphNote>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const perform = useRef<(action: Action) => void>(() => {})
  useEffect(() => {
    let disposed = false
    let working = false
    let generation = 0
    let snapshot: Status | undefined
    let building = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const live = (): boolean => !disposed && source === getEngineSource()
    const body = (): { path: string; sessionId: string } => ({ path, sessionId: sessionIdRef.current })
    const post = <T,>(action: string, extra = {}): Promise<T> => requestOrThrow<T>({ method: 'POST', path: `/codegraph/${action}`, expectedEngine, body: { ...body(), ...extra } })
    async function run(action: Action): Promise<void> {
      if (!live() || working) return
      const token = ++generation
      clearTimeout(timer)
      if (action !== 'read') { working = true; setBusy(action); setNote(null) }
      let stage = action
      try {
        if (action === 'auto') {
          const result = await post<{ enabled: boolean }>('auto', { enabled: !snapshot?.sync?.enabled })
          await reactivateProject(source, path, sessionIdRef.current)
          if (live()) setNote(result.enabled ? { kind: 'autoEnabled' } : { kind: 'autoDisabled' })
        } else if (action === 'retry') {
          // A lease refresh alone cannot restart a degraded watcher.
          if (snapshot?.sync?.enabled && snapshot.sync.error) await post('auto', { enabled: true })
          await reactivateProject(source, path, sessionIdRef.current)
        } else if (action === 'sync') {
          const result = await post<{ filesChanged: number; durationMs: number }>('sync')
          if (live()) setNote(result.filesChanged ? { kind: 'synced', filesChanged: result.filesChanged, durationMs: result.durationMs } : { kind: 'upToDate' })
        } else if (action === 'index') {
          const result = await post<{ started: boolean; alreadyRunning?: boolean; alreadyInitialized?: boolean }>('index', { force: !!snapshot?.initialized })
          if (!result.started && !result.alreadyRunning && !result.alreadyInitialized) throw new Error(tr('settings.codegraph.error.startIndex'))
          building = true
          observeIndex(source, path, sessionIdRef.current, true)
        }
        if (!live()) return
        stage = 'read'
        const next = await requestOrThrow<Status>({ method: 'GET', path: '/codegraph/status', query: body(), expectedEngine })
        if (!live() || generation !== token) return
        if (building || next.indexing) observeIndex(source, path, sessionIdRef.current, next.indexing)
        if (building && !next.indexing && next.initialized && next.run?.phase !== 'failed') setNote({ kind: 'indexUpdated' })
        building = next.indexing
        snapshot = next
        setStatus(next)
        setFailure(undefined)
        const active = next.indexing || next.sync?.syncing || next.sync?.pending
        if (active || next.sync?.enabled) timer = setTimeout(() => void run('read'), active ? 1500 : 10000)
      } catch (error) {
        if (live() && token === generation) setFailure({ action: stage, message: error instanceof Error ? error.message : tr('settings.codegraph.error.requestFailed') })
      } finally {
        if (live() && token === generation) { working = false; setBusy(undefined) }
      }
    }
    perform.current = action => void run(action)
    void run('read')
    return () => { disposed = true; clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, pathKey, expectedEngine])
  useEffect(() => {
    if (!note) return undefined
    const timer = setTimeout(() => setNote(null), 3800)
    return () => clearTimeout(timer)
  }, [note])

  const sync = status?.sync
  const stats = status?.stats
  const legacy = typeof sync?.enabled !== 'boolean'
  const indexed = status?.initialized
  const indexing = status?.indexing
  const blocked = !!busy || !!indexing || !!sync?.syncing
  const failedBuild = !indexing && status?.run?.phase === 'failed'
  const problem = failure?.message || (failedBuild ? status?.run?.error || t('settings.codegraph.state.failed') : sync?.error)
  const state = failure?.action === 'read' ? t('settings.codegraph.state.unknown')
    : !status ? t('settings.codegraph.state.loading')
    : indexing ? t('settings.codegraph.state.indexing')
    : failedBuild ? t('settings.codegraph.state.failed')
    : !indexed ? t('settings.codegraph.state.uncreated')
    : sync?.syncing || busy === 'sync' ? t('settings.codegraph.state.syncing')
    : sync?.error ? t('settings.codegraph.state.syncError')
    : sync?.pending ? t('settings.codegraph.state.pendingSync')
    : legacy ? t('settings.codegraph.state.created')
    : !sync?.enabled ? t('settings.codegraph.state.manual')
    : sync.watching && sync.lastSyncAt ? t('settings.codegraph.state.synced')
    : t('settings.codegraph.state.waitingWatch')
  const noteText = !note ? ''
    : note.kind === 'autoEnabled' ? t('settings.codegraph.note.autoEnabled')
    : note.kind === 'autoDisabled' ? t('settings.codegraph.note.autoDisabled')
    : note.kind === 'synced' ? t('settings.codegraph.note.synced', { count: note.filesChanged, durationMs: note.durationMs })
    : note.kind === 'upToDate' ? t('settings.codegraph.note.upToDate')
    : t('settings.codegraph.note.indexUpdated')
  const root = status?.root || path
  const progress = status?.run?.progress
  const time = sync?.lastSyncAt ? new Date(sync.lastSyncAt) : null
  const build = (): void => { if (indexed) dialog.current?.showModal(); else perform.current('index') }
  const retry = failure?.action ?? (failedBuild ? 'index' : 'retry')
  const statItems: Array<{ key: string; label: string; value?: string | number }> = [
    { key: 'files', label: t('settings.codegraph.stat.files'), value: stats?.fileCount },
    { key: 'symbols', label: t('settings.codegraph.stat.symbols'), value: stats?.nodeCount },
    { key: 'edges', label: t('settings.codegraph.stat.edges'), value: stats?.edgeCount },
    { key: 'size', label: t('settings.codegraph.stat.size'), value: stats?.dbSizeBytes == null ? undefined : `${(stats.dbSizeBytes / 1048576).toFixed(1)} MB` }
  ]
  return <>
    <article className="cg-card cg-card--hero">
      <header>
        <div className="cg-icon" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><path strokeLinejoin="round" d="M3 6a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>
        </div>
        <div className="cg-name" title={root}><strong>{root.split(/[\\/]/).filter(Boolean).at(-1) || root}</strong><small>{root}</small></div>
        <div className="cg-state"><span className="cg-state__badge">{state}</span>{time && Number.isFinite(time.getTime()) && <small>{t('settings.codegraph.lastSync', { time: formatDateTime(time) })}</small>}</div>
      </header>
      {problem && <div role="alert"><span>{problem}</span><button disabled={!!busy} onClick={() => retry === 'index' ? build() : perform.current(retry)}>{t('settings.codegraph.retry')}</button></div>}
      {status && <footer>
        <span role="status">{indexing && progress?.total ? `${progress.current} / ${progress.total}` : noteText}</span>
        {indexed && <button disabled={blocked || failure?.action === 'read'} onClick={build}>{t('settings.codegraph.rebuild')}</button>}
        {(!indexed || !legacy) && <button className="cg-outline" disabled={blocked || failure?.action === 'read'} onClick={() => indexed ? perform.current('sync') : build()}>{indexed ? t('settings.codegraph.syncNow') : t('settings.codegraph.createIndex')}</button>}
      </footer>}
    </article>
    {indexed && <dl className="cg-stats">{statItems.map(item => <div key={item.key} className="cg-stat-card"><dt>{item.label}</dt><dd>{typeof item.value === 'number' ? formatInteger(item.value) : (item.value ?? '—')}</dd></div>)}</dl>}
    {indexed && !legacy && <div className="cg-card cg-card--auto">
      <div className="cg-auto"><div>{t('settings.codegraph.autoUpdate.label')}<small>{t('settings.codegraph.autoUpdate.description')}</small></div>
        <button role="switch" aria-label={t('settings.codegraph.autoUpdate.label')} aria-checked={!!sync?.enabled} disabled={blocked || failure?.action === 'read'} onClick={() => perform.current('auto')} /></div>
    </div>}
    <p>{indexed && legacy ? t('settings.codegraph.footer.legacy') : t('settings.codegraph.footer.default')}</p>
    <dialog ref={dialog} aria-label={t('settings.codegraph.rebuild')}><h3>{t('settings.codegraph.rebuildDialog.title')}</h3><p>{t('settings.codegraph.rebuildDialog.body')}</p>
      <footer><button autoFocus onClick={() => dialog.current?.close()}>{t('settings.codegraph.rebuildDialog.cancel')}</button><button className="cg-outline" disabled={blocked} onClick={() => { dialog.current?.close(); perform.current('index') }}>{t('settings.codegraph.rebuildDialog.confirm')}</button></footer>
    </dialog>
  </>
}
