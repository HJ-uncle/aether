import { useCallback, useEffect, useState, type JSX } from 'react'
import type {
  SessionBundleInspection,
  SessionBundleWorkspaceMode,
  SessionImportPickResult
} from '@shared/session-portability'
import { getEngineStorageKey, getExpectedEngine, isRemoteEngine } from '@renderer/core/engine/source'
import { toast } from '@renderer/core/toast'
import { pickFolder } from '@renderer/core/workspace/fs-client'
import { Dialog } from '@renderer/ui/Dialog'
import { ErrorText } from '@renderer/ui/ErrorText'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import {
  applyImportedSessionToClient,
  captureClientRollbackSnapshot,
  collectRegisteredProjectPaths,
  formatBundleBytes,
  rollbackImportedSessionInClient
} from './session-portability'
import { useT, type CoreMessageKey } from '@renderer/core/i18n'
import './session-portability.css'

const PLAN_LABEL_KEYS: Record<SessionBundleInspection['workspacePlan']['kind'], { titleKey: CoreMessageKey; badgeKey: CoreMessageKey; fast?: boolean }> = {
  'local-direct-ref': { titleKey: 'sessions.import.plan.localDirectRef.title', badgeKey: 'sessions.import.plan.localDirectRef.badge', fast: true },
  'smart-relink': { titleKey: 'sessions.import.plan.smartRelink.title', badgeKey: 'sessions.import.plan.smartRelink.badge', fast: true },
  materialize: { titleKey: 'sessions.import.plan.materialize.title', badgeKey: 'sessions.import.plan.materialize.badge' },
  'scratch-only': { titleKey: 'sessions.import.plan.scratchOnly.title', badgeKey: 'sessions.import.plan.scratchOnly.badge' },
  skip: { titleKey: 'sessions.import.plan.skip.title', badgeKey: 'sessions.import.plan.skip.badge' }
}

export function SessionImportDialog({
  initialFile,
  onOpenSession,
  onClose
}: {
  initialFile?: SessionImportPickResult
  onOpenSession: (sessionId: string) => void
  onClose: () => void
}): JSX.Element {
  const t = useT()
  const source = getEngineStorageKey()
  const [picked, setPicked] = useState<SessionImportPickResult | null>(initialFile?.filePath ? initialFile : null)
  const [passphrase, setPassphrase] = useState('')
  const [submittedPassphrase, setSubmittedPassphrase] = useState<string | undefined>(undefined)
  const [workspaceMode, setWorkspaceMode] = useState<SessionBundleWorkspaceMode>('auto')
  const [targetWorkspaceDir, setTargetWorkspaceDir] = useState<string | undefined>(undefined)
  const [overwriteWorkspaceFiles, setOverwriteWorkspaceFiles] = useState(false)
  const [asCopy, setAsCopy] = useState(false)
  const [forceOverwriteRunning, setForceOverwriteRunning] = useState(false)

  const [inspection, setInspection] = useState<SessionBundleInspection | null>(null)
  const [inspecting, setInspecting] = useState(false)
  const [importing, setImporting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const chooseFile = useCallback(async () => {
    setError(null)
    try {
      const result = await window.aether.sessionPortability.pickImportBundle()
      if (result.canceled || !result.filePath) return
      setPicked(result)
      setSubmittedPassphrase(undefined)
      setPassphrase('')
      setWorkspaceMode('auto')
      setTargetWorkspaceDir(undefined)
      setOverwriteWorkspaceFiles(false)
      setAsCopy(false)
      setForceOverwriteRunning(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  // If opened without a pre-selected file, trigger native picker once.
  useEffect(() => {
    if (picked?.filePath) return
    let cancelled = false
    void window.aether.sessionPortability.pickImportBundle().then(result => {
      if (cancelled) return
      if (result.canceled || !result.filePath) {
        onClose()
      } else {
        setPicked(result)
      }
    }).catch((err: unknown) => {
      if (!cancelled) setError(err instanceof Error ? err.message : String(err))
    })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Fast pre-flight inspection whenever file or options change.
  useEffect(() => {
    if (!picked?.filePath) return
    let cancelled = false
    setInspecting(true)
    setError(null)
    void window.aether.sessionPortability.inspectBundle({
      expectedEngine: getExpectedEngine(),
      filePath: picked.filePath,
      passphrase: submittedPassphrase,
      workspaceMode,
      targetWorkspaceDir,
      overwriteWorkspaceFiles,
      registeredProjectPaths: collectRegisteredProjectPaths(source)
    }).then(data => {
      if (cancelled) return
      setInspection(data)
      if (data.existingSession.exists && data.existingSession.isRunning) {
        setAsCopy(true)
      }
    }).catch((err: unknown) => {
      if (!cancelled) setError(err instanceof Error ? err.message : String(err))
    }).finally(() => {
      if (!cancelled) setInspecting(false)
    })
    return () => { cancelled = true }
  }, [picked?.filePath, submittedPassphrase, workspaceMode, targetWorkspaceDir, overwriteWorkspaceFiles, source])

  const handleChooseTargetDir = async (): Promise<void> => {
    if (isRemoteEngine()) return
    const dir = await pickFolder()
    if (!dir) return
    setTargetWorkspaceDir(dir)
    setWorkspaceMode('materialize')
  }

  const handleImport = async (): Promise<void> => {
    if (!picked?.filePath || !inspection || importing) return
    if (inspection.needsPassphrase && !submittedPassphrase) {
      setError(t('sessions.import.needPassphrase'))
      return
    }
    setImporting(true)
    setError(null)
    try {
      const targetSessionId = inspection.session.sessionId
      const rollbackSnapshot = !asCopy
        ? await captureClientRollbackSnapshot(source, targetSessionId)
        : null

      const result = await window.aether.sessionPortability.importBundle({
        expectedEngine: getExpectedEngine(),
        filePath: picked.filePath,
        passphrase: submittedPassphrase,
        workspaceMode,
        targetWorkspaceDir,
        overwriteWorkspaceFiles,
        asCopy,
        forceOverwriteRunning,
        registeredProjectPaths: collectRegisteredProjectPaths(source)
      })

      await applyImportedSessionToClient(source, result, {
        fallbackTitle: inspection.session.title,
        onOpen: onOpenSession
      })

      const planBadgeKey = PLAN_LABEL_KEYS[result.workspacePlan.kind]?.badgeKey
      const planBadge = planBadgeKey ? t(planBadgeKey) : ''
      const summaryMsg = result.overwroteExisting
        ? t('sessions.import.overwrote', { badge: planBadge })
        : t('sessions.import.imported', { badge: planBadge })

      const snapshotForUndo = rollbackSnapshot ?? {
        sessionId: result.sessionId,
        previousTask: null,
        previousCanvasSerialized: null,
        wasActive: false
      }

      toast.success(summaryMsg, {
        durationMs: result.backupAvailable ? 10_000 : 4000,
        ...(result.backupAvailable
          ? {
              action: {
                label: t('sessions.import.undo'),
                onClick: () => {
                  void rollbackImportedSessionInClient(source, result.txId, snapshotForUndo, {
                    onOpen: onOpenSession
                  }).then(() => {
                    toast.info(t('sessions.import.undone'))
                  }).catch((err: unknown) => {
                    toast.error(err instanceof Error ? err.message : String(err))
                  })
                }
              }
            }
          : {})
      })
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setImporting(false)
    }
  }

  const planInfo = inspection ? PLAN_LABEL_KEYS[inspection.workspacePlan.kind] : null
  const blockedByRunning = Boolean(
    inspection?.existingSession.exists &&
    inspection.existingSession.isRunning &&
    !asCopy &&
    !forceOverwriteRunning
  )
  const canConfirm = Boolean(
    picked?.filePath &&
    inspection &&
    !inspection.needsPassphrase &&
    !inspecting &&
    !importing &&
    !blockedByRunning
  )

  return (
    <Dialog
      open
      title={t('sessions.import.title')}
      width={540}
      closeDisabled={importing}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" disabled={importing} onClick={() => { void chooseFile() }}>
            {t('sessions.import.reselect')}
          </button>
          <span className="session-portability__footer-meta">
            {picked?.sizeBytes !== undefined ? formatBundleBytes(picked.sizeBytes) : ''}
          </span>
          <button type="button" className="btn" disabled={importing} onClick={onClose}>
            {t('action.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={!canConfirm}
            onClick={() => { void handleImport() }}
          >
            {importing ? t('sessions.import.importing') : inspection?.existingSession.exists && !asCopy ? t('sessions.import.overwriteAndImport') : t('sessions.import.confirmImport')}
          </button>
        </>
      }
    >
      <div className="session-portability">
        {!picked?.filePath || (inspecting && !inspection) ? (
          <div className="session-portability__loading">
            <Spinner size={15} />
            <span>{t('sessions.import.inspecting')}</span>
          </div>
        ) : inspection ? (
          <>
            <div className="session-portability__summary">
              <div className="session-portability__summary-head">
                <span className="session-portability__title" title={inspection.session.title || inspection.session.sessionId}>
                  {inspection.session.title || inspection.session.sessionId}
                </span>
                {inspection.encrypted ? (
                  <span className="session-portability__badge">
                    <Icon name="shield" size={12} /> {t('sessions.import.encrypted')}
                  </span>
                ) : null}
              </div>
              <div className="session-portability__stats">
                <span className="session-portability__stat">{t('sessions.export.statMessages', { count: inspection.session.messageCount })}</span>
                {inspection.session.subagentCount > 0 && <span className="session-portability__stat">{t('sessions.export.statSubagents', { count: inspection.session.subagentCount })}</span>}
                {inspection.session.artifactCount > 0 && <span className="session-portability__stat">{t('sessions.export.statDeliverables', { count: inspection.session.artifactCount })}</span>}
                {inspection.session.mediaCount > 0 && <span className="session-portability__stat">{t('sessions.export.statMedia', { count: inspection.session.mediaCount })}</span>}
                <span className="session-portability__stat">{t('sessions.import.statSource', { platform: inspection.source.platform, arch: inspection.source.arch })}</span>
              </div>
            </div>

            {inspection.needsPassphrase ? (
              <div className="session-portability__section">
                <div className="session-portability__section-head">
                  <span>{t('sessions.import.encryptedHeading')}</span>
                </div>
                <div className="session-portability__input-row">
                  <input
                    type="password"
                    className="ui-input"
                    placeholder={t('sessions.import.passphrasePlaceholder')}
                    value={passphrase}
                    disabled={inspecting || importing}
                    onChange={e => setPassphrase(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && passphrase) setSubmittedPassphrase(passphrase)
                    }}
                    autoFocus
                  />
                  <button
                    type="button"
                    className="btn btn--primary"
                    disabled={!passphrase || inspecting}
                    onClick={() => setSubmittedPassphrase(passphrase)}
                  >
                    {t('sessions.import.unlock')}
                  </button>
                </div>
              </div>
            ) : (
              <>
                {inspection.existingSession.exists ? (
                  <div className="session-portability__section">
                    <div className="session-portability__section-head">
                      <span>{t('sessions.import.existingDetected')}</span>
                      <span className="session-portability__badge session-portability__badge--warn">
                        {inspection.existingSession.isRunning ? t('sessions.import.existingRunning') : t('sessions.import.existingWillOverwrite')}
                      </span>
                    </div>
                    <div className="session-portability__segmented">
                      <button
                        type="button"
                        className="session-portability__choice"
                        aria-pressed={!asCopy}
                        disabled={importing || inspection.existingSession.isRunning}
                        onClick={() => setAsCopy(false)}
                      >
                        <span className="session-portability__choice-title">{t('sessions.import.overwriteChoice')}</span>
                        <span className="session-portability__choice-desc">
                          {inspection.existingSession.isRunning
                            ? t('sessions.import.overwriteRunningHint')
                            : t('sessions.import.overwriteHint')}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="session-portability__choice"
                        aria-pressed={asCopy}
                        disabled={importing}
                        onClick={() => setAsCopy(true)}
                      >
                        <span className="session-portability__choice-title">{t('sessions.import.copyChoice')}</span>
                        <span className="session-portability__choice-desc">{t('sessions.import.copyHint')}</span>
                      </button>
                    </div>
                  </div>
                ) : null}

                <div className="session-portability__section">
                  <div className="session-portability__section-head">
                    <span>{t('sessions.import.workspaceStrategy')}</span>
                    {planInfo ? (
                      <span className={`session-portability__badge${planInfo.fast ? ' session-portability__badge--fast' : ''}`}>
                        {t(planInfo.badgeKey)}
                      </span>
                    ) : null}
                  </div>
                  <span className="session-portability__hint">{inspection.workspacePlan.reason}</span>

                  {inspection.workspacePlan.targetPath ? (
                    <div className="session-portability__path" title={inspection.workspacePlan.targetPath}>
                      <Icon name="folder-outline" size={14} />
                      <span className="session-portability__path-text">{inspection.workspacePlan.targetPath}</span>
                      {!isRemoteEngine() && inspection.workspace.included && inspection.workspace.kind === 'project' ? (
                        <button
                          type="button"
                          className="btn"
                          style={{ height: 24, padding: '0 8px', fontSize: 12 }}
                          disabled={importing || inspecting}
                          onClick={() => { void handleChooseTargetDir() }}
                        >
                          {t('sessions.import.changeDirectory')}
                        </button>
                      ) : null}
                    </div>
                  ) : null}

                  {inspection.workspacePlan.kind === 'local-direct-ref' && inspection.workspace.included ? (
                    <label className="session-portability__option">
                      <input
                        type="checkbox"
                        checked={overwriteWorkspaceFiles}
                        disabled={importing || inspecting}
                        onChange={e => setOverwriteWorkspaceFiles(e.target.checked)}
                      />
                      <span className="session-portability__option-body">
                        <span className="session-portability__option-label">
                          {t('sessions.import.overwriteFilesLabel', { count: inspection.workspace.fileCount })}
                        </span>
                        <span className="session-portability__hint">
                          {t('sessions.import.overwriteFilesHint')}
                        </span>
                      </span>
                    </label>
                  ) : null}

                  {inspection.workspace.kind === 'project' ? (
                    <label className="session-portability__option">
                      <input
                        type="checkbox"
                        checked={workspaceMode === 'skip'}
                        disabled={importing || inspecting}
                        onChange={e => setWorkspaceMode(e.target.checked ? 'skip' : 'auto')}
                      />
                      <span className="session-portability__option-body">
                        <span className="session-portability__option-label">{t('sessions.import.skipWorkspace')}</span>
                      </span>
                    </label>
                  ) : null}
                </div>
              </>
            )}

            {inspection.warnings.length > 0 ? (
              <div className="session-portability__notice session-portability__notice--warn">
                <Icon name="warning" size={15} />
                <ul className="session-portability__warnings">
                  {inspection.warnings.map((w, i) => <li key={i}>{w}</li>)}
                </ul>
              </div>
            ) : null}
          </>
        ) : null}

        {error ? <ErrorText message={error} /> : null}
      </div>
    </Dialog>
  )
}
