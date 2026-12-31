import {
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
  type JSX
} from 'react'
import type { AccountState, ChildPasswordScope } from '@shared/account'
import { useT } from '@renderer/core/i18n'
import { ErrorText } from '@renderer/ui/ErrorText'
import { Dialog } from '@renderer/ui/Dialog'
import { SettingsDisclosure } from '../settings/SettingsGroup'
import { accountErrorMessage } from './account-errors'

type Mode = 'login' | 'recover' | 'manage' | 'self' | 'code'
type Props = { scope: ChildPasswordScope; blocked: boolean }
type SensitiveSave = (save: () => Promise<void>) => void

/** Unmount hidden credential inputs so reopening always starts masked and empty. */
function PasswordDisclosure({
  children,
  onClose,
  ...props
}: Omit<ComponentProps<typeof SettingsDisclosure>, 'defaultOpen' | 'onOpenChange'> & {
  onClose?: () => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <SettingsDisclosure
      {...props}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) onClose?.()
      }}
    >
      {open ? children : null}
    </SettingsDisclosure>
  )
}

function SecretField({
  name,
  label,
  kind,
  optional = false
}: {
  name: string
  label: string
  kind: 'current-password' | 'new-password' | 'off'
  optional?: boolean
}): JSX.Element {
  const t = useT()
  const [visible, show] = useState(false),
    hint = useId(),
    fresh = kind === 'new-password'
  return (
    <div className="account-field">
      <label htmlFor={hint}>
        {label}
        {optional ? <small>{t('account.childPwd.optionalSuffix')}</small> : null}
      </label>
      <div className="child-password-field">
        <input
          id={hint}
          className="field__input"
          name={name}
          type={visible ? 'text' : 'password'}
          required={!optional}
          maxLength={kind === 'off' ? 256 : 512}
          autoComplete={kind}
          spellCheck={false}
          aria-describedby={fresh ? hint + '-help' : undefined}
        />
        <button
          type="button"
          className="btn"
          aria-label={t(visible ? 'account.childPwd.hideField' : 'account.childPwd.showField', { label })}
          aria-pressed={visible}
          onClick={() => show((v) => !v)}
        >
          {t(visible ? 'account.childPwd.hide' : 'account.childPwd.show')}
        </button>
      </div>
      {fresh ? <small id={hint + '-help'}>{t('account.childPwd.lengthHelp')}</small> : null}
    </div>
  )
}

function PasswordForm({
  mode,
  scope,
  blocked,
  initialName = '',
  childId,
  onDone,
  onSensitiveSave,
  alternate
}: Props & {
  mode: Mode
  initialName?: string
  childId?: string
  onDone: (loginName: string) => void
  onSensitiveSave?: SensitiveSave
  alternate?: { label: string; select: () => void }
}): JSX.Element {
  const t = useT()
  const [busy, setBusy] = useState(false),
    [err, setError] = useState(''),
    [recover, setRecover] = useState(false)
  const sending = useRef(false),
    mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const active = mode === 'login' || mode === 'recover',
    fresh = mode !== 'login' && mode !== 'code',
    optional = mode === 'manage' && !!initialName
  async function submit(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault()
    if (blocked || sending.current) return
    const form = e.currentTarget,
      data = new FormData(form),
      value = (k: string) => String(data.get(k) ?? '')
    const name = mode === 'self' || mode === 'code' ? initialName : value('loginName').trim(),
      password = value('newPassword')
    const len = Array.from(password.normalize('NFC')).length
    if (fresh && (!optional || password) && (len < 15 || len > 128)) {
      setError(t('account.childPwd.lengthError'))
      const field = form.elements.namedItem('newPassword')
      if (field instanceof HTMLInputElement) field.focus()
      return
    }
    if (optional && name.toLowerCase() === initialName && !password) {
      setError(t('account.childPwd.noChanges'))
      return
    }
    const save = async (): Promise<void> => {
      if (!mounted.current || sending.current) return
      sending.current = true
      setBusy(true)
      setError('')
      try {
        const api = window.aether.account
        if (mode === 'login') await api.childPasswordLogin(scope, name, value('password'))
        else if (mode === 'code') await api.copyChildResetCode(scope, value('password'))
        else if (mode === 'recover')
          await api.childPasswordRecover(scope, name, value('recoveryKey').trim(), password)
        else if (mode === 'manage' && childId)
          await api.setManagedChildLogin(scope, childId, {
            loginName: name,
            ...(password ? { password } : {})
          })
        else if (mode === 'self')
          await api.changeOwnChildPassword(
            scope,
            recover
              ? { recoveryKey: value('recoveryKey').trim() }
              : { currentPassword: value('password') },
            password
          )
        if (mounted.current) {
          form.reset()
          onDone(name.toLowerCase())
        }
      } catch (error) {
        if (mounted.current) setError(accountErrorMessage(error))
        // Let the account page request fresh proof and retry this same save if the server requires it.
        if (onSensitiveSave) throw error
      } finally {
        sending.current = false
        if (mounted.current) setBusy(false)
      }
    }
    if (onSensitiveSave) onSensitiveSave(save)
    else await save()
  }
  return (
    <form className="account-profile-form" onSubmit={(e) => void submit(e)}>
      <fieldset disabled={busy || blocked} className="child-password-fields">
        {mode !== 'self' && mode !== 'code' ? (
          <label className="account-field">
            <span>{t('account.childPwd.loginNameLabel')}</span>
            <input
              className="field__input"
              name="loginName"
              required
              minLength={3}
              maxLength={48}
              pattern="[A-Za-z0-9][A-Za-z0-9._\-]{2,47}"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              defaultValue={initialName}
              title={t('account.childPwd.loginNameTitle')}
            />
          </label>
        ) : (
          <p className="account-context">{t('account.childPwd.loginNameValue', { name: initialName })}</p>
        )}
        {mode === 'login' || mode === 'code' || (mode === 'self' && !recover) ? (
          <SecretField
            key="old"
            name="password"
            label={active ? t('account.childPwd.childPasswordLabel') : t('account.childPwd.currentPasswordLabel')}
            kind="current-password"
          />
        ) : null}
        {mode === 'recover' || (mode === 'self' && recover) ? (
          <SecretField key="key" name="recoveryKey" label={t('account.childPwd.recoveryKeyLabel')} kind="off" />
        ) : null}
        {fresh ? (
          <SecretField
            name="newPassword"
            label={mode === 'manage' && !initialName ? t('account.childPwd.initialPasswordLabel') : t('account.childPwd.newPasswordLabel')}
            kind="new-password"
            optional={optional}
          />
        ) : null}
        {mode === 'recover' ? (
          <p className="account-context">
            {t('account.childPwd.recoverHint')}
          </p>
        ) : null}
        {mode === 'self' ? (
          <p className="account-context">{t('account.childPwd.selfHint')}</p>
        ) : null}
        {mode === 'manage' && initialName ? (
          <p className="account-context">
            {t('account.childPwd.manageHint')}
          </p>
        ) : null}
        {err ? (
          <p className="account-message account-message--error" role="alert">
            <ErrorText message={err} fallback={t('account.childPwd.errorFallback')} />
          </p>
        ) : null}
        <div className="account-actions">
          <button type="submit" className="btn btn--primary">
            {busy
              ? t('account.childPwd.submitting')
              : {
                  login: t('account.childPwd.submitLogin'),
                  recover: t('account.childPwd.submitRecover'),
                  manage: t('account.childPwd.submitManage'),
                  self: t('account.childPwd.submitSelf'),
                  code: t('account.childPwd.submitCode')
                }[mode]}
          </button>
          {mode === 'self' ? (
            <button
              type="button"
              className="btn"
              onClick={() => {
                setRecover((v) => !v)
                setError('')
              }}
            >
              {recover ? t('account.childPwd.useCurrentPassword') : t('account.childPwd.useRecoveryKey')}
            </button>
          ) : null}
          {alternate ? (
            <button type="button" className="btn" onClick={alternate.select}>
              {alternate.label}
            </button>
          ) : null}
        </div>
      </fieldset>
    </form>
  )
}

export function ChildSignIn({ scope, blocked }: Props): JSX.Element {
  const t = useT()
  const [mode, setMode] = useState<'login' | 'recover'>('login'),
    [name, setName] = useState(''),
    [notice, setNotice] = useState('')
  return (
    <PasswordDisclosure
      layout="row"
      title={t('account.childPwd.signInTitle')}
      description={t('account.childPwd.signInDesc')}
      onClose={() => {
        setMode('login')
        setName('')
        setNotice('')
      }}
    >
      {notice ? (
        <p role="status" className="account-message account-message--success">
          {notice}
        </p>
      ) : null}
      <PasswordForm
        key={mode}
        mode={mode}
        scope={scope}
        blocked={blocked}
        initialName={name}
        alternate={{
          label: mode === 'login' ? t('account.childPwd.forgotPassword') : t('account.childPwd.backToLogin'),
          select: () => {
            setMode(mode === 'login' ? 'recover' : 'login')
            setNotice('')
          }
        }}
        onDone={(n) => {
          if (mode === 'recover') {
            setName(n)
            setMode('login')
            setNotice(t('account.childPwd.resetSuccess'))
          }
        }}
      />
    </PasswordDisclosure>
  )
}

function LoginDetails({
  scope,
  blocked,
  childId,
  onDone,
  onSensitiveSave
}: Props & { childId?: string; onDone: () => void; onSensitiveSave?: SensitiveSave }): JSX.Element {
  const t = useT()
  const [info, setInfo] = useState<{ loginName: string | null } | null>(null),
    [err, setError] = useState(''),
    [retry, refresh] = useState(0)
  const { serviceUrl, userId, tenantId, sessionId } = scope
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    let current = true
    setError('')
    setInfo(null)
    void window.aether.account
      .getChildLoginInfo({ serviceUrl, userId, tenantId, sessionId }, childId)
      .then((v) => {
        if (current) setInfo(v)
      })
      .catch((e) => {
        if (current) setError(accountErrorMessage(e))
      })
    return () => {
      current = false
    }
  }, [serviceUrl, userId, tenantId, sessionId, childId, retry])
  if (err)
    return (
      <>
        <p className="account-message account-message--error" role="alert">
          <ErrorText message={err} fallback={t('account.childPwd.loadErrorFallback')} />
        </p>
        <button className="btn" onClick={() => refresh((v) => v + 1)}>
          {t('account.childPwd.retry')}
        </button>
      </>
    )
  if (!info)
    return (
      <p className="account-context" role="status">
        {t('account.childPwd.loadingSettings')}
      </p>
    )
  if (!childId && !info.loginName)
    return (
      <p className="account-context">
        {t('account.childPwd.notConfigured')}
      </p>
    )
  return (
    <>
      <PasswordForm
        mode={childId ? 'manage' : 'self'}
        scope={scope}
        childId={childId}
        initialName={info.loginName ?? ''}
        blocked={blocked}
        onDone={onDone}
        onSensitiveSave={onSensitiveSave}
      />
      {!childId ? (
        <PasswordDisclosure
          onClose={() => setCopied(false)}
          title={t('account.childPwd.backupCodeTitle')}
          description={t('account.childPwd.backupCodeDesc')}
        >
          <p className="account-context">
            {t('account.childPwd.backupCodeHint')}
          </p>
          <PasswordForm
            mode="code"
            scope={scope}
            initialName={info.loginName ?? ''}
            blocked={blocked}
            onDone={() => setCopied(true)}
          />
          {copied ? (
            <p className="account-message account-message--success" role="status">
              {t('account.childPwd.backupCodeCopied')}
            </p>
          ) : null}
        </PasswordDisclosure>
      ) : null}
    </>
  )
}

export function OwnChildPassword({
  scope,
  blocked,
  onChanged
}: Props & { onChanged: () => void }): JSX.Element {
  const t = useT()
  const [notice, setNotice] = useState('')
  return (
    <PasswordDisclosure
      layout="row"
      title={t('account.childPwd.changeTitle')}
      description={t('account.childPwd.changeDesc')}
      onClose={() => setNotice('')}
    >
      {notice ? (
        <p className="account-message account-message--success" role="status">
          {notice}
        </p>
      ) : null}
      <LoginDetails
        scope={scope}
        blocked={blocked}
        onDone={() => {
          setNotice(t('account.childPwd.changeSuccess'))
          onChanged()
        }}
      />
    </PasswordDisclosure>
  )
}

export function ManagedChildLoginDialog({
  scope,
  childId,
  name,
  blocked,
  onClose,
  onSaved,
  onSensitiveSave
}: Props & {
  childId: string
  name: string
  onClose: () => void
  onSaved: () => void
  onSensitiveSave: SensitiveSave
}): JSX.Element {
  const t = useT()
  return (
    <Dialog title={t('account.childPwd.manageDialogTitle', { name })} width={450} closeDisabled={blocked} onClose={onClose}>
      <LoginDetails
        scope={scope}
        childId={childId}
        blocked={blocked}
        onDone={onSaved}
        onSensitiveSave={onSensitiveSave}
      />
    </Dialog>
  )
}
export const childPasswordScope = (state: AccountState): ChildPasswordScope => ({
  serviceUrl: state.serviceUrl,
  userId: state.user?.id ?? null,
  tenantId: state.user?.tenantId ?? null,
  sessionId: state.user?.sessionId ?? null
})
