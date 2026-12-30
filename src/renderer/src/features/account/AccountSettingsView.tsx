import { useEffect, useRef, useState, type FormEvent, type JSX } from 'react'
import type { AccountProfileInput, AccountProvider, AccountSession, AccountState, AccountUser } from '@shared/account'
import type { EngineSnapshot, RemoteAuthCredential } from '@shared/ipc'
import { sameRemoteService } from '@shared/remote-service-url'
import { formatDateTime, t as translate, useT } from '@renderer/core/i18n'
import { Dialog } from '@renderer/ui/Dialog'
import { ErrorText } from '@renderer/ui/ErrorText'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { Icon } from '@renderer/ui/icons'
import { InlineNotice, useDismissedValue } from '@renderer/ui/InlineNotice'
import { useHoverDetail } from '@renderer/ui/useHoverDetail'
import { SettingsDisclosure, SettingsGroup, SettingsRow } from '../settings/SettingsGroup'
import { openAppSettings } from '../settings/app-settings-navigation'
import { ACCOUNT_STATUS_LABELS, dismissAccountOnboarding, publishAccountState, refreshAccount, requestAccountOnboarding, useAccount } from './account-store'
import { isOnboardingAccount } from './account-onboarding'
import { accountErrorMessage } from './account-errors'
import { AccountAvatar } from './AccountAvatar'
import { AccountFamilySettings } from './AccountFamilySettings'
import { ChildSignIn, OwnChildPassword, childPasswordScope } from './ChildPasswordForms'
import { AccountServiceCredentials } from './AccountServiceCredentials'
import './account.css'

const RECENT_AUTH_MS = 10 * 60_000
const identityOf = (account: AccountState): string => JSON.stringify([account.serviceUrl, account.user?.id, account.user?.tenantId, account.user?.sessionId])
const needsReauthentication = (user: AccountUser | null): boolean => {
  const timestamp = Date.parse(user?.authenticatedAt ?? '')
  return !Number.isFinite(timestamp) || timestamp > Date.now() || Date.now() - timestamp >= RECENT_AUTH_MS
}
const isReauthenticationError = (cause: unknown): boolean => /需要重新验证登录|重新验证身份|recent.auth|reauthentication.required/i.test(accountErrorMessage(cause))
function formatTime(value: string): string {
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? formatDateTime(date) : translate('account.common.unknown')
}
function profileFields(user: AccountUser): AccountProfileInput {
  return { name: user.name, email: user.email ?? '', bio: user.bio ?? '' }
}
function ProfileForm({ user, busy, onSave, saving }: {
  user: AccountUser; busy: boolean; onSave: (input: AccountProfileInput) => void; saving: boolean
}): JSX.Element {
  const t = useT()
  const [draft, setDraft] = useState<AccountProfileInput>(() => profileFields(user))
  const changed = JSON.stringify(draft) !== JSON.stringify(profileFields(user))
  const submit = (event: FormEvent): void => { event.preventDefault(); if (!busy && changed) onSave(draft) }
  return <form className="account-profile-form" onSubmit={submit}>
    <label className="account-field"><span>{t('account.profile.nameLabel')}</span><input className="field__input" maxLength={80} value={draft.name ?? ''} disabled={busy} placeholder={t('account.profile.namePlaceholder')} autoComplete="name" onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
    <label className="account-field"><span>{t('account.profile.emailLabel')} <small>{t('account.common.optional')}</small></span><input className="field__input" type="email" maxLength={254} value={draft.email ?? ''} disabled={busy} placeholder={t('account.profile.emailPlaceholder')} autoComplete="email" onChange={event => setDraft({ ...draft, email: event.target.value })} /></label>
    <label className="account-field"><span>{t('account.profile.bioLabel')} <small>{t('account.common.optional')}</small></span><textarea className="field__input" maxLength={1000} rows={3} value={draft.bio ?? ''} disabled={busy} onChange={event => setDraft({ ...draft, bio: event.target.value })} /></label>
    <div className="account-actions"><button className="btn btn--primary" type="submit" disabled={busy || !changed}>{saving ? t('account.profile.saving') : t('account.profile.save')}</button></div>
  </form>
}
function ProviderAction({ provider, linked = false, disabled, actionLabel, onLogin, onUnlink }: {
  provider: AccountProvider; linked?: boolean; disabled: boolean; actionLabel?: string
  onLogin: (credential?: string) => Promise<boolean>; onUnlink?: () => void
}): JSX.Element {
  const t = useT()
  const [credential, setCredential] = useState('')
  return <SettingsRow label={provider.name} description={linked ? t('account.provider.linked') : provider.type === 'credential' ? t('account.provider.credentialDesc') : t('account.provider.browserDesc')}>
    <div className="account-provider__controls">
      {!linked && provider.type === 'credential' ? <input className="field__input" type="password" autoComplete="current-password" aria-label={t('account.provider.credentialAria', { provider: provider.name })} value={credential} disabled={disabled} maxLength={16384} placeholder={t('account.provider.credentialPlaceholder')} onChange={event => setCredential(event.target.value)} /> : null}
      <button type="button" className="btn" disabled={disabled || (!linked && provider.type === 'credential' && !credential.trim())} onClick={() => {
        if (linked) onUnlink?.()
        else void onLogin(credential.trim() || undefined).then(success => { if (success) setCredential('') })
      }}>{linked ? t('account.provider.unlink') : actionLabel ?? t('account.provider.continue')}</button>
    </div>
  </SettingsRow>
}
interface AccountAction { identity: string; label: string; task: () => Promise<AccountState | null>; message?: string; sensitive?: boolean }

export function AccountSettingsView(): JSX.Element {
  const t = useT()
  const { account, loading, error: loadError, onboarding: onboardingRequest } = useAccount()
  const [busy, setBusy] = useState(''), [error, setError] = useState(''), [notice, setNotice] = useState('')
  const [signupOpen, setSignupOpen] = useState(false), [activationCode, setActivationCode] = useState('')
  const [loginOpen, setLoginOpen] = useState(false), [recoveryKey, setRecoveryKey] = useState('')
  const [sessions, setSessions] = useState<AccountSession[] | null>(null), [sessionsLoading, setSessionsLoading] = useState(false)
  const [sessionsError, setSessionsError] = useState('')
  const [reauthOpen, setReauthOpen] = useState(false), [reauthKey, setReauthKey] = useState('')
  const pendingAction = useRef<AccountAction | null>(null), operation = useRef(false), mounted = useRef(true)
  const accountIdentity = identityOf(account), latest = useRef({ account, identity: accountIdentity, loading })
  latest.current = { account, identity: accountIdentity, loading }
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; pendingAction.current = null } }, [])
  useEffect(() => {
    pendingAction.current = null; setSignupOpen(false); setActivationCode('')
    setReauthOpen(false); setReauthKey(''); setRecoveryKey(''); setLoginOpen(false)
    setSessions(null); setSessionsLoading(false); setSessionsError(''); setError(''); setNotice('')
  }, [accountIdentity])
  const authenticated = account.status === 'authenticated', user = account.user
  // An expired session can still carry the same profile and session ID. Discard any suspended credential change.
  useEffect(() => {
    if (!authenticated) { pendingAction.current = null; setReauthOpen(false); setReauthKey('') }
  }, [authenticated])
  const isChild = user?.accountKind === 'child'
  const canReturnToParent = !!(account.recovery?.available && account.recovery.exportedAt) || !!user?.identities.some(i => account.providers.some(p => p.id === i.providerId))
  const canActivateExisting = authenticated && user?.accountKind === 'primary' && user.mainAccountActivated === false && account.registrationEnabled
  const bootstrapAvailable = !authenticated && account.bootstrapAvailable === true && account.status !== 'expired'
  useEffect(() => { if (user?.mainAccountActivated) { setSignupOpen(false); setActivationCode('') } }, [user?.mainAccountActivated])
  const blocked = !!busy || loading
  const httpUntrusted = account.transport === 'http-untrusted', httpTrusted = account.transport === 'http-trusted'
  const loginBlocked = blocked || account.status === 'offline' || account.status === 'unavailable' || httpUntrusted || !account.serviceUrl
  const local = account.connectionMode === 'embedded'
  const roleLabel = isChild ? t('account.role.child') : user?.accountKind === 'primary' && user.mainAccountActivated ? t('account.role.primary') : ''
  const accountDescription = user ? [roleLabel, user.email].filter(Boolean).join(' · ') || t('account.summary.defaultDesc')
    : local ? t('account.summary.localDesc') : t('account.summary.remoteDesc')
  const hasRecovery = account.recovery?.available === true
  const onboarding = isOnboardingAccount(onboardingRequest, account)
  const storeLoadError = useDismissedValue(loadError, accountIdentity)
  const activeError = error || (storeLoadError.visible ? storeLoadError.value ?? '' : '')
  const displayedError = activeError ? accountErrorMessage(activeError) : ''
  const dismissDisplayedError = (): void => {
    if (error) setError('')
    else storeLoadError.dismiss()
  }
  const accountMessage = account.message ? accountErrorMessage(account.message) : ''
  const isCurrent = (identity: string): boolean => mounted.current && latest.current.identity === identity

  const perform = async (action: AccountAction, verified = false): Promise<AccountState | null> => {
    if (operation.current || latest.current.loading || !isCurrent(action.identity) || (action.sensitive && latest.current.account.status !== 'authenticated')) return null
    if (action.sensitive && !verified && needsReauthentication(latest.current.account.user)) {
      pendingAction.current = action; setError(''); setReauthOpen(true); return null
    }
    operation.current = true; setBusy(action.label); setError(''); setNotice('')
    try {
      const next = await action.task()
      // The main process may already have published this result. A later response
      // from a previous account must not restore its profile after a switch.
      if (next && (isCurrent(action.identity) || latest.current.identity === identityOf(next))) publishAccountState(next)
      if (isCurrent(action.identity) && action.message && next) setNotice(action.message)
      return next
    } catch (cause) {
      if (isCurrent(action.identity)) {
        if (action.sensitive && latest.current.account.status === 'authenticated' && isReauthenticationError(cause)) { pendingAction.current = action; setReauthOpen(true) }
        else setError(accountErrorMessage(cause))
      }
      return null
    } finally { operation.current = false; if (mounted.current) setBusy('') }
  }
  const action = (label: string, task: AccountAction['task'], message?: string, sensitive = false): AccountAction => ({ identity: accountIdentity, label, task, message, sensitive })
  const verify = async (task: AccountAction['task'], external = false): Promise<boolean> => {
    const pending = pendingAction.current
    if (!pending || !isCurrent(pending.identity) || latest.current.account.status !== 'authenticated') return false
    const next = await perform(action(external ? 'reauth-external' : 'reauth', task))
    if (!next || next.status !== 'authenticated' || !isCurrent(pending.identity) || pendingAction.current !== pending) return false
    pendingAction.current = null; setReauthOpen(false); setReauthKey('')
    await perform(pending, true)
    return true
  }
  const applyCredential = async (service: string, revision: number, credential: RemoteAuthCredential | null): Promise<EngineSnapshot> => {
    const current = latest.current.account
    if (operation.current || latest.current.loading || !mounted.current || current.connectionMode !== 'remote' || current.user
        || current.status === 'authenticated' || !sameRemoteService(current.serviceUrl, service)) throw new Error(t('account.error.scopeChanged'))
    operation.current = true; setBusy('service-credential')
    try { return await window.aether.account.applyServiceCredential(service, revision, credential) }
    finally { operation.current = false; if (mounted.current) setBusy('') }
  }
  const bootstrap = async (): Promise<AccountState | null> => perform(action('bootstrap', async () => {
    const next = await window.aether.account.bootstrap()
    if (next.status === 'authenticated') requestAccountOnboarding(next)
    return next
  }))
  const backup = async (): Promise<AccountState | null> => perform(action('backup', async () => {
    const saved = await window.aether.account.exportRecovery()
    if (!saved) return null
    const next = await window.aether.account.getState()
    if (isCurrent(accountIdentity)) { setNotice(t('account.recovery.savedNotice')); dismissAccountOnboarding() }
    return next
  }))
  const loadSessions = async (): Promise<void> => {
    if (sessionsLoading || latest.current.loading || !isCurrent(accountIdentity)) return
    setSessionsLoading(true); setSessionsError('')
    try { const next = await window.aether.account.sessions(); if (isCurrent(accountIdentity)) setSessions(next) }
    catch (cause) { if (isCurrent(accountIdentity)) setSessionsError(accountErrorMessage(cause, t('account.sessions.loadError'))) }
    finally { if (isCurrent(accountIdentity)) setSessionsLoading(false) }
  }
  const revokeLogin = async (session: AccountSession): Promise<void> => {
    const confirmed = await confirmDialog({ title: t('account.sessions.revokeTitle'),
      body: session.current ? t('account.sessions.revokeCurrentBody') : t('account.sessions.revokeOtherBody', { id: session.id.slice(0, 8) }), confirmText: t('account.sessions.revokeConfirm') })
    if (!confirmed) return
    const next = await perform(action('revoke', async () => {
      await window.aether.account.revokeSession(session.id)
      return window.aether.account.getState()
    }, t('account.sessions.revokedNotice')))
    if (next?.status === 'authenticated' && isCurrent(accountIdentity)) await loadSessions()
  }
  const logoutAll = async (): Promise<void> => {
    const confirmed = await confirmDialog({ title: t('account.sessions.logoutAllTitle'), body: t('account.sessions.logoutAllBody'), confirmText: t('account.sessions.logoutAllConfirm'), danger: true })
    if (confirmed) await perform(action('logout-all', () => window.aether.account.logout(true)))
  }
  const logoutCurrent = async (): Promise<void> => {
    if (!user) return
    const body = isChild ? t('account.logout.childBody') : account.recovery?.exportedAt || user.identities.length > 0
      ? t('account.logout.backedUpBody')
      : t('account.logout.noBackupBody')
    if (await confirmDialog({ title: t('account.logout.title'), body, confirmText: t('account.logout.confirm') })) await perform(action('logout', () => window.aether.account.logout()))
  }
  const signInWith = async (provider: AccountProvider, credential?: string, openingCode?: string): Promise<boolean> => {
    if (loginBlocked) return false
    const next = await perform(action(`provider:${provider.id}`, () => window.aether.account.externalLogin(provider.id, authenticated ? 'link' : 'login', credential, openingCode ? {code:openingCode,serviceUrl:account.serviceUrl} : undefined), authenticated ? t('account.provider.linkedNotice') : t('account.provider.signedInNotice'), authenticated))
    if (!authenticated && next?.status === 'authenticated' && next.recovery?.available && !next.recovery.exportedAt) requestAccountOnboarding(next)
    return !!next
  }
  const regenerate = async (): Promise<void> => {
    const confirmed = await confirmDialog({ title: t('account.recovery.regenerateTitle'), body: t('account.recovery.regenerateBody'), confirmText: t('account.recovery.regenerateConfirm'), danger: true })
    if (!confirmed || !isCurrent(accountIdentity)) return
    await perform(action('regenerate', async () => {
      const next = await window.aether.account.regenerateRecovery()
      requestAccountOnboarding(next)
      return next
    }, t('account.recovery.regeneratedNotice'), true))
  }
  const { triggerProps: loginHelpTriggerProps, tooltip: loginHelpTooltip } = useHoverDetail({ enabled: true, label: t('account.loginHelp.label'), content: <>
    <strong className="account-login-help__title">{t('account.loginHelp.title')}</strong>
    <p>{t('account.loginHelp.body1')}</p>
    <p>{t('account.loginHelp.body2')}</p>
  </> })

  return <div className="account-settings settings-view">
    <div className="account-metrics" aria-label={t('account.metrics.aria')}>
      <div className="account-metric">
        <span className="account-metric__label">{t('account.metrics.statusLabel')}</span>
        <strong className="account-metric__value">{loading ? t('account.metrics.statusLoading') : authenticated ? (isChild ? t('account.role.childShort') : t('account.role.primary')) : httpUntrusted ? t('account.metrics.statusPending') : t('account.status.signedOut')}</strong>
        <span className="account-metric__hint">{local ? t('account.metrics.localWorkspace') : t('account.metrics.remoteService')}</span>
      </div>
      <div className="account-metric">
        <span className="account-metric__label">{t('account.metrics.connectionLabel')}</span>
        <strong className="account-metric__value">{local ? t('account.metrics.connLoopback') : httpUntrusted ? t('account.metrics.connHttpUnconfirmed') : httpTrusted ? t('account.metrics.connHttpTrusted') : t('account.metrics.connRemote')}</strong>
        <span className="account-metric__hint">{account.persistence === 'encrypted' ? t('account.persistence.encrypted') : account.persistence === 'session' ? t('account.persistence.session') : t('account.persistence.none')}</span>
      </div>
      <div className="account-metric">
        <span className="account-metric__label">{t('account.metrics.sessionsLabel')}</span>
        <strong className="account-metric__value">{authenticated ? (sessions ? t('account.metrics.sessionsCount', { count: sessions.length }) : t('account.metrics.sessionsExpand')) : '—'}</strong>
        <span className="account-metric__hint">{authenticated ? t('account.metrics.sessionsHintAuthed') : t('account.metrics.sessionsHintGuest')}</span>
      </div>
      <div className="account-metric">
        <span className="account-metric__label">{t('account.metrics.recoveryLabel')}</span>
        <strong className="account-metric__value">{authenticated && !isChild ? (account.recovery?.exportedAt ? t('account.metrics.recoveryBackedUp') : hasRecovery ? t('account.metrics.recoveryPending') : t('account.metrics.recoveryUnconfigured')) : isChild ? t('account.role.managedByPrimary') : '—'}</strong>
        <span className="account-metric__hint">{t('account.metrics.recoveryHint')}</span>
      </div>
    </div>
    <section className="account-summary" aria-label={t('account.summary.aria')}>
      <AccountAvatar name={user?.name} avatarUrl={user?.avatarUrl} large />
      <div className="account-summary__copy"><h2>{user?.name || (local ? t('account.metrics.localWorkspace') : t('account.summary.connectTitle'))}</h2>
        <p>{accountDescription}</p>
        <span className={`account-status is-${account.status}`}>{loading ? t('account.summary.loading') : httpUntrusted ? t('account.summary.waitingHttpTrust') : ACCOUNT_STATUS_LABELS[account.status]}</span>
      </div>
      <button type="button" className="btn account-icon-button" aria-label={t('account.summary.refresh')} title={t('account.summary.refresh')} disabled={blocked} onClick={() => { storeLoadError.reset(); void refreshAccount() }}><Icon name="restart" size={15} /></button>
    </section>
    <div className="account-service"><span>{local ? t('account.service.local') : t('account.service.remote')}</span><span className="account-service__address">{account.serviceUrl || t('account.service.disconnected')}</span><button type="button" className="btn account-icon-button" aria-label={t('account.service.helpAria')} {...loginHelpTriggerProps}><Icon name="alert-circle" size={14} /></button>{loginHelpTooltip}</div>
    {!user && local && authenticated ? <p className="account-context">{t('account.entry.localSpaceNote')}</p> : null}
    {displayedError && !signupOpen && !reauthOpen && !onboarding ? <InlineNotice className="account-message account-message--error" tone="error" onDismiss={dismissDisplayedError}>{displayedError}</InlineNotice> : null}
    {notice ? <InlineNotice className="account-message account-message--success" tone="success" onDismiss={() => setNotice('')}>{notice}</InlineNotice> : null}
    {accountMessage && accountMessage !== displayedError && !httpUntrusted && !(account.persistence === 'session' && authenticated) ? <div className="account-message" role="status"><ErrorText message={accountMessage} fallback={t('account.status.unconfirmedFallback')} /></div> : null}
    {account.persistence === 'session' && user ? <p className="account-message account-message--warning" role="status">{t('account.persistence.sessionWarning')}</p> : null}
    {httpUntrusted || httpTrusted ? <section className="account-transport" aria-label={t('account.httpTrust.aria')}><div className="account-transport__copy"><strong>{httpTrusted ? t('account.httpTrust.trustedTitle') : t('account.httpTrust.untrustedTitle')}</strong><p>{t('account.httpTrust.body')}</p></div><button className="btn" disabled={blocked} onClick={() => void perform(action('http-trust', () => window.aether.account.setHttpTrust(account.serviceUrl, !httpTrusted)))}>{httpTrusted ? t('account.httpTrust.revoke') : t('account.httpTrust.trust')}</button></section> : null}

    {!authenticated ? <section className="account-entry-card" aria-label={t('account.entry.aria')}>
      {!user && local ? <p className="account-context">{t('account.entry.localSpaceNote')}</p> : null}
      <div className="account-entry-actions">{bootstrapAvailable ? <button type="button" className="btn btn--primary" disabled={loginBlocked} onClick={() => void bootstrap()}>{busy === 'bootstrap' ? t('account.entry.bootstrapping') : t('account.entry.bootstrap')}</button> : null}<button type="button" className={`btn${bootstrapAvailable ? '' : ' btn--primary'}`} disabled={loginBlocked} aria-expanded={loginOpen} aria-controls="account-login-form" onClick={() => setLoginOpen(value => !value)}>{account.status === 'expired' ? t('account.entry.relogin') : t('account.entry.loginExisting')}</button>
        {!bootstrapAvailable && account.registrationEnabled && account.status !== 'expired' ? <button className="btn" disabled={loginBlocked} onClick={() => { setError(''); setActivationCode(''); setSignupOpen(true) }}>{t('account.entry.createPrimary')}</button> : null}
      </div>
      {bootstrapAvailable ? <p className="account-context">{t('account.entry.bootstrapHint')}</p> : null}
      {!authenticated && account.connectionMode === 'remote' && account.firstRun && account.bootstrapRequiresInstanceToken && !httpUntrusted ? <p className="account-context">{t('account.entry.instanceTokenHint')}</p> : null}
      {loginOpen ? <section id="account-login-form" className="account-login-panel" aria-label={t('account.entry.loginExisting')}>
        <p className="account-context">{t('account.login.panelHint')}</p>
        <button type="button" className="btn" disabled={loginBlocked} onClick={() => void perform(action('import', () => window.aether.account.importRecovery(), t('account.login.signedInNotice')))}>{t('account.login.importFile')}</button>
        <form className="account-login-key" onSubmit={event => {
          event.preventDefault(); const key = recoveryKey.trim(); if (!key || loginBlocked) return
          void perform(action('login', () => window.aether.account.login(key), t('account.login.signedInNotice'))).then(next => { if (next) setRecoveryKey('') })
        }}><label className="account-field"><span>{t('account.login.recoveryKeyLabel')}</span><input className="field__input" type="password" autoComplete="current-password" maxLength={4096} value={recoveryKey} disabled={loginBlocked} onChange={event => setRecoveryKey(event.target.value)} placeholder={t('account.login.recoveryKeyPlaceholder')} /></label><button className="btn btn--primary" type="submit" disabled={loginBlocked || !recoveryKey.trim()}>{busy === 'login' ? t('account.login.signingIn') : t('account.login.submit')}</button></form>
        <p className="account-context">{t('account.login.emailNotice')}</p>
        {account.childPasswordAvailable ? <ChildSignIn key={accountIdentity} scope={childPasswordScope(account)} blocked={loginBlocked} /> : null}
      </section> : null}
      {!account.serviceUrl || account.status === 'unavailable' ? <button type="button" className="btn" onClick={() => openAppSettings('general')}>{t('account.entry.checkEngine')}</button> : null}
    </section> : null}

    {authenticated && user && !isChild ? <SettingsGroup title={t('account.auth.groupTitle')}>
      <SettingsRow label={t('account.recovery.rowLabel')} description={hasRecovery ? account.recovery?.exportedAt ? t('account.recovery.lastSavedAt', { time: formatTime(account.recovery.exportedAt) }) : t('account.recovery.notSavedDesc') : t('account.recovery.missingKeyDesc')}>
        <div className="account-row-actions"><button className="btn" disabled={blocked || !hasRecovery} onClick={() => void backup()}>{busy === 'backup' ? t('account.recovery.saving') : t('account.recovery.saveFile')}</button><button className="btn" disabled={blocked || !hasRecovery} onClick={() => void perform(action('copy', async () => { await window.aether.account.copyRecovery(); if (isCurrent(accountIdentity)) setNotice(t('account.recovery.copiedNotice')); return null }))}>{t('account.recovery.copyKey')}</button></div>
      </SettingsRow>
      {account.providers.map(provider => <ProviderAction key={`${accountIdentity}:${provider.id}`} provider={provider} linked={!!user.identities.some(identity => identity.providerId === provider.id)} disabled={loginBlocked} actionLabel={t('account.providers.linkAction')} onLogin={credential => signInWith(provider, credential)} onUnlink={() => void (async () => {
        if (await confirmDialog({ title: t('account.providers.unlinkTitle'), body: t('account.providers.unlinkBody', { provider: provider.name }), confirmText: t('account.providers.unlinkConfirm') })) await perform(action('unlink', () => window.aether.account.unlink(provider.id), t('account.providers.unlinkedNotice'), true))
      })()} />)}
    </SettingsGroup> : null}
    {!authenticated && account.providers.length > 0 ? <SettingsGroup title={t('account.providers.otherTitle')} footer={t('account.providers.otherFooter')}>{account.providers.map(provider => <ProviderAction key={`${accountIdentity}:${provider.id}`} provider={provider} disabled={loginBlocked} onLogin={credential => signInWith(provider, credential)} />)}</SettingsGroup> : null}
    {busy.startsWith('provider:') ? <div className="account-external-pending"><span role="status">{t('account.providers.browserPending')}</span><button className="btn" onClick={() => void window.aether.account.cancelExternalLogin()}>{t('account.providers.cancelAuth')}</button></div> : null}

    {authenticated && user?.accountKind === 'primary' && user.mainAccountActivated === true && user.sessionId ? <AccountFamilySettings
      key={`family:${accountIdentity}`} scope={{ serviceUrl: account.serviceUrl, userId: user.id, tenantId: user.tenantId, sessionId: user.sessionId }}
      canReturn={canReturnToParent} passwordAvailable={account.childPasswordAvailable === true} blocked={loginBlocked}
      onSensitive={(label, task) => { void perform(action(`family:${label}`, task, undefined, true)) }} /> : null}
    <AccountServiceCredentials account={account} blocked={blocked} saving={busy === 'service-credential'} onSave={applyCredential} />

    {user ? <div className="account-bento-grid" key={accountIdentity}>
      <SettingsGroup title={t('account.details.groupTitle')} ariaLabel={t('account.details.groupTitle')} className="account-preferences">
        <SettingsDisclosure layout="row" title={t('account.details.profileTitle')} description={t('account.details.profileDesc')}>
          <ProfileForm key={`${accountIdentity}:${user.name}:${user.email}:${user.bio}`} user={user} busy={blocked || !authenticated}
            saving={busy === 'profile'} onSave={input => void perform(action('profile', () => window.aether.account.updateProfile(input), t('account.details.profileSaved')))} />
        </SettingsDisclosure>
        <SettingsDisclosure layout="row" title={t('account.details.infoTitle')} description={t('account.details.infoDesc')}>
          <dl className="account-details">
            <dt>{t('account.details.idLabel')}</dt><dd>{user.id}</dd>
            <dt>{t('account.details.createdAtLabel')}</dt><dd><time dateTime={user.createdAt}>{formatTime(user.createdAt)}</time></dd>
            <dt>{t('account.details.serviceLabel')}</dt><dd>{account.serviceUrl}</dd>
            <dt>{t('account.details.storageLabel')}</dt><dd>{account.persistence === 'encrypted' ? t('account.persistence.encrypted') : account.persistence === 'session' ? t('account.persistence.session') : t('account.persistence.notSaved')}</dd>
            <dt>{t('account.details.rolesLabel')}</dt><dd>{user.roles?.join(t('account.common.listSep')) || t('account.details.rolesManaged')}</dd>
          </dl>
        </SettingsDisclosure>
      </SettingsGroup>
      <SettingsGroup title={t('account.security.groupTitle')} ariaLabel={t('account.security.groupTitle')} className="account-preferences">
        <SettingsDisclosure className="account-sessions" layout="row" title={t('account.sessions.title')} description={t('account.sessions.desc')}
          onOpenChange={open => { if (open && sessions === null && authenticated) void loadSessions() }}>
          <div className="account-session-toolbar">
            <span role="status">{!authenticated ? t('account.sessions.reloginHint') : sessionsLoading ? t('account.sessions.loading') : sessions?.length ? t('account.sessions.activeCount', { count: sessions.length }) : sessions ? t('account.sessions.empty') : ''}</span>
            <button type="button" className="btn account-icon-button" aria-label={t('account.sessions.refresh')} title={t('account.sessions.refresh')} disabled={blocked || sessionsLoading || !authenticated} onClick={() => void loadSessions()}>
              <Icon name="restart" size={15} />
            </button>
          </div>
          {authenticated && sessionsError ? <InlineNotice className="account-session-error" tone="error" onDismiss={() => setSessionsError('')}>{sessionsError}</InlineNotice> : null}
          {authenticated && sessions?.length ? <ul className="account-session-list">
            {sessions.map(session => <li className="account-session" key={session.id}>
              <div className="account-session__copy">
                <strong>{session.current ? t('account.sessions.current') : t('account.sessions.other')}</strong>
                <code>{session.id.slice(0, 8)}</code>
                <p className="account-session__times">
                  <span>{t('account.sessions.lastSeen')} <time dateTime={session.lastSeenAt}>{formatTime(session.lastSeenAt)}</time></span>
                  <span>{t('account.sessions.createdAt')} <time dateTime={session.createdAt}>{formatTime(session.createdAt)}</time></span>
                  <span>{t('account.sessions.expiresAt')} <time dateTime={session.expiresAt}>{formatTime(session.expiresAt)}</time></span>
                </p>
              </div>
              <button type="button" className="btn" disabled={blocked} onClick={() => void revokeLogin(session)}>{t('account.sessions.revokeConfirm')}</button>
            </li>)}
          </ul> : null}
          <div className="account-session-footer">
            <span>{t('account.sessions.logoutAllHint')}</span>
            <button type="button" className="btn" disabled={blocked || !authenticated} onClick={() => void logoutAll()}>{t('account.sessions.logoutAllConfirm')}</button>
          </div>
        </SettingsDisclosure>
        {!isChild ? <SettingsRow label={t('account.login.recoveryKeyLabel')} description={t('account.recovery.regenDesc')}>
          <button type="button" className="btn" disabled={blocked || !authenticated} onClick={() => void regenerate()}>{t('account.recovery.regenerateConfirm')}</button>
        </SettingsRow> : null}
        {authenticated && user.accountKind === 'child' && account.childPasswordAvailable ? <OwnChildPassword scope={childPasswordScope(account)} blocked={blocked} onChanged={() => { if (sessions !== null) void loadSessions() }} /> : null}
        <SettingsRow label={t('account.security.deviceLabel')} description={local ? t('account.security.deviceLocalDesc') : t('account.security.deviceRemoteDesc')}>
          <button type="button" className="btn" disabled={blocked} onClick={() => void logoutCurrent()}>{t('account.logout.confirm')}</button>
        </SettingsRow>
        {!authenticated && hasRecovery ? <SettingsRow label={t('account.security.saveRecoveryTitle')} description={t('account.security.saveRecoveryDesc')}>
          <button type="button" className="btn" disabled={blocked} onClick={() => void backup()}>{t('account.recovery.saveFile')}</button>
        </SettingsRow> : null}
      </SettingsGroup>
    </div> : null}

    {canActivateExisting ? <SettingsGroup title={t('account.role.childShort')}><SettingsRow label={t('account.primary.enableTitle')} description={t('account.primary.enableDesc')}><button type="button" className="btn" disabled={blocked} onClick={() => { setError(''); setActivationCode(''); setSignupOpen(true) }}>{t('account.primary.enterCode')}</button></SettingsRow></SettingsGroup> : null}
    {signupOpen && !reauthOpen && (!authenticated || canActivateExisting) ? <Dialog title={canActivateExisting ? t('account.primary.enableTitle') : t('account.entry.createPrimary')} width={460} closeDisabled={!!busy} onClose={() => { setSignupOpen(false); setActivationCode(''); setError('') }} footer={<button className="btn" disabled={!!busy} onClick={() => { setSignupOpen(false); setActivationCode(''); setError('') }}>{t('account.family.cancel')}</button>}>
      <p className="account-dialog-copy">{canActivateExisting ? t('account.primary.enableCopy') : t('account.primary.createCopy')}</p>
      <form className="account-login-key" onSubmit={event => {
        event.preventDefault(); const code = activationCode.trim(); if (!code || loginBlocked) return
        if (canActivateExisting && user) { void perform(action('activate-primary', () => window.aether.account.activatePrimary({code, serviceUrl:account.serviceUrl, userId:user.id}), t('account.primary.activatedNotice'), true)); return }
        void perform(action('register', () => window.aether.account.register({code, serviceUrl:account.serviceUrl}))).then(next => { if (next?.status === 'authenticated') requestAccountOnboarding(next) })
      }}><label className="account-field"><span>{t('account.primary.codeLabel')}</span><input className="field__input" type="password" autoComplete="off" spellCheck={false} maxLength={80} value={activationCode} disabled={loginBlocked} onChange={event => setActivationCode(event.target.value)} /></label><button type="submit" className="btn btn--primary" disabled={loginBlocked || !activationCode.trim()}>{canActivateExisting ? t('account.primary.enableTitle') : busy === 'register' ? t('account.primary.creating') : t('account.primary.createSubmit')}</button></form>
      {!canActivateExisting && account.providers.length > 0 ? <SettingsGroup title={t('account.primary.thirdPartyTitle')}>{account.providers.map(provider => <ProviderAction key={provider.id} provider={provider} disabled={loginBlocked || !activationCode.trim()} actionLabel={t('account.primary.authorizeContinue')} onLogin={credential => signInWith(provider, credential, activationCode.trim())} />)}</SettingsGroup> : null}
      {busy.startsWith('provider:') ? <button className="btn" onClick={() => void window.aether.account.cancelExternalLogin()}>{t('account.primary.cancelBrowserAuth')}</button> : null}
      {displayedError ? <InlineNotice className="account-message account-message--error" tone="error" onDismiss={dismissDisplayedError}>{displayedError}</InlineNotice> : null}
    </Dialog> : null}
    {onboarding && user && authenticated && !isChild ? <Dialog title={t('account.security.saveRecoveryTitle')} width={460} className="account-onboarding" closeDisabled={blocked} onClose={dismissAccountOnboarding} footer={<><button className="btn" disabled={blocked} onClick={dismissAccountOnboarding}>{t('account.onboarding.later')}</button><button className="btn btn--primary" disabled={blocked || !hasRecovery} onClick={() => void backup()}>{busy === 'backup' ? t('account.recovery.saving') : t('account.recovery.saveFile')}</button></>}><p className="account-dialog-copy">{t('account.onboarding.body1')}</p><p className="account-dialog-copy account-context">{t('account.onboarding.body2')}</p>{displayedError ? <InlineNotice className="account-message account-message--error" tone="error" onDismiss={dismissDisplayedError}>{displayedError}</InlineNotice> : null}</Dialog> : null}
    {reauthOpen && authenticated && user ? <Dialog title={t('account.reauth.title')} width={460} className="account-reauth" closeDisabled={!!busy} onClose={() => { pendingAction.current = null; setReauthOpen(false); setReauthKey(''); setError('') }} footer={<button className="btn" disabled={!!busy} onClick={() => { pendingAction.current = null; setReauthOpen(false); setReauthKey(''); setError('') }}>{t('account.family.cancel')}</button>}>
      <p className="account-dialog-copy">{t('account.reauth.copy')}</p>
      <form className="account-login-key" onSubmit={event => { event.preventDefault(); if (reauthKey.trim() && !busy) void verify(() => window.aether.account.reauthenticate(reauthKey.trim())) }}><label className="account-field"><span>{t('account.login.recoveryKeyLabel')}</span><input className="field__input" type="password" autoComplete="current-password" maxLength={4096} value={reauthKey} disabled={!!busy} onChange={event => setReauthKey(event.target.value)} /></label><button className="btn btn--primary" type="submit" disabled={!!busy || !reauthKey.trim()}>{busy === 'reauth' ? t('account.reauth.verifying') : t('account.reauth.submit')}</button></form>
      {account.providers.filter(provider => user.identities.some(identity => identity.providerId === provider.id)).map(provider => <ProviderAction key={provider.id} provider={provider} disabled={!!busy} actionLabel={t('account.reauth.verify')} onLogin={credential => verify(() => window.aether.account.externalLogin(provider.id, 'reauth', credential), provider.type !== 'credential')} />)}
      {busy === 'reauth-external' ? <button className="btn" onClick={() => void window.aether.account.cancelExternalLogin()}>{t('account.primary.cancelBrowserAuth')}</button> : null}
      {displayedError ? <InlineNotice className="account-message account-message--error" tone="error" onDismiss={dismissDisplayedError}>{displayedError}</InlineNotice> : null}
    </Dialog> : null}
  </div>
}
