import { useEffect, useRef, useState, type JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import { t as tr, useT } from '@renderer/core/i18n'
import {
  EngineConfigFileError,
  collectEngineConfigFields,
  engineConfigContractWarning,
  engineConfigSourceFiles,
  engineConfigValueLabel,
  getEngineConfig,
  getEngineConfigFile,
  saveEngineConfigFile,
  type AetherConfigValidationIssue,
  type EditableAetherConfigScope,
  type EngineConfigDiagnostic,
  type EngineConfigFileResponse,
  type EngineConfigSummary
} from '@renderer/core/engine/config'
import { sameRemoteService } from '@shared/remote-service-url'
import { accountConnectionIssue, connectionDescription, connectionLabel, installProgressSummary, runtimeSourceLabel } from '@renderer/core/engine/connection-status'
import { JsonCodeEditor } from '@renderer/ui/JsonCodeEditor'
import { InlineNotice, useDismissedValue } from '@renderer/ui/InlineNotice'
import { ErrorText } from '@renderer/ui/ErrorText'
import { Spinner } from '@renderer/ui/ui-primitives'
import { accountErrorMessage } from '../account/account-errors'
import { publishAccountState, refreshAccount, requestAccountOnboarding, useAccount } from '../account/account-store'
import { openAppSettings } from './app-settings-navigation'
import { EngineCredentialFields, type SecretDraft } from './EngineCredentialFields'
import { EngineLocalRuntimeSettings } from './EngineLocalRuntimeSettings'
import { connectionEditor, useConnectionEditor } from './engine-connection-editor'
import { Segmented, SettingsContent, SettingsDisclosure, SettingsGroup, SettingsRow, Toggle } from './SettingsGroup'
import './engine-settings.css'
import './settings-pages.css'

const sameAddress = (left: string, right: string): boolean => left.trim() === right.trim() || sameRemoteService(left, right)

export function EngineSettingsView(): JSX.Element {
  const t = useT()
  const { engine, settings: workspaceSettings, userSettings: settings, settingsLoaded, refreshSettings, updateSettings } = useApp()
  const { account } = useAccount()
  const { snapshot } = engine
  const { draft, operation, error } = useConnectionEditor()
  const mode = draft.mode ?? settings.engineMode, port = draft.port ?? String(settings.preferredPort)
  const address = draft.address ?? settings.remoteBaseUrl, autoStart = draft.autoStart ?? settings.autoStartEngine
  const [secretInput, setSecretInput] = useState<SecretDraft | null>(null)
  const secrets: SecretDraft = mode === 'remote' && secretInput?.address === address ? secretInput : { address }
  const [advancedChoice, setAdvanced] = useState<boolean>(), [runtimeBusy, setRuntimeBusy] = useState(false)
  const advanced = advancedChoice ?? (mode === 'embedded' && snapshot.mode === 'embedded' && snapshot.phase === 'error')
  const [versionPending, setVersionPending] = useState(false)
  const [openingAdmin, setOpeningAdmin] = useState(false)
  const [onboardingBusy, setOnboardingBusy] = useState(false)
  const [onboardingError, setOnboardingError] = useState('')
  const engineTargetKey = `${snapshot.instanceId}:${snapshot.baseUrl}:${snapshot.phase}`
  const [adminErrorState, setAdminErrorState] = useState({ target: '', message: '' })
  const adminError = adminErrorState.target === engineTargetKey ? adminErrorState.message : ''
  const openAdmin = async (): Promise<void> => {
    if (openingAdmin) return
    const targetKey = engineTargetKey
    setOpeningAdmin(true); setAdminErrorState({ target: targetKey, message: '' })
    try { const result = await window.aether.engine.openAdmin(); if (!result.ok && mounted.current) setAdminErrorState({ target: targetKey, message: result.message || tr('settings.engine.admin.errorOpen') }) }
    catch { if (mounted.current) setAdminErrorState({ target: targetKey, message: tr('settings.engine.admin.errorOpenRestart') }) }
    finally { if (mounted.current) setOpeningAdmin(false) }
  }
  // A remote probe clears snapshot.baseUrl when the service asks for a user
  // account. Keep the configured candidate address as the account target in
  // that state, otherwise the one-click first-run action disappears exactly
  // when the user needs it.
  const accountTargetAddress = snapshot.phase === 'ready' && snapshot.baseUrl
    ? snapshot.baseUrl
    : mode === 'remote' ? address : ''
  const accountTargetMatches = !!account.serviceUrl && !!accountTargetAddress && (mode === 'remote'
    ? sameRemoteService(account.serviceUrl, accountTargetAddress)
    : account.serviceUrl === accountTargetAddress)
  const firstRunAvailable = accountTargetMatches && account.status !== 'authenticated' && account.bootstrapAvailable === true
  const firstRunNeedsToken = mode === 'remote' && accountTargetMatches && account.status !== 'authenticated' && account.firstRun === true && account.bootstrapRequiresInstanceToken === true
  const bootstrap = async (): Promise<void> => {
    if (onboardingBusy || !firstRunAvailable) return
    setOnboardingBusy(true); setOnboardingError('')
    try {
      const next = await window.aether.account.bootstrap()
      publishAccountState(next)
      requestAccountOnboarding(next)
      openAppSettings('account')
    } catch (cause) {
      if (mounted.current) setOnboardingError(accountErrorMessage(cause, tr('settings.engine.firstRun.error')))
    } finally { if (mounted.current) setOnboardingBusy(false) }
  }
  const [credentialRevision, setCredentialRevision] = useState(0)
  const [configState, setConfigState] = useState<{ key: string; summary?: EngineConfigSummary; error?: string }>()
  const [configRefresh, setConfigRefresh] = useState(0)
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const configReady = settingsLoaded && snapshot.phase === 'ready'
  const configRequestKey = `${snapshot.instanceId}:${snapshot.baseUrl}:${workspaceSettings.lastSessionId.trim()}:${configRefresh}`
  const configLoading = configReady && configState?.key !== configRequestKey
  const configSummary = configReady && configState?.key === configRequestKey ? configState.summary : undefined
  const configError = configReady && configState?.key === configRequestKey ? configState.error || '' : ''
  const configErrorNotice = useDismissedValue(configError, configRequestKey)
  const configContractWarning = configSummary ? engineConfigContractWarning(configSummary) : undefined
  useEffect(() => {
    if (!configReady) return
    let active = true
    void getEngineConfig({ sessionId: workspaceSettings.lastSessionId.trim() || undefined }).then(value => {
      if (active) setConfigState({ key: configRequestKey, summary: value })
    }).catch(cause => {
      if (active) setConfigState({ key: configRequestKey, error: cause instanceof Error ? cause.message : tr('settings.engine.config.errorReadSummary') })
    })
    return () => { active = false }
  }, [configReady, workspaceSettings.lastSessionId, configRequestKey])

  const configChanged = mode !== settings.engineMode || (mode === 'remote'
    ? !sameAddress(address, settings.remoteBaseUrl) || secrets.instanceToken !== undefined
    : Number(port) !== settings.preferredPort)
  const onlyStartupChanged = !configChanged && autoStart !== settings.autoStartEngine
  const dirty = configChanged || onlyStartupChanged
  const matchesLive = snapshot.mode === mode && (mode !== 'remote' || sameAddress(address, snapshot.baseUrl))
  const switching = configChanged || (snapshot.phase === 'ready' && !matchesLive)
  const closing = operation === 'stop' || snapshot.phase === 'stopping'
  const savingPreference = operation === 'apply' && onlyStartupChanged && !snapshot.checkingConnection
  const checking = (operation === 'apply' && !savingPreference) || snapshot.checkingConnection === true
  const connecting = checking || operation === 'restart' || snapshot.phase === 'starting' || snapshot.phase === 'installing'
  const busy = connecting || closing || savingPreference || runtimeBusy || !settingsLoaded
  const accountNeeded = !switching && mode === 'remote' && snapshot.mode === 'remote' && accountConnectionIssue(snapshot)
  const disconnect = !dirty && !switching && snapshot.phase === 'ready'
  const isExternal = snapshot.mode === 'remote' || snapshot.adopted
  const currentTarget = snapshot.baseUrl || (snapshot.phase !== 'idle' && snapshot.mode === 'remote' && settings.engineMode === 'remote' ? settings.remoteBaseUrl : '')
  const action = connecting ? 'cancel' : accountNeeded && !dirty ? 'account' : disconnect ? 'stop' : 'apply'
  const installProgress = installProgressSummary(snapshot)
  const chooseVersionFirst = mode === 'embedded' && versionPending && !onlyStartupChanged && action === 'apply'
  const buttonText = savingPreference ? t('settings.engine.button.saving')
    : closing ? (isExternal ? t('settings.engine.button.disconnecting') : t('settings.engine.button.stopping'))
    : action === 'cancel' ? (snapshot.phase === 'installing' ? t('settings.engine.button.cancelInit') : t('settings.engine.button.cancelConnect'))
    : action === 'account' ? snapshot.connectionIssue === 'http-trust-required' ? t('settings.engine.button.confirmHttpTrust') : t('settings.engine.button.goToLogin')
    : action === 'stop' ? isExternal ? t('settings.engine.button.disconnect') : t('settings.engine.button.stop')
    : chooseVersionFirst && !advanced ? t('settings.engine.button.chooseLocalVersion')
    : onlyStartupChanged ? t('settings.engine.button.apply')
    : switching ? (mode === 'embedded' ? t('settings.engine.button.applyAndStart') : t('settings.engine.button.applyAndConnect'))
    : mode === 'remote' ? t('settings.engine.button.connect') : t('settings.engine.button.start')
  const changeSecrets = (patch: Partial<Omit<SecretDraft, 'address'>>): void => {
    setSecretInput(old => ({ ...(old?.address === address ? old : { address }), ...patch }))
    if (error) connectionEditor.edit({})
  }
  const goToAccount = (): void => {
    // A target change also invalidates any stale account read already in flight.
    void refreshAccount()
    openAppSettings('account')
  }
  const apply = async (): Promise<void> => {
    if (busy) return
    if (chooseVersionFirst) { setAdvanced(true); return }
    const id = connectionEditor.begin('apply')
    if (id === null) return
    try {
      if (onlyStartupChanged) {
        await updateSettings({ autoStartEngine: autoStart })
        if (!connectionEditor.current(id)) return
        connectionEditor.clearDraft()
        connectionEditor.finish(id)
        return
      }
      const parsed = mode === 'embedded' ? Number(port) : settings.preferredPort
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) throw new Error(tr('settings.engine.error.invalidPort'))
      if (mode === 'remote' && !address.trim()) throw new Error(tr('settings.engine.error.missingAddress'))
      const result = await window.aether.engine.applyConnection({ engineMode: mode, preferredPort: parsed,
        remoteBaseUrl: mode === 'remote' ? address.trim() : settings.remoteBaseUrl,
        autoStartEngine: autoStart,
        ...(secrets.instanceToken !== undefined ? { instanceToken: secrets.instanceToken.trim() } : {}) })
      if (!connectionEditor.current(id)) return
      await refreshSettings()
      if (!connectionEditor.current(id)) return
      if (result.phase === 'error' && !accountConnectionIssue(result)) throw new Error(result.error || tr('settings.engine.error.notReady'))
      connectionEditor.clearDraft()
      if (mounted.current) {
        setSecretInput(null); setCredentialRevision(value => value + 1)
      }
      connectionEditor.finish(id)
    } catch (cause) {
      if (!connectionEditor.current(id)) return
      if (mounted.current && mode === 'embedded' && !onlyStartupChanged) setAdvanced(true)
      connectionEditor.finish(id, accountErrorMessage(cause, onlyStartupChanged ? tr('settings.engine.error.saveStartupPref') : tr('settings.engine.error.applyConnection')))
    }
  }
  const lifecycle = async (kind: 'stop' | 'restart'): Promise<void> => {
    const id = connectionEditor.begin(kind)
    if (id === null) return
    try {
      const next = kind === 'stop' ? await window.aether.engine.stop() : await window.aether.engine.restart()
      if (next.phase === 'error' && !accountConnectionIssue(next)) throw new Error(next.error || tr('settings.engine.error.operationIncomplete'))
      await refreshSettings()
      connectionEditor.finish(id)
    } catch (cause) { connectionEditor.finish(id, accountErrorMessage(cause)) }
  }
  return <div className="settings-view settings-view--engine">
    <div className="engine-top-grid">
      <SettingsGroup title={t('settings.engine.connection.groupTitle')} ariaLabel={t('settings.engine.connection.groupAria')}>
      <SettingsContent className="engine-status__content">
        <div className="engine-status__hero" aria-live="polite">
          <span className={`engine-status__dot is-${snapshot.phase}`} aria-hidden="true" />
          <div className="engine-status__hero-copy"><strong>{snapshot.phase === 'ready' ? t('settings.engine.connection.connected') : connectionLabel(snapshot)}</strong>
            <span title={currentTarget || undefined}>{snapshot.phase === 'idle' ? t('settings.engine.connection.noActive') : `${snapshot.mode === 'embedded' ? t('settings.engine.connection.localEngine') : t('settings.engine.connection.otherEngine')}${currentTarget ? ` · ${currentTarget}` : ''}`}</span>
          </div>
        </div>
        {installProgress && <div className="engine-status__install" role="status" aria-live="polite" data-testid="engine-install-progress">
          <div className="engine-status__install-head">
            <span className="engine-status__install-message"><Spinner size={12} />{installProgress.message}</span>
            {installProgress.percent !== null ? <span className="engine-status__install-percent">{installProgress.percent}%</span> : null}
          </div>
          <div
            className="engine-status__install-track"
            role="progressbar"
            aria-label={t('settings.engine.install.progressAria')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={installProgress.percent ?? undefined}
          >
            <div
              className={`engine-status__install-fill${installProgress.percent === null ? ' is-indeterminate' : ''}`}
              style={installProgress.percent !== null ? { width: `${installProgress.percent}%` } : undefined}
            />
          </div>
          <p className="engine-status__install-hint">{t('settings.engine.install.hint')}</p>
        </div>}
        {snapshot.phase === 'error' && (snapshot.mode === 'embedded'
          ? snapshot.error && <p className="engine-connection__error" role="alert"><ErrorText message={snapshot.error} fallback={t('settings.engine.error.localConnectFailed')} /></p>
          : accountConnectionIssue(snapshot)
            ? <p className="engine-connection__note">{snapshot.connectionIssue === 'http-trust-required' ? t('settings.engine.note.httpTrustRequired') : t('settings.engine.note.loginRequired')}</p>
            : snapshot.error && <p className="engine-connection__error" role="alert"><ErrorText message={snapshot.error} fallback={t('settings.engine.error.remoteConnectFailed')} /></p>)}
        {connectionDescription(snapshot) && <p className="sg__note" role="status">{connectionDescription(snapshot)}</p>}
        {snapshot.phase === 'ready' && <SettingsRow label={t('settings.engine.admin.label')} description={isExternal ? t('settings.engine.admin.descExternal') : t('settings.engine.admin.descLocal')}>
          <button className="btn" type="button" data-testid="engine-open-admin" disabled={openingAdmin || busy || dirty || switching} onClick={() => void openAdmin()}>{openingAdmin ? t('settings.engine.admin.opening') : t('settings.engine.admin.openButton')}</button>
        </SettingsRow>}
        {firstRunAvailable && <SettingsRow label={t('settings.engine.firstRun.label')} description={t('settings.engine.firstRun.descAvailable')}>
          <button className="btn btn--primary" type="button" data-testid="engine-first-run" disabled={onboardingBusy || busy || dirty || switching} onClick={() => void bootstrap()}>{onboardingBusy ? t('settings.engine.firstRun.busy') : t('settings.engine.firstRun.button')}</button>
        </SettingsRow>}
        {firstRunNeedsToken && <SettingsRow label={t('settings.engine.firstRun.label')} description={t('settings.engine.firstRun.descNeedsToken')}>
          <button className="btn" type="button" disabled={busy || dirty || switching} onClick={() => { setAdvanced(true); setOnboardingError('') }}>{t('settings.engine.firstRun.configureToken')}</button>
        </SettingsRow>}
        {onboardingError && <InlineNotice className="engine-connection__error" tone="error" onDismiss={() => setOnboardingError('')}>{onboardingError}</InlineNotice>}
        {adminError && <InlineNotice className="engine-connection__error" tone="error" onDismiss={() => setAdminErrorState({ target: engineTargetKey, message: '' })}>{adminError}</InlineNotice>}
        {snapshot.phase === 'ready' && <SettingsDisclosure title={t('settings.engine.details.title')}><dl className="kv engine-connection__kv">
          <dt>{t('settings.engine.details.address')}</dt><dd>{snapshot.baseUrl}</dd><dt>{t('settings.engine.details.version')}</dt><dd>{snapshot.version || '—'}</dd>
          <dt>{t('settings.engine.details.build')}</dt><dd>{snapshot.buildId || '—'}</dd>
          <dt>{t('settings.engine.details.runtimeSource')}</dt><dd>{runtimeSourceLabel(snapshot)}</dd>
          {snapshot.mode === 'embedded' && <><dt>{t('settings.engine.details.pid')}</dt><dd>{snapshot.pid ?? t('settings.engine.details.notProvided')}</dd>
            {snapshot.entryPath && <><dt>{t('settings.engine.details.entryPath')}</dt><dd>{snapshot.entryPath}</dd></>}
            {snapshot.dataDir && <><dt>{t('settings.engine.details.dataDir')}</dt><dd>{snapshot.dataDir}</dd></>}
          </>}
        </dl><button type="button" className="btn" disabled={busy || dirty || switching} onClick={() => void lifecycle('restart')}>{isExternal ? t('settings.engine.button.reconnect') : t('settings.engine.button.restart')}</button></SettingsDisclosure>}
        {snapshot.phase === 'error' && snapshot.mode === 'embedded' && (snapshot.buildId || snapshot.attemptedPort) && <SettingsDisclosure title={t('settings.engine.diagnostics.title')}><dl className="kv engine-connection__kv">
          <dt>{t('settings.engine.diagnostics.preferredPort')}</dt><dd>{snapshot.preferredPort ?? '—'}</dd>
          <dt>{t('settings.engine.diagnostics.attemptedPort')}</dt><dd>{snapshot.attemptedPort ?? '—'}</dd>
          <dt>{t('settings.engine.details.build')}</dt><dd>{snapshot.buildId || '—'}</dd>
          <dt>{t('settings.engine.details.runtimeSource')}</dt><dd>{runtimeSourceLabel(snapshot)}</dd>
        </dl></SettingsDisclosure>}
      </SettingsContent>
    </SettingsGroup>
    <SettingsGroup title={t('settings.engine.summary.groupTitle')} ariaLabel={t('settings.engine.summary.groupAria')}>
      <SettingsContent className="engine-config__content">
        <div className="engine-config__toolbar">
          <p className="sg__note">{t('settings.engine.summary.note')}</p>
          <button type="button" className="btn btn--sm" disabled={configLoading || snapshot.phase !== 'ready'} onClick={() => setConfigRefresh(value => value + 1)}>
            {configLoading ? t('settings.engine.summary.loading') : t('settings.engine.summary.refresh')}
          </button>
        </div>
        {configErrorNotice.visible && <InlineNotice className="engine-connection__error" tone="error" onDismiss={configErrorNotice.dismiss}>{configErrorNotice.value}</InlineNotice>}
        {configLoading && !configSummary ? <p className="sg__note">{t('settings.engine.summary.readingWorkspace')}</p> : null}
        {configSummary ? <SettingsDisclosure title={t('settings.engine.summary.disclosureTitle')} description={t('settings.engine.summary.disclosureDesc')}>
          <div className="engine-config__body">
            {configContractWarning && <p className="sg__note" role="status">{t('settings.engine.summary.contractWarning', { warning: configContractWarning })}</p>}
            <dl className="kv engine-connection__kv">
              <dt>workspace scope</dt><dd>{configSummary.workspace?.scope || '—'}</dd>
              <dt>sessionId</dt><dd>{configSummary.workspace?.sessionId || (configSummary.workspace?.scope === 'session' ? workspaceSettings.lastSessionId : '—')}</dd>
              <dt>workspace root</dt><dd>{configSummary.workspace?.workspaceRoot || configSummary.launchContract?.workspaceRoot || '—'}</dd>
              <dt>binding epoch</dt><dd>{configSummary.workspace?.bindingEpoch || '—'}</dd>
              <dt>{t('settings.engine.summary.bindingStatus')}</dt><dd>{configSummary.workspace?.bound === undefined ? '—' : configSummary.workspace.bound ? t('settings.engine.summary.bound') : t('settings.engine.summary.unbound')}</dd>
            </dl>
            <ConfigFieldsTable summary={configSummary} />
            <ConfigProvenance summary={configSummary} />
            <ConfigDiagnostics summary={configSummary} />
          </div>
        </SettingsDisclosure> : (!configLoading && !configError ? <p className="sg__note">{t('settings.engine.summary.notReady')}</p> : null)}
      </SettingsContent>
    </SettingsGroup>
    </div>
    <AetherConfigFileEditor
      ready={configReady}
      engineTargetKey={engineTargetKey}
      sessionId={workspaceSettings.lastSessionId.trim() || undefined}
      isExternal={isExternal}
      restartDisabled={busy || dirty || switching}
      onSaved={() => setConfigRefresh(value => value + 1)}
      onRestart={() => void lifecycle('restart')}
    />
    <form data-testid="engine-connection-draft" aria-label={t('settings.engine.form.groupTitle')} noValidate onSubmit={event => { event.preventDefault(); if (action === 'apply' && !closing) void apply() }}>
      <SettingsGroup title={t('settings.engine.form.groupTitle')}>
        <div role="radiogroup" aria-label={t('settings.engine.form.sourceAria')} className="engine-connection__choices">
          {([{ value: 'embedded', label: t('settings.engine.form.embeddedLabel'), hint: t('settings.engine.form.embeddedHint') },
            { value: 'remote', label: t('settings.engine.form.remoteLabel'), hint: t('settings.engine.form.remoteHint') }] as const).map(option =>
            <label className="engine-connection__option" key={option.value}>
              <input type="radio" name="engine-source" aria-label={option.label} checked={mode === option.value} disabled={busy}
                onChange={() => { setSecretInput(null); connectionEditor.edit({ mode: option.value }) }} />
              <span><strong>{option.label}</strong><small>{option.hint}</small></span>
            </label>)}
        </div>
        {mode === 'remote' && <>
          <SettingsRow label={t('settings.engine.details.address')}><input className="field__input sg__input sg__input--wide" aria-label={t('settings.engine.details.address')} placeholder="https://aether.example.com"
            inputMode="url" autoCapitalize="none" autoComplete="off" spellCheck={false} value={address} disabled={busy}
            onChange={event => { setSecretInput(null); connectionEditor.edit({ address: event.target.value }) }} /></SettingsRow>
        </>}
        <details className="sg__disclosure engine-connection__advanced" open={advanced} onToggle={event => setAdvanced(event.currentTarget.open)}>
          <summary className="sg__disclosure-summary"><span className="sg__disclosure-title">{t('settings.engine.form.advancedTitle')}</span><span className="sg__disclosure-chevron" aria-hidden="true" /></summary>
          {(advanced || runtimeBusy || versionPending) && <div className="engine-connection__advanced-body">
            <SettingsRow label={t('settings.engine.form.autoStartLabel')}><Toggle checked={autoStart} disabled={busy} onChange={value => connectionEditor.edit({ autoStart: value })} label={t('settings.engine.form.autoStartAria')} /></SettingsRow>
            {mode === 'embedded' ? <>
              <SettingsRow label={t('settings.engine.diagnostics.preferredPort')} description={t('settings.engine.form.preferredPortDesc')}><input className="field__input sg__input sg__input--port" type="number" aria-label={t('settings.engine.diagnostics.preferredPort')} value={port} min={1} max={65535} disabled={busy} onChange={event => connectionEditor.edit({ port: event.target.value })} /></SettingsRow>
              <EngineLocalRuntimeSettings snapshot={snapshot} embeddedApplied={settings.engineMode === 'embedded'} locked={connecting || closing || savingPreference || !settingsLoaded} configChanged={configChanged} busy={runtimeBusy} setBusy={setRuntimeBusy} onPendingChange={setVersionPending} />
            </> : <EngineCredentialFields address={address} secrets={secrets} onChange={changeSecrets} disabled={busy} revision={credentialRevision} />}
          </div>}
        </details>
      </SettingsGroup>
      <div className="engine-connection__actions engine-status__actions">
        {error && <InlineNotice className="engine-connection__error" tone="error" onDismiss={() => connectionEditor.clearError()}>{error}</InlineNotice>}
        {checking && <span role="status" className="engine-connection__progress"><Spinner size={12} />{t('settings.engine.form.checking')}</span>}
        {chooseVersionFirst && advanced && <span className="engine-connection__hint" id="engine-version-choice">{t('settings.engine.form.chooseVersionFirst')}</span>}
        {disconnect && isExternal && !connecting && !closing && <span className="engine-connection__hint">{t('settings.engine.form.disconnectHint')}</span>}
        {disconnect && !connecting && !closing && <button data-testid="engine-connection-restart" type="button" className="btn"
          disabled={busy} onClick={() => void lifecycle('restart')}>{isExternal ? t('settings.engine.button.reconnect') : t('settings.engine.button.restart')}</button>}
        <button data-testid="engine-connection-primary" type={action === 'apply' ? 'submit' : 'button'}
          className={`btn${action === 'account' || action === 'apply' ? ' btn--primary' : ''}`}
          aria-describedby={chooseVersionFirst && advanced ? 'engine-version-choice' : undefined}
          disabled={closing || savingPreference || runtimeBusy || !settingsLoaded || (chooseVersionFirst && advanced)}
          onClick={action === 'apply' ? undefined : () => { if (action === 'account') goToAccount(); else void lifecycle('stop') }}>{buttonText}</button>
      </div>
    </form>
  </div>
}

function ConfigFieldsTable({ summary }: { summary: EngineConfigSummary }): JSX.Element {
  const t = useT()
  const fields = collectEngineConfigFields(summary)
  if (fields.length === 0) return <p className="sg__note">{t('settings.engine.config.noFields')}</p>
  return <div className="engine-config__table-wrap"><table className="engine-config__table"><thead><tr><th>{t('settings.engine.config.colField')}</th><th>value</th><th>source</th><th>locked</th><th>lockedBy</th><th>phase</th><th>mergePolicy</th><th>requirement</th></tr></thead><tbody>
    {fields.map(([name, field]) => <tr key={name}><th scope="row">{name}</th><td>{engineConfigValueLabel(field.value)}</td><td>{field.source || '—'}</td><td>{field.locked === undefined ? '—' : field.locked ? t('settings.engine.common.yes') : t('settings.engine.common.no')}</td><td>{field.lockedBy || '—'}</td><td>{field.phase || '—'}</td><td>{field.mergePolicy || '—'}</td><td>{field.requirementKind || '—'}</td></tr>)}
  </tbody></table></div>
}

function formatConfigSourceLabel(source: { file?: string; directory?: string; warning?: string; truncated?: boolean; [key: string]: unknown }, t: typeof tr): string {
  const base = source.file || source.directory || t('settings.engine.config.unnamedSource')
  const notes: string[] = []
  if (typeof source.ruleCount === 'number') notes.push(t('settings.engine.config.ruleCount', { count: source.ruleCount }))
  if (source.ignored === true) notes.push(t('settings.engine.config.ignored'))
  if (source.truncated === true) notes.push(t('settings.engine.config.truncated'))
  if (source.warning) notes.push(t('settings.engine.config.warningItem', { warning: source.warning }))
  return notes.length ? t('settings.engine.config.sourceWrap', { base, notes: notes.join(t('settings.engine.common.comma')) }) : base
}

function ConfigProvenance({ summary }: { summary: EngineConfigSummary }): JSX.Element {
  const t = useT()
  const groups = [
    ['rules', summary.policy?.sources],
    ['agents', summary.agents?.sources],
    ['instructions', summary.instructions?.sources]
  ] as const
  return <div className="engine-config__provenance">{groups.map(([label, sources]) => <div key={label}><strong>{label}</strong><span>{engineConfigSourceFiles(sources).map((s) => formatConfigSourceLabel(s, t)).join(t('settings.engine.common.listSep')) || t('settings.engine.config.noSources')}</span></div>)}</div>
}

function ConfigDiagnostics({ summary }: { summary: EngineConfigSummary }): JSX.Element | null {
  const t = useT()
  const envDiagnostics = Array.isArray(summary.effective?.environment?.diagnostics)
    ? summary.effective.environment.diagnostics
    : []
  const sourceWarnings: EngineConfigDiagnostic[] = (
    [
      ['rules', summary.policy?.sources],
      ['agents', summary.agents?.sources],
      ['instructions', summary.instructions?.sources]
    ] as const
  ).flatMap(([scope, sources]) =>
    engineConfigSourceFiles(sources)
      .filter((source) => Boolean(source.warning || source.truncated))
      .map((source) => ({
        file: source.file || source.directory,
        scope,
        kind: source.warning ? 'source-warning' : 'source-truncated',
        message: source.warning
          ? `${scope}: ${source.file || source.directory || t('settings.engine.config.unnamedSource')} — ${source.warning}`
          : t('settings.engine.config.sourceTruncatedMsg', { scope, target: source.file || source.directory || t('settings.engine.config.unnamedSource') })
      }))
  )
  const diagnostics = [...envDiagnostics, ...sourceWarnings]
  if (diagnostics.length === 0) return null
  return <div className="engine-config__diagnostics" role="status">
    <strong>{t('settings.engine.config.diagnosticsTitle')}</strong>
    <ul>{diagnostics.map((diagnostic: EngineConfigDiagnostic, index) => <li key={`${diagnostic.file || 'config'}:${diagnostic.key || index}`}>
      {diagnostic.message || `${diagnostic.kind || 'diagnostic'}: ${diagnostic.key || 'unknown'}`}
    </li>)}</ul>
  </div>
}

interface AetherConfigFileEditorProps {
  ready: boolean
  engineTargetKey: string
  sessionId?: string
  isExternal: boolean
  restartDisabled: boolean
  onSaved: () => void
  onRestart: () => void
}

function formatConfigJson(config: Record<string, unknown>): string {
  return JSON.stringify(config, null, 2)
}

function AetherConfigFileEditor({
  ready,
  engineTargetKey,
  sessionId,
  isExternal,
  restartDisabled,
  onSaved,
  onRestart
}: AetherConfigFileEditorProps): JSX.Element {
  const t = useT()
  const [scope, setScope] = useState<EditableAetherConfigScope>('user')
  const [reloadVersion, setReloadVersion] = useState(0)
  const [loadState, setLoadState] = useState<{
    key: string
    file?: EngineConfigFileResponse
    error?: string
  }>()
  const [draft, setDraft] = useState('{}')
  const [baseline, setBaseline] = useState('{}')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saveIssues, setSaveIssues] = useState<AetherConfigValidationIssue[]>([])
  const [saveSuccess, setSaveSuccess] = useState<{
    changed: boolean
    requiresRestart: boolean
    restartKeys: string[]
  } | null>(null)

  const requestKey = `${engineTargetKey}:${sessionId ?? ''}:${scope}:${reloadVersion}`
  const loading = ready && loadState?.key !== requestKey
  const fileInfo = ready && loadState?.key === requestKey ? loadState.file : undefined
  const loadError = ready && loadState?.key === requestKey ? loadState.error ?? '' : ''
  const loadErrorNotice = useDismissedValue(loadError, requestKey)

  useEffect(() => {
    if (!ready) return
    let active = true
    setSaveError(null)
    setSaveIssues([])
    setSaveSuccess(null)
    void getEngineConfigFile(scope, { sessionId })
      .then((file) => {
        if (!active) return
        const formatted = formatConfigJson(file.config)
        setLoadState({ key: requestKey, file })
        setDraft(formatted)
        setBaseline(formatted)
      })
      .catch((cause) => {
        if (!active) return
        setLoadState({
          key: requestKey,
          error: cause instanceof Error ? cause.message : tr('settings.engine.editor.errorRead')
        })
      })
    return () => {
      active = false
    }
  }, [ready, scope, sessionId, requestKey])

  const dirty = draft !== baseline
  const readOnly = !ready || loading || !fileInfo || !fileInfo.canEdit

  const formatDraft = (): void => {
    setSaveError(null)
    setSaveIssues([])
    try {
      const trimmed = draft.trim()
      const parsed = trimmed ? JSON.parse(trimmed) : {}
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setSaveError(tr('settings.engine.editor.errorTopLevelObject'))
        return
      }
      setDraft(JSON.stringify(parsed, null, 2))
    } catch {
      setSaveError(tr('settings.engine.editor.errorJsonFormat'))
    }
  }

  const handleSave = async (): Promise<void> => {
    if (saving || readOnly) return
    setSaveError(null)
    setSaveIssues([])
    setSaveSuccess(null)
    try {
      const trimmed = draft.trim()
      const parsed = trimmed ? JSON.parse(trimmed) : {}
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setSaveError(tr('settings.engine.editor.errorTopLevelObject'))
        return
      }
    } catch {
      setSaveError(tr('settings.engine.editor.errorJsonSave'))
      return
    }
    setSaving(true)
    try {
      const result = await saveEngineConfigFile({ scope, sessionId, rawText: draft })
      const formatted = formatConfigJson(result.config)
      setDraft(formatted)
      setBaseline(formatted)
      setLoadState((previous) =>
        previous?.key === requestKey && previous.file
          ? {
              ...previous,
              file: {
                ...previous.file,
                exists: result.exists,
                effective: result.effective,
                projectConfigMode: result.projectConfigMode,
                config: result.config,
                parseError: result.parseError,
                redactedEnvKeys: result.redactedEnvKeys,
                diagnostics: result.diagnostics
              }
            }
          : previous
      )
      setSaveSuccess({
        changed: result.changed,
        requiresRestart: result.requiresRestart,
        restartKeys: result.restartKeys
      })
      onSaved()
    } catch (cause) {
      if (cause instanceof EngineConfigFileError) {
        setSaveError(cause.message)
        setSaveIssues(cause.issues)
      } else {
        setSaveError(cause instanceof Error ? cause.message : tr('settings.engine.editor.errorSave'))
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsGroup
      title={null}
      ariaLabel={t('settings.engine.editor.title')}
      footer={t('settings.engine.editor.footer')}
    >
      <SettingsDisclosure title={t('settings.engine.editor.title')}>
      <SettingsContent className="engine-config__content">
        <div className="engine-config-editor__header">
          <div role="group" aria-label={t('settings.engine.editor.scopeAria')}>
            <Segmented<EditableAetherConfigScope>
              disabled={!ready || saving}
              value={scope}
              options={[
                { value: 'user', label: t('settings.engine.editor.scopeUser') },
                { value: 'project', label: t('settings.engine.editor.scopeProject') }
              ]}
              onChange={(nextScope) => setScope(nextScope)}
            />
          </div>
          <div className="engine-config-editor__header-actions">
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => openAppSettings('models')}
            >
              {t('settings.engine.editor.openModels')}
            </button>
            <button
              type="button"
              className="btn btn--sm"
              disabled={!ready || loading || saving}
              onClick={() => setReloadVersion((value) => value + 1)}
            >
              {loading ? t('settings.engine.editor.reloading') : t('settings.engine.editor.reload')}
            </button>
          </div>
        </div>

        {!ready ? (
          <p className="sg__note">{t('settings.engine.editor.notReady')}</p>
        ) : loadError ? (
          loadErrorNotice.visible ? (
            <InlineNotice
              className="engine-connection__error"
              tone="error"
              onDismiss={loadErrorNotice.dismiss}
            >
              {loadErrorNotice.value}
            </InlineNotice>
          ) : null
        ) : fileInfo ? (
          <div className="engine-config-editor__body">
            <div className="engine-config-editor__meta">
              <code className="engine-config-editor__path" title={fileInfo.file}>{fileInfo.file}</code>
              <span className="engine-config-editor__badge">
                {fileInfo.exists ? t('settings.engine.editor.exists') : t('settings.engine.editor.notCreated')}
              </span>
            </div>

            {scope === 'project' && !fileInfo.effective ? (
              <div className="notice" role="status">
                {t('settings.engine.editor.projectIneffective', { mode: fileInfo.projectConfigMode })}
              </div>
            ) : null}

            {!fileInfo.canEdit ? (
              <div className="notice" role="status">
                {t('settings.engine.editor.readOnly')}
              </div>
            ) : null}

            {fileInfo.parseError ? (
              <div className="notice notice--error" role="alert">
                <ErrorText message={fileInfo.parseError} fallback={t('settings.engine.editor.parseFallback')} />
              </div>
            ) : null}

            {fileInfo.redactedEnvKeys.length > 0 ? (
              <div className="notice" role="status">
                {t('settings.engine.editor.redactedEnvKeys', { keys: fileInfo.redactedEnvKeys.join(t('settings.engine.common.listSep')) })}
              </div>
            ) : null}

            <JsonCodeEditor
              className="engine-config-editor__editor"
              ariaLabel={t('settings.engine.editor.editorAria')}
              testId="aether-config-editor"
              disabled={readOnly || saving}
              value={draft}
              onChange={(nextValue) => {
                setDraft(nextValue)
                if (saveError) setSaveError(null)
                if (saveIssues.length) setSaveIssues([])
                if (saveSuccess) setSaveSuccess(null)
              }}
            />

            <div className="engine-config-editor__actions">
              <button
                type="button"
                className="btn btn--sm"
                disabled={readOnly || saving}
                onClick={formatDraft}
              >
                {t('settings.engine.editor.formatJson')}
              </button>
              <button
                type="button"
                className="btn btn--sm"
                disabled={readOnly || saving || !dirty}
                onClick={() => {
                  setDraft(baseline)
                  setSaveError(null)
                  setSaveIssues([])
                }}
              >
                {t('settings.engine.editor.revert')}
              </button>
              <button
                type="button"
                className="btn btn--sm btn--primary"
                data-testid="aether-config-save"
                disabled={readOnly || saving || (!dirty && fileInfo.exists && !fileInfo.parseError)}
                onClick={() => void handleSave()}
              >
                {saving ? t('settings.engine.editor.saving') : t('settings.engine.editor.save')}
              </button>
            </div>

            {saveError ? (
              <InlineNotice
                className="notice notice--error"
                tone="error"
                onDismiss={() => {
                  setSaveError(null)
                  setSaveIssues([])
                }}
              >
                <div><ErrorText message={saveError} fallback={t('settings.engine.editor.saveFallback')} /></div>
                {saveIssues.length > 0 ? (
                  <ul className="engine-config-editor__issues">
                    {saveIssues.map((issue, index) => (
                      <li key={`${issue.path}:${issue.code}:${index}`}>
                        {issue.path ? <code>{issue.path}</code> : null}
                        {issue.path ? t('settings.engine.common.colon') : ''}
                        <ErrorText message={issue.message} fallback={t('settings.engine.editor.validationFallback')} />
                      </li>
                    ))}
                  </ul>
                ) : null}
              </InlineNotice>
            ) : null}

            {saveSuccess ? (
              <InlineNotice
                className="notice notice--ok engine-config-editor__saved"
                tone="success"
                onDismiss={() => setSaveSuccess(null)}
                actions={
                  saveSuccess.requiresRestart ? (
                    <button
                      type="button"
                      className="btn btn--sm"
                      disabled={restartDisabled}
                      onClick={onRestart}
                    >
                      {isExternal ? t('settings.engine.button.reconnect') : t('settings.engine.button.restart')}
                    </button>
                  ) : undefined
                }
              >
                <span>
                  {saveSuccess.changed ? t('settings.engine.editor.savedChanged') : t('settings.engine.editor.savedUnchanged')}
                  {saveSuccess.requiresRestart
                    ? saveSuccess.restartKeys.length > 0
                      ? t('settings.engine.editor.restartKeys', { keys: saveSuccess.restartKeys.join(t('settings.engine.common.listSep')) })
                      : t('settings.engine.editor.restartGeneric')
                    : ''}
                </span>
              </InlineNotice>
            ) : null}

            <SettingsDisclosure
              title={t('settings.engine.editor.schemaTitle')}
              description={scope === 'project' ? t('settings.engine.editor.schemaDescProject') : t('settings.engine.editor.schemaDescUser')}
            >
              <dl className="kv engine-connection__kv engine-config-editor__schema">
                <dt>{t('settings.engine.editor.schemaTopKeys')}</dt>
                <dd>{fileInfo.allowedKeys.join(', ') || '—'}</dd>
                <dt>{t('settings.engine.editor.schemaAgentKeys')}</dt>
                <dd>{fileInfo.allowedAgentKeys.join(', ') || '—'}</dd>
                {scope === 'user' ? (
                  <>
                    <dt>{t('settings.engine.editor.schemaAgentsKeys')}</dt>
                    <dd>{fileInfo.allowedAgentsKeys.join(', ') || '—'}</dd>
                    <dt>{t('settings.engine.editor.schemaEnvKeys')}</dt>
                    <dd>{fileInfo.allowedEnvKeys.join(', ') || '—'}</dd>
                  </>
                ) : null}
              </dl>
            </SettingsDisclosure>
          </div>
        ) : (
          <p className="sg__note">{t('settings.engine.editor.loading')}</p>
        )}
      </SettingsContent>
      </SettingsDisclosure>
    </SettingsGroup>
  )
}
