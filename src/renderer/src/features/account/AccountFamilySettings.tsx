import { useEffect, useRef, useState, type FormEvent, type JSX } from 'react'
import type { AccountState, FamilyChild, FamilyIdentity, FamilyOverview } from '@shared/account'
import { useT } from '@renderer/core/i18n'
import { Icon } from '@renderer/ui/icons'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { SettingsDisclosure, SettingsGroup } from '../settings/SettingsGroup'
import { ManagedChildLoginDialog } from './ChildPasswordForms'
import { accountErrorMessage } from './account-errors'

type SensitiveTask = (label: string, task: () => Promise<AccountState | null>) => void
interface Props {
  scope: FamilyIdentity
  blocked: boolean
  canReturn: boolean
  passwordAvailable: boolean
  onSensitive: SensitiveTask
}

/** Remount for every service, user, tenant or session change; no family data is cached on disk. */
export function AccountFamilySettings({ scope, blocked, canReturn, passwordAvailable, onSensitive }: Props): JSX.Element {
  const t = useT()
  const [family, setFamily] = useState<FamilyOverview | null>(null), [loading, setLoading] = useState(false)
  const [error, setError] = useState(''), [notice, setNotice] = useState('')
  const [creating, setCreating] = useState(false), [name, setName] = useState('')
  const [loginFor, setLoginFor] = useState<FamilyChild | null>(null)
  const sequence = useRef(0), alive = useRef(true), readOnce = useRef(false)
  useEffect(() => { alive.current = true; return () => { alive.current = false; ++sequence.current } }, [])
  const refresh = async (): Promise<void> => {
    const revision = ++sequence.current
    readOnce.current = true; setLoading(true); setError('')
    try {
      const next = await window.aether.account.family(scope)
      if (alive.current && revision === sequence.current) setFamily(next)
    } catch (cause) {
      if (alive.current && revision === sequence.current) { setFamily(null); setError(accountErrorMessage(cause)) }
    } finally { if (alive.current && revision === sequence.current) setLoading(false) }
  }
  const run = (label: string, work: () => Promise<AccountState | null>): void => {
    setError(''); setNotice('')
    onSensitive(label, async () => {
      if (!alive.current) return null
      try { return await work() }
      catch (cause) { if (alive.current) setError(accountErrorMessage(cause)); throw cause }
    })
  }
  const create = (event: FormEvent): void => {
    event.preventDefault()
    const label = name.trim()
    if (blocked || loading || !label || !family || family.used >= family.limit) return
    run('create', async () => {
      await window.aether.account.createChild(scope, label)
      if (alive.current) { setCreating(false); setName(''); setNotice(t('account.family.created')); await refresh() }
      return null
    })
  }
  const changeStatus = async (child: FamilyChild): Promise<void> => {
    const enable = child.status === 'disabled'
    if (!enable && !await confirmDialog({ title: t('account.family.disableTitle'), body: t('account.family.disableBody', { name: child.name }), confirmText: t('account.family.disable'), danger: true })) return
    if (!alive.current) return
    run('status', async () => {
      await window.aether.account.setChildStatus(scope, child.id, enable)
      if (alive.current) { setNotice(enable ? t('account.family.enabled') : t('account.family.disabled')); await refresh() }
      return null
    })
  }
  const enter = async (child: FamilyChild): Promise<void> => {
    if (!canReturn || child.status !== 'active') return
    if (!await confirmDialog({ title: t('account.family.enterTitle'), body: t('account.family.enterBody', { name: child.name }), confirmText: t('account.family.enterConfirm') }) || !alive.current) return
    run('enter', () => window.aether.account.enterChild(scope, child.id))
  }
  const full = !!family && family.used >= family.limit
  return <SettingsGroup title={t('account.family.groupTitle')} ariaLabel={t('account.family.groupAria')} className="account-preferences">
    <SettingsDisclosure layout="row" title={t('account.family.disclosureTitle')} description={family ? t('account.family.quotaUsed', { used: family.used, limit: family.limit }) : t('account.family.disclosureDefaultDesc')} onOpenChange={opened => { if (opened && !readOnce.current) void refresh() }}>
      <div className="account-family-toolbar"><span role="status">{loading ? t('account.family.loading') : family ? t('account.family.quotaUsed', { used: family.used, limit: family.limit }) : t('account.family.quotaLabel')}</span>
        <button type="button" className="btn account-icon-button" aria-label={t('account.family.refresh')} title={t('account.family.refresh')} disabled={blocked || loading} onClick={() => void refresh()}><Icon name="restart" size={15}/></button>
      </div>
      {error ? <InlineNotice className="account-message account-message--error" tone="error" onDismiss={() => setError('')}>{error}</InlineNotice> : null}
      {notice ? <InlineNotice className="account-message account-message--success" tone="success" onDismiss={() => setNotice('')}>{notice}</InlineNotice> : null}
      {family?.children.map(child => <SettingsDisclosure key={child.id} className="account-family-member" layout="row" title={child.name} description={child.status === 'active' ? t('account.family.statusActive') : t('account.family.statusDisabled')}>
        <div className="account-row-actions">
          {passwordAvailable && child.status === 'active' ? <button type="button" className="btn" disabled={blocked || loading} onClick={() => run('manage-login', async () => { setLoginFor(child); return null })}>{t('account.family.setLogin')}</button> : null}
          {child.status === 'active' ? <button type="button" className="btn" disabled={blocked || loading || !canReturn} onClick={() => void enter(child)}>{t('account.family.useOnDevice')}</button> : null}
          <button type="button" className="btn" disabled={blocked || loading} onClick={() => void changeStatus(child)}>{child.status === 'active' ? t('account.family.disable') : t('account.family.reenable')}</button>
        </div>
        {child.status === 'active' && !canReturn ? <p className="account-context">{t('account.family.enableReturnHint')}</p> : null}
      </SettingsDisclosure>)}
      {family && !family.used && !full ? <p className="account-context">{t('account.family.empty')}</p> : null}
      {full ? <p className="account-context">{t('account.family.quotaFull')}</p> : null}
      {family && !full && (creating ? <form className="account-profile-form account-family-create" onSubmit={create}>
        <label className="account-field"><span>{t('account.family.nameLabel')}</span><input className="field__input" autoFocus required maxLength={80} value={name} disabled={blocked} onChange={event => setName(event.target.value)} /></label>
        <div className="account-row-actions"><button type="submit" className="btn btn--primary" disabled={blocked || loading || !name.trim()}>{t('account.family.createSubmit')}</button><button type="button" className="btn" disabled={blocked} onClick={() => { setCreating(false); setName('') }}>{t('account.family.cancel')}</button></div>
      </form> : <button type="button" className="btn account-family-add" disabled={blocked || loading} onClick={() => { setCreating(true); setNotice(''); setError('') }}>{t('account.family.addChild')}</button>)}
    </SettingsDisclosure>
    {loginFor ? <ManagedChildLoginDialog key={loginFor.id} scope={scope} childId={loginFor.id} name={loginFor.name} blocked={blocked} onSensitiveSave={save => onSensitive('save-login', async () => { await save(); return null })} onClose={() => setLoginFor(null)} onSaved={() => { setLoginFor(null); setNotice(t('account.family.loginSaved')) }}/>: null}
  </SettingsGroup>
}
