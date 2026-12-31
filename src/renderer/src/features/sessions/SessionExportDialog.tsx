import { useEffect, useState, type JSX } from 'react'
import type { SessionExportEstimate } from '@shared/session-portability'
import { getEngineStorageKey, getExpectedEngine } from '@renderer/core/engine/source'
import { toast } from '@renderer/core/toast'
import { Dialog } from '@renderer/ui/Dialog'
import { ErrorText } from '@renderer/ui/ErrorText'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { getSessionState } from './state'
import { collectClientShellMetadata, formatBundleBytes } from './session-portability'
import { useT } from '@renderer/core/i18n'
import './session-portability.css'

export function SessionExportDialog({
  sessionId,
  onClose
}: {
  sessionId: string
  onClose: () => void
}): JSX.Element {
  const t = useT()
  const source = getEngineStorageKey()
  const task = getSessionState(source).tasks.find(item => item.id === sessionId)

  const [includeWorkspace, setIncludeWorkspace] = useState(false)
  const [includeScratch, setIncludeScratch] = useState(true)
  const [includeSubagents, setIncludeSubagents] = useState(true)
  const [includeMedia, setIncludeMedia] = useState(true)
  const [includeDeliverables, setIncludeDeliverables] = useState(true)
  const [includeSessionMemory, setIncludeSessionMemory] = useState(true)
  const [passphrase, setPassphrase] = useState('')
  const [confirmPassphrase, setConfirmPassphrase] = useState('')

  const [estimate, setEstimate] = useState<SessionExportEstimate | null>(null)
  const [loadingEstimate, setLoadingEstimate] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoadingEstimate(true)
    setError(null)
    void window.aether.sessionPortability.estimate({
      expectedEngine: getExpectedEngine(),
      sessionId,
      includeWorkspace,
      includeScratch,
      includeSubagents,
      includeMedia,
      includeDeliverables,
      includeSessionMemory
    }).then(data => {
      if (!cancelled) setEstimate(data)
    }).catch((err: unknown) => {
      if (!cancelled) setError(err instanceof Error ? err.message : String(err))
    }).finally(() => {
      if (!cancelled) setLoadingEstimate(false)
    })
    return () => { cancelled = true }
  }, [sessionId, includeWorkspace, includeScratch, includeSubagents, includeMedia, includeDeliverables, includeSessionMemory])

  const hasProjectWorkspace = estimate?.workspaceKind === 'project' || Boolean(task?.workspacePath)
  const title = task?.title || estimate?.title || sessionId

  const handleExport = async (): Promise<void> => {
    if (exporting) return
    if (passphrase && passphrase !== confirmPassphrase) {
      setError(t('sessions.export.passphraseMismatch'))
      return
    }
    setExporting(true)
    setError(null)
    try {
      const clientMetadata = await collectClientShellMetadata(source, sessionId)
      const result = await window.aether.sessionPortability.exportBundle({
        expectedEngine: getExpectedEngine(),
        sessionId,
        suggestedTitle: title,
        includeWorkspace,
        includeScratch,
        includeSubagents,
        includeMedia,
        includeDeliverables,
        includeSessionMemory,
        passphrase: passphrase || undefined,
        clientMetadata
      })
      if (!result.exported) return
      const sizePart = result.sizeBytes !== undefined ? t('sessions.export.sizePart', { size: formatBundleBytes(result.sizeBytes) }) : ''
      const savedPath = result.filePath
      toast.success(t('sessions.export.exported', { sizePart }), {
        durationMs: 6000,
        ...(savedPath
          ? {
              action: {
                label: t('sessions.export.revealLocation'),
                onClick: () => { void window.aether.fs.reveal(savedPath).catch(() => undefined) }
              }
            }
          : {})
      })
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setExporting(false)
    }
  }

  return (
    <Dialog
      open
      title={t('sessions.export.title')}
      width={500}
      closeDisabled={exporting}
      onClose={onClose}
      footer={
        <>
          <span className="session-portability__footer-meta">
            {loadingEstimate
              ? t('sessions.export.estimating')
              : estimate
                ? t('sessions.export.estimatedSize', { size: formatBundleBytes(estimate.estimatedBundleBytes) })
                : ''}
          </span>
          <button type="button" className="btn" disabled={exporting} onClick={onClose}>
            {t('action.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={exporting || loadingEstimate}
            onClick={() => { void handleExport() }}
          >
            {exporting ? t('sessions.export.exporting') : t('sessions.export.submit')}
          </button>
        </>
      }
    >
      <div className="session-portability">
        <div className="session-portability__summary">
          <div className="session-portability__summary-head">
            <span className="session-portability__title" title={title}>{title}</span>
            <span className="session-portability__badge">.aether-session</span>
          </div>
          {loadingEstimate && !estimate ? (
            <div className="session-portability__hint" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Spinner size={13} /> {t('sessions.export.scanning')}
            </div>
          ) : estimate ? (
            <div className="session-portability__stats">
              <span className="session-portability__stat">{t('sessions.export.statMessages', { count: estimate.messageCount })}</span>
              {estimate.subagentCount > 0 && <span className="session-portability__stat">{t('sessions.export.statSubagents', { count: estimate.subagentCount })}</span>}
              {estimate.artifactCount > 0 && <span className="session-portability__stat">{t('sessions.export.statDeliverables', { count: estimate.artifactCount })}</span>}
              {estimate.mediaCount > 0 && <span className="session-portability__stat">{t('sessions.export.statMedia', { count: estimate.mediaCount })}</span>}
              <span className="session-portability__stat">{t('sessions.export.statContext', { size: formatBundleBytes(estimate.contextBytes) })}</span>
            </div>
          ) : null}
        </div>

        <div className="session-portability__section">
          <label className="session-portability__option">
            <input
              type="checkbox"
              checked={includeWorkspace}
              disabled={exporting || !hasProjectWorkspace}
              onChange={event => setIncludeWorkspace(event.target.checked)}
            />
            <span className="session-portability__option-body">
              <span className="session-portability__option-label">
                <span>{t('sessions.export.includeWorkspace')}</span>
                {hasProjectWorkspace && estimate ? (
                  <span className="session-portability__hint">
                    {t('sessions.export.workspaceStats', { count: estimate.workspaceFileCount, size: formatBundleBytes(estimate.workspaceBytes) })}
                  </span>
                ) : null}
              </span>
              <span className="session-portability__hint">
                {hasProjectWorkspace
                  ? t('sessions.export.workspaceHintProject')
                  : t('sessions.export.workspaceHintStandalone')}
              </span>
            </span>
          </label>
          {(estimate?.workspacePath || task?.workspacePath) ? (
            <div className="session-portability__path" title={estimate?.workspacePath || task?.workspacePath || ''}>
              <Icon name="folder-outline" size={14} />
              <span className="session-portability__path-text">{estimate?.workspacePath || task?.workspacePath}</span>
            </div>
          ) : null}
        </div>

        <details className="session-portability__details">
          <summary>
            <span>{t('sessions.export.moreOptions')}</span>
            <Icon name="chevron-down" size={14} />
          </summary>
          <div className="session-portability__details-body">
            <label className="session-portability__option">
              <input type="checkbox" checked={includeScratch} disabled={exporting} onChange={e => setIncludeScratch(e.target.checked)} />
              <span className="session-portability__option-body">
                <span className="session-portability__option-label">{t('sessions.export.includeScratch')}</span>
              </span>
            </label>
            <label className="session-portability__option">
              <input type="checkbox" checked={includeSubagents} disabled={exporting} onChange={e => setIncludeSubagents(e.target.checked)} />
              <span className="session-portability__option-body">
                <span className="session-portability__option-label">{t('sessions.export.includeSubagents')}</span>
              </span>
            </label>
            <label className="session-portability__option">
              <input type="checkbox" checked={includeDeliverables} disabled={exporting} onChange={e => setIncludeDeliverables(e.target.checked)} />
              <span className="session-portability__option-body">
                <span className="session-portability__option-label">{t('sessions.export.includeDeliverables')}</span>
              </span>
            </label>
            <label className="session-portability__option">
              <input type="checkbox" checked={includeMedia} disabled={exporting} onChange={e => setIncludeMedia(e.target.checked)} />
              <span className="session-portability__option-body">
                <span className="session-portability__option-label">{t('sessions.export.includeMedia')}</span>
              </span>
            </label>
            <label className="session-portability__option">
              <input type="checkbox" checked={includeSessionMemory} disabled={exporting} onChange={e => setIncludeSessionMemory(e.target.checked)} />
              <span className="session-portability__option-body">
                <span className="session-portability__option-label">{t('sessions.export.includeMemory')}</span>
              </span>
            </label>

            <div className="session-portability__field" style={{ marginTop: 4 }}>
              <label htmlFor="session-export-passphrase">{t('sessions.export.passphraseLabel')}</label>
              <input
                id="session-export-passphrase"
                type="password"
                className="ui-input"
                placeholder={t('sessions.export.passphrasePlaceholder')}
                value={passphrase}
                disabled={exporting}
                onChange={e => setPassphrase(e.target.value)}
              />
            </div>
            {passphrase ? (
              <div className="session-portability__field">
                <label htmlFor="session-export-passphrase-confirm">{t('sessions.export.confirmPassphraseLabel')}</label>
                <input
                  id="session-export-passphrase-confirm"
                  type="password"
                  className="ui-input"
                  placeholder={t('sessions.export.confirmPassphrasePlaceholder')}
                  value={confirmPassphrase}
                  disabled={exporting}
                  onChange={e => setConfirmPassphrase(e.target.value)}
                />
              </div>
            ) : null}
          </div>
        </details>

        {estimate?.warnings?.length ? (
          <div className="session-portability__notice">
            <Icon name="info" size={15} />
            <ul className="session-portability__warnings">
              {estimate.warnings.map((w, i) => <li key={i}>{w}</li>)}
            </ul>
          </div>
        ) : null}

        {error ? <ErrorText message={error} /> : null}
      </div>
    </Dialog>
  )
}
