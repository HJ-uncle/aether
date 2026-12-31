import { useEffect, useRef, useState, type JSX } from 'react'
import { t as translate, useT } from '@renderer/core/i18n'
import { requestOrThrow } from '@renderer/core/engine/client'
import { getEngineSource, getExpectedEngine } from '@renderer/core/engine/source'
import { installPluginImport, type PluginImport, type PluginRecord } from '@renderer/core/engine/plugins'
import { Icon } from '@renderer/ui/icons'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { ErrorText } from '@renderer/ui/ErrorText'
import { defaultImportPermissions, permissionLabelOf } from './plugin-permission-groups'
import './plugin-archive-import.css'

type ImportRow = { key: number; fileName: string; job?: PluginImport; selected: boolean; error?: string; confirmOriginChange?: boolean }
type PreviewItem = { fileName: string; import?: PluginImport; error?: string }
const MAX_PLUGINS = 20
const message = (error: unknown): string => error instanceof Error ? error.message : String(error)
const installable = (job?: PluginImport): boolean => Boolean(job?.manifest && (job.status === 'prepared' || (job.status === 'failed' && job.failureStage === 'install')))
function statusLabel(status: string, t: ReturnType<typeof useT>): string {
  switch (status) {
    case 'preparing': return t('plugins.archiveImport.status.preparing')
    case 'prepared': return t('plugins.archiveImport.status.prepared')
    case 'installing': return t('plugins.archiveImport.status.installing')
    case 'installed': return t('plugins.archiveImport.status.installed')
    case 'failed': return t('plugins.archiveImport.status.failed')
    case 'cancelled': return t('plugins.archiveImport.status.cancelled')
    case 'unknown': return t('plugins.archiveImport.status.unknown')
    default: return t('plugins.archiveImport.status.unknown')
  }
}

function conflicts(rows: ImportRow[], plugins: PluginRecord[], t: ReturnType<typeof useT>): Map<number, string> {
  const existing = new Set(plugins.map(plugin => plugin.id)), seen = new Set<string>(), result = new Map<number, string>()
  for (const row of rows) {
    const id = row.job?.manifest?.id
    if (!id) continue
    if (row.job?.status === 'installed') { seen.add(id); continue }
    if (seen.has(id)) {
      result.set(row.key, t('plugins.archiveImport.conflict.duplicate'))
    } else if (existing.has(id)) {
      // Allow same-origin upgrade; only block foreign-origin replacement until explicitly confirmed.
      const upgrade = row.job?.upgradeInfo
      if (upgrade && !upgrade.sameOrigin && !row.confirmOriginChange) {
        result.set(row.key, t('plugins.archiveImport.conflict.foreignOrigin'))
      }
    }
    if (installable(row.job)) seen.add(id)
  }
  return result
}

function readArchive(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = () => reject(new Error(translate('plugins.archiveImport.error.readFailed')))
    reader.onabort = () => reject(new Error(translate('plugins.archiveImport.error.readAborted')))
    reader.readAsDataURL(file)
  })
}

/** ZIP previews are independent jobs: an invalid file never discards successful siblings. */
export function PluginArchiveImport({ format, plugins, onBusyChange, onInstalled, onDone }: {
  format: 'native' | 'remark'
  plugins: PluginRecord[]
  onBusyChange: (busy: boolean) => void
  onInstalled: (plugin: { id: string; name: string }) => void
  onDone: () => void
}): JSX.Element {
  const t = useT()
  const connection = useRef({ source: getEngineSource(), expectedEngine: getExpectedEngine() }).current
  const mounted = useRef(true), working = useRef(false), nextKey = useRef(0), input = useRef<HTMLInputElement>(null)
  const ownedJobs = useRef(new Set<string>()), installingJobs = useRef(new Set<string>())
  const [files, setFiles] = useState<File[]>([]), [rows, setRows] = useState<ImportRow[]>([])
  const [busy, setBusy] = useState(false), [progress, setProgress] = useState(''), [error, setError] = useState('')
  const [expanded, setExpanded] = useState<Set<number>>(new Set())
  const current = (): boolean => mounted.current && connection.source === getEngineSource()
  const reportInstalled = (plugin: { id: string; name: string }): void => {
    if (connection.source === getEngineSource()) onInstalled(plugin)
  }
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (connection.source === getEngineSource()) {
        onBusyChange(false)
        for (const jobId of ownedJobs.current) if (!installingJobs.current.has(jobId)) {
          void requestOrThrow({ method: 'DELETE', path: `/plugins/imports/${encodeURIComponent(jobId)}`, expectedEngine: connection.expectedEngine }).catch(() => { /* The engine retains a recoverable receipt if disconnected. */ })
        }
      }
    }
  }, [connection, onBusyChange])
  const blocked = conflicts(rows, plugins, t)
  const candidates = rows.filter(row => installable(row.job) && !blocked.has(row.key))
  const selected = candidates.filter(row => row.selected)
  const installed = rows.filter(row => row.job?.status === 'installed').length
  const failed = rows.filter(row => row.error || row.job?.status === 'failed' || row.job?.status === 'unknown').length
  const allSelected = candidates.length > 0 && selected.length === candidates.length
  const update = (key: number, patch: Partial<ImportRow>): void => { if (current()) setRows(previous => previous.map(row => row.key === key ? { ...row, ...patch } : row)) }
  const operate = async (action: () => Promise<void>): Promise<void> => {
    if (working.current || !current()) return
    working.current = true; setBusy(true); onBusyChange(true); setError('')
    try { await action() } catch (cause) { if (current()) setError(message(cause)) }
    finally { working.current = false; if (current()) { setBusy(false); onBusyChange(false) } }
  }
  const discardPreviews = async (): Promise<void> => {
    const failures: string[] = []
    for (const jobId of ownedJobs.current) {
      if (!current()) return
      const path = `/plugins/imports/${encodeURIComponent(jobId)}`
      try {
        await requestOrThrow({ method: 'DELETE', path, expectedEngine: connection.expectedEngine })
        ownedJobs.current.delete(jobId)
      } catch (cause) {
        if (!current()) return
        try {
          const { import: job } = await requestOrThrow<{ import: PluginImport }>({ method: 'GET', path, expectedEngine: connection.expectedEngine })
          if (connection.source !== getEngineSource()) return
          if (job.status !== 'installed' && job.status !== 'cancelled') throw cause
          ownedJobs.current.delete(jobId)
          if (job.status === 'installed' && job.manifest) reportInstalled({ id: job.manifest.id, name: job.manifest.name })
          if (!current()) return
        } catch (failure) { failures.push(message(failure)) }
      }
    }
    if (failures.length && current()) throw new Error(t('plugins.archiveImport.error.discardFailed', { count: failures.length, detail: failures[0] }))
  }
  const selectFiles = async (next: File[]): Promise<void> => {
    await discardPreviews()
    if (!current()) return
    setRows([]); setExpanded(new Set()); setProgress(''); setError(''); setFiles([])
    if (next.length > MAX_PLUGINS || next.reduce((total, file) => total + file.size, 0) > 50 * 1024 * 1024) {
      setError(t('plugins.archiveImport.error.tooManyTotal'))
      if (input.current) input.current.value = ''
      return
    }
    setFiles(next)
    if (next.length > 0) await previewFiles(next)
  }
  const previewFiles = async (targetFiles: File[]): Promise<void> => {
    await discardPreviews()
    if (!current()) return
    setRows([]); setExpanded(new Set())
    let count = 0
    for (let index = 0; index < targetFiles.length && current(); index++) {
      const file = targetFiles[index]
      setProgress(t('plugins.archiveImport.progress.reading', { current: index + 1, total: targetFiles.length, name: file.name }))
      try {
        if (count >= MAX_PLUGINS) throw new Error(t('plugins.archiveImport.error.batchLimit'))
        if (!file.name.toLowerCase().endsWith('.zip')) throw new Error(t('plugins.archiveImport.error.notZip'))
        if (file.size > 20 * 1024 * 1024) throw new Error(t('plugins.archiveImport.error.fileTooLarge'))
        const base64 = await readArchive(file)
        if (!current()) return
        const response = await requestOrThrow<{ imports: PreviewItem[] }>({ method: 'POST', path: '/plugins/imports/preview-batch', expectedEngine: connection.expectedEngine,
          body: { type: 'zip', base64, format, maxPlugins: MAX_PLUGINS - count } })
        if (!current()) {
          // Navigation doesn't abort IPC. A late preview still owns staged
          // sources on the captured engine, even though its UI has gone away.
          for (const item of response.imports ?? []) {
            if (connection.source !== getEngineSource()) break
            if (item.import && item.import.status !== 'installed') await requestOrThrow({ method: 'DELETE', path: `/plugins/imports/${encodeURIComponent(item.import.jobId)}`, expectedEngine: connection.expectedEngine }).catch(() => {})
          }
          return
        }
        if (!Array.isArray(response?.imports) || !response.imports.length || response.imports.length > MAX_PLUGINS - count) throw new Error(t('plugins.archiveImport.error.invalidPreview'))
        count += response.imports.length
        for (const item of response.imports) if (item.import && item.import.status !== 'installed') ownedJobs.current.add(item.import.jobId)
        const added = response.imports.map(item => ({ key: nextKey.current++, fileName: response.imports.length === 1 ? file.name : `${file.name} / ${item.fileName}`,
          job: item.import, selected: installable(item.import), error: item.error ?? item.import?.error }))
        setRows(previous => [...previous, ...added])
      } catch (cause) {
        if (current()) setRows(previous => [...previous, { key: nextKey.current++, fileName: file.name, selected: false, error: message(cause) }])
      }
    }
    if (current()) setProgress(t('plugins.archiveImport.progress.previewDone'))
  }
  const preview = async (): Promise<void> => previewFiles(files)
  const refreshRow = async (row: ImportRow): Promise<PluginImport | undefined> => {
    if (!row.job || !current()) return
    const { import: job } = await requestOrThrow<{ import: PluginImport }>({ method: 'GET', path: `/plugins/imports/${encodeURIComponent(row.job.jobId)}`, expectedEngine: connection.expectedEngine })
    if (job.status === 'installed' && job.manifest) { ownedJobs.current.delete(job.jobId); reportInstalled({ id: job.manifest.id, name: job.manifest.name }) }
    if (!current()) return
    update(row.key, { job, error: job.error, selected: installable(job) })
    return job
  }
  const install = async (mode: 'enable' | 'draft' = 'enable'): Promise<void> => {
    let completed = 0, errors = 0
    for (const [index, row] of selected.entries()) {
      if (!current() || !row.job?.manifest) return
      const isUpgrade = Boolean(row.job.upgradeInfo)
      setProgress(t(isUpgrade ? 'plugins.archiveImport.progress.upgrading' : 'plugins.archiveImport.progress.installing', { current: index + 1, total: selected.length, name: row.job.manifest.name }))
      update(row.key, { job: { ...row.job, status: 'installing' }, error: undefined })
      installingJobs.current.add(row.job.jobId)
      try {
        const requested = row.job.manifest.permissions?.requested ?? []
        const grantedPermissions = mode === 'enable'
          ? (row.job.upgradeInfo?.sameOrigin
            ? [...new Set([...row.job.upgradeInfo.diff.retained, ...defaultImportPermissions(row.job.upgradeInfo.diff.added)])]
            : defaultImportPermissions(requested))
          : undefined
        const plugin = await installPluginImport(row.job.jobId, {
          mode,
          ...(grantedPermissions ? { grantedPermissions } : {}),
          ...(isUpgrade ? { allowUpgrade: true } : {}),
          ...(row.confirmOriginChange ? { confirmOriginChange: true } : {}),
        })
        ownedJobs.current.delete(row.job.jobId)
        reportInstalled(plugin)
        if (!current()) return
        update(row.key, { job: { ...row.job, status: 'installed', error: undefined }, selected: false, error: undefined })
        completed++
      } catch (cause) {
        if (!current()) {
          if (connection.source === getEngineSource()) await requestOrThrow({ method: 'DELETE', path: `/plugins/imports/${encodeURIComponent(row.job.jobId)}`, expectedEngine: connection.expectedEngine }).catch(() => {})
          return
        }
        // A lost response can arrive after the engine committed. Reconcile the
        // durable receipt before offering retry so completed jobs aren't replayed.
        try {
          const job = await refreshRow(row)
          if (!current()) return
          if (job?.status === 'installed') { completed++; continue }
          update(row.key, { error: job?.error || message(cause) })
        } catch {
          update(row.key, { job: { ...row.job, status: 'unknown' }, selected: false, error: t('plugins.archiveImport.error.unknownResult', { message: message(cause) }) })
        }
        errors++
      } finally {
        installingJobs.current.delete(row.job.jobId)
        if (!current() && connection.source === getEngineSource() && ownedJobs.current.has(row.job.jobId)) {
          await requestOrThrow({ method: 'DELETE', path: `/plugins/imports/${encodeURIComponent(row.job.jobId)}`, expectedEngine: connection.expectedEngine }).catch(() => {})
          ownedJobs.current.delete(row.job.jobId)
        }
      }
    }
    if (current()) {
      setProgress(errors
        ? t('plugins.archiveImport.progress.summaryWithErrors', { completed, errors })
        : t('plugins.archiveImport.progress.summary', { completed }))
      if (rows.length === 1 && completed === 1) onDone()
    }
  }
  const retryOnly = selected.length > 0 && selected.every(row => row.job?.status === 'failed')
  return <div className="plugin-archive-import">
    <div className="plugin-archive-import__picker">
      <label className="btn" htmlFor="plugin-archive-files"><Icon name="archive" size={16} />{t('plugins.archiveImport.pickZip')}</label>
      <input ref={input} id="plugin-archive-files" className="plugin-archive-import__file" type="file" multiple accept=".zip,application/zip" aria-label={t('plugins.archiveImport.fileInputAria')} disabled={busy} onChange={event => { const next = Array.from(event.target.files ?? []); void operate(() => selectFiles(next)) }} />
      <span title={files.map(file => file.name).join('\n')}>{files.length === 1 ? files[0].name : files.length ? t('plugins.archiveImport.selectedFilesCount', { count: files.length }) : t('plugins.archiveImport.multiHint')}</span>
      <button type="button" className="btn" disabled={busy || !files.length || installed > 0} onClick={() => { void operate(preview) }}>{t('plugins.common.previewPlugin')}</button>
    </div>
    <p className="work-plugins__note">{t(format === 'native' ? 'plugins.archiveImport.note.native' : 'plugins.archiveImport.note.remark')}</p>
    {error ? <InlineNotice className="work-plugins__feedback is-error" tone="error" onDismiss={() => setError('')}>{error}</InlineNotice> : null}
    {progress ? <InlineNotice className="plugin-archive-import__progress" aria-live="polite" onDismiss={!busy ? () => setProgress('') : undefined}>{progress}</InlineNotice> : null}
    {rows.length > 0 ? <>
      <div className="plugin-archive-import__list-heading"><label><input type="checkbox" aria-label={t('plugins.archiveImport.selectAllAria')} disabled={busy || !candidates.length} checked={allSelected} ref={node => { if (node) node.indeterminate = selected.length > 0 && !allSelected }} onChange={event => { const checked = event.target.checked; setRows(previous => previous.map(row => ({ ...row, selected: !blocked.has(row.key) && installable(row.job) && checked }))) }} />{t('plugins.archiveImport.selectAll')}</label><span>{t('plugins.archiveImport.summary.selected', { count: selected.length })}{installed ? t('plugins.archiveImport.summary.installed', { count: installed }) : ''}{failed ? t('plugins.archiveImport.summary.failed', { count: failed }) : ''}</span></div>
      <ul className="plugin-archive-import__list" aria-label={t('plugins.archiveImport.listAria')}>
        {rows.map(row => {
          const job = row.job, conflict = blocked.get(row.key), name = job?.manifest?.name ?? row.fileName
          const detail = conflict || row.error || job?.error
          const canSelect = installable(job) && !conflict
          return <li key={row.key} data-plugin-id={job?.manifest?.id}>
            <div className="plugin-archive-import__row">
              <input type="checkbox" aria-label={t('plugins.archiveImport.selectItemAria', { name })} disabled={busy || !canSelect} checked={Boolean(canSelect && row.selected)} onChange={event => update(row.key, { selected: event.target.checked })} />
              <Icon name="puzzle" size={16} />
              <h3 title={name}>{name}</h3><span className="plugin-archive-import__version">{job?.manifest?.version}</span>
              <span className={`work-plugins__status work-plugins__status--${conflict ? 'conflict' : row.error ? 'failed' : job?.status ?? 'failed'}`}>{conflict ? t('plugins.archiveImport.status.skipped') : job ? statusLabel(job.status, t) : t('plugins.archiveImport.status.unreadable')}</span>
              {job?.manifest ? <button type="button" className="btn btn--ghost btn--icon" aria-label={t('plugins.archiveImport.detailAria', { name })} aria-expanded={expanded.has(row.key)} aria-controls={`plugin-import-detail-${row.key}`} onClick={() => setExpanded(previous => { const next = new Set(previous); if (next.has(row.key)) next.delete(row.key); else next.add(row.key); return next })}><Icon name={expanded.has(row.key) ? 'chevron-down' : 'chevron-right'} size={14} /></button> : null}
              {job && job.status !== 'installed' ? <button type="button" className="btn btn--ghost btn--icon" aria-label={t('plugins.archiveImport.refreshAria', { name })} title={t('plugins.archiveImport.refreshTitle')} disabled={busy} onClick={() => { void operate(async () => { await refreshRow(row) }) }}><Icon name="refresh" size={14} /></button> : null}
            </div>
            {detail ? <div className={`plugin-archive-import__detail${conflict ? '' : ' is-error'}`}>
              {conflict || <ErrorText message={detail} fallback={t('plugins.archiveImport.error.installFallback')} />}
            </div> : null}
            {job?.manifest && expanded.has(row.key) ? <div id={`plugin-import-detail-${row.key}`} className="plugin-archive-import__expanded"><p>{job.manifest.description}</p><p>{t('plugins.archiveImport.meta', { id: job.manifest.id, tools: job.manifest.tools.map(tool => tool.name).join(t('plugins.common.listSep')) })}</p><p>{row.fileName}</p>{job.upgradeInfo ? <div className="work-plugins__upgrade-badge"><strong>{job.upgradeInfo.sameOrigin ? t('plugins.archiveImport.upgrade.sameOrigin', { from: job.upgradeInfo.existingVersion, to: job.manifest.version }) : t('plugins.archiveImport.upgrade.foreignOrigin', { from: job.upgradeInfo.existingVersion })}</strong>{job.upgradeInfo.diff.added.length ? <p>{t('plugins.archiveImport.upgrade.addedPermissions', { permissions: job.upgradeInfo.diff.added.map(id => permissionLabelOf(id).title).join(t('plugins.common.listSep')) })}</p> : <p>{t('plugins.archiveImport.upgrade.noAddedPermissions')}</p>}{!job.upgradeInfo.sameOrigin ? <label className="work-plugins__confirm-origin"><input type="checkbox" checked={Boolean(row.confirmOriginChange)} onChange={event => update(row.key, { confirmOriginChange: event.target.checked, selected: event.target.checked })} /><span>{t('plugins.archiveImport.upgrade.confirmOrigin')}</span></label> : null}</div> : null}{job.requirements ? <pre>{JSON.stringify(job.requirements, null, 2)}</pre> : null}</div> : null}
          </li>
        })}
      </ul>
      <footer className="plugin-archive-import__footer"><span>{t('plugins.archiveImport.footerNote')}</span><div className="work-plugins__actions">{installed > 0 ? <button type="button" className="btn" disabled={busy} onClick={onDone}>{t('plugins.common.done')}</button> : null}<button type="button" className="btn btn--ghost" disabled={busy || !selected.length} onClick={() => { void operate(() => install('draft')) }}>{t('plugins.common.saveAsDraft')}</button><button type="button" className="btn btn--primary" disabled={busy || !selected.length} onClick={() => { void operate(() => install('enable')) }}>{busy ? t('plugins.archiveImport.processing') : rows.length === 1 ? t(rows[0].job?.upgradeInfo ? 'plugins.common.upgradeAndEnable' : 'plugins.common.installAndEnable') : t(retryOnly ? 'plugins.archiveImport.retryWithCount' : 'plugins.archiveImport.installWithCount', { count: selected.length })}</button></div></footer>
    </> : null}
  </div>
}
