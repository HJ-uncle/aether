import { useEffect, useState, type JSX } from 'react'
import type { EngineSnapshot } from '@shared/ipc'
import type { EngineImportProgress, EngineRuntimeCatalog } from '@shared/engine-import'
import { formatDateTime, t as tr, useT } from '@renderer/core/i18n'
import { Select } from '@renderer/ui/Select'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { toast } from '@renderer/core/toast'
import { accountErrorMessage } from '../account/account-errors'
import { SettingsDisclosure, SettingsRow } from './SettingsGroup'

export function EngineLocalRuntimeSettings({ snapshot, embeddedApplied, locked, configChanged, busy, setBusy, onPendingChange }: {
  snapshot: EngineSnapshot; embeddedApplied: boolean; locked: boolean; configChanged: boolean; busy: boolean
  setBusy: (busy: boolean) => void; onPendingChange: (pending: boolean) => void
}): JSX.Element {
  const t = useT()
  const [catalog, setCatalog] = useState<EngineRuntimeCatalog | null>(null)
  const [selected, setSelected] = useState('')
  const [progress, setProgress] = useState<EngineImportProgress | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    void window.aether.engine.getLocalRuntimes().then(result => {
      if (live) { setCatalog(result); setSelected(result.activeId ?? '') }
    }).catch(() => { if (live) setError(tr('settings.engine.runtime.error.loadFailed')) })
    const off = window.aether.engine.onImportProgress(value => {
      if (!live) return
      if (value.phase === 'ready') {
        setProgress(null)
        toast.success(tr('settings.engine.runtime.imported'))
        return
      }
      setProgress(value)
    })
    return () => { live = false; off() }
  }, [])
  const runtime = catalog?.runtimes.find(item => item.id === selected)
  const active = catalog?.activeId ?? ''
  const pending = !!catalog && selected !== active
  const willRestart = embeddedApplied && snapshot.mode === 'embedded' && snapshot.phase === 'ready' && !snapshot.adopted
  const blocked = willRestart && configChanged
  const canImport = catalog?.canImport === true
  const usingSelected = !pending && willRestart && (runtime
    ? snapshot.runtimeSource === 'imported' && snapshot.buildId === runtime.buildId : snapshot.runtimeSource !== 'imported')
  useEffect(() => {
    onPendingChange(pending && !willRestart)
    return () => onPendingChange(false)
  }, [pending, willRestart, onPendingChange])
  const versionHint = pending ? blocked ? t('settings.engine.runtime.hint.applyFirst')
    : willRestart ? t('settings.engine.runtime.hint.willRestart') : t('settings.engine.runtime.hint.selectFirst')
    : usingSelected ? t('settings.engine.runtime.hint.running') : willRestart ? t('settings.engine.runtime.hint.selectedCheckDetails')
    : t('settings.engine.runtime.hint.selectedNextStart')
  const change = async (action: 'import' | 'activate' | 'delete'): Promise<void> => {
    if (locked || busy || (action === 'import' && !canImport) || (action === 'activate' && (!pending || blocked))) return
    setBusy(true)
    setError('')
    try {
      if (action === 'activate' && willRestart && !(await confirmDialog({
        title: t('settings.engine.runtime.confirmActivate.title'),
        body: t('settings.engine.runtime.confirmActivate.body'),
        confirmText: t('settings.engine.runtime.confirmActivate.confirm')
      }))) return
      if (action === 'delete' && (!runtime || !(await confirmDialog({
        title: t('settings.engine.runtime.confirmDelete.title'),
        body: t('settings.engine.runtime.confirmDelete.body', { name: runtime.name, version: runtime.version }),
        confirmText: t('settings.engine.runtime.confirmDelete.confirm'),
        danger: true
      })))) return
      setProgress(null)
      let nextSelection: string | undefined
      if (action === 'import') {
        const imported = await window.aether.engine.importLocalRuntime()
        if (!imported) return
        nextSelection = imported.id
      } else if (action === 'activate') await window.aether.engine.activateLocalRuntime(selected || null)
      else await window.aether.engine.deleteLocalRuntime(selected)
      const result = await window.aether.engine.getLocalRuntimes()
      setCatalog(result); setSelected(nextSelection ?? result.activeId ?? '')
    } catch (cause) {
      setError(accountErrorMessage(cause, t('settings.engine.runtime.error.updateFailed')))
    } finally { setBusy(false) }
  }
  return <>
    {catalog && (canImport ? <SettingsRow label={t('settings.engine.runtime.package.label')} description={t('settings.engine.runtime.package.description')}>
      <button className="btn" type="button" disabled={locked || busy} onClick={() => void change('import')}>{t('settings.engine.runtime.package.importButton')}</button>
    </SettingsRow> : <SettingsRow label={t('settings.engine.runtime.install.label')} description={t('settings.engine.runtime.install.description')} />)}
    {progress && progress.phase !== 'idle' && progress.phase !== 'error' && progress.phase !== 'ready' && <div className={`engine-runtime__progress is-${progress.phase}`} role="status">
      <span>{progress.message}</span><small>{t('settings.engine.runtime.filesCount', { count: progress.files })}</small>
    </div>}
    {catalog && catalog.runtimes.length > 0 && <>
      <SettingsRow label={t('settings.engine.runtime.version.label')} description={versionHint}>
        <Select value={selected} options={[{ value: '', label: t('settings.engine.runtime.version.default') }, ...catalog.runtimes.map(item => ({ value: item.id, label: `${item.name === item.fileName ? item.version : `${item.version} · ${item.name}`} · ${item.buildId.slice(7, 15)}` }))]}
          onChange={value => { setSelected(value); setProgress(null); setError('') }} disabled={locked || busy} ariaLabel={t('settings.engine.runtime.version.selectAria')} className="engine-runtime__select" width={320} />
      </SettingsRow>
      {runtime && <SettingsDisclosure title={t('settings.engine.runtime.info.title')}><dl className="kv engine-connection__kv">
        <dt>{t('settings.engine.runtime.info.build')}</dt><dd>{runtime.buildId}</dd><dt>{t('settings.engine.runtime.info.file')}</dt><dd>{runtime.fileName}</dd><dt>{t('settings.engine.runtime.info.importedAt')}</dt><dd>{formatDateTime(runtime.importedAt)}</dd>
      </dl></SettingsDisclosure>}
      {pending && <div className="engine-runtime__actions">
        <button className="btn" type="button" disabled={locked || busy || blocked} onClick={() => void change('activate')}>
          {willRestart
            ? selected ? t('settings.engine.runtime.action.useAndRestart') : t('settings.engine.runtime.action.restoreDefaultAndRestart')
            : selected ? t('settings.engine.runtime.action.use') : t('settings.engine.runtime.action.useDefault')}
        </button>
        {runtime && <button className="btn btn--danger-ghost" type="button" disabled={locked || busy} onClick={() => void change('delete')}>{t('settings.engine.runtime.action.delete')}</button>}
      </div>}
    </>}
    {error && <InlineNotice className="engine-connection__error" tone="error" onDismiss={() => setError('')}>{error}</InlineNotice>}
  </>
}
