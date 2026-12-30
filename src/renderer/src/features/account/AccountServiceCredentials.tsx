import { useEffect, useRef, useState, type JSX } from 'react'
import type { AccountState, ServiceCredentialContext } from '@shared/account'
import type { EngineSnapshot, RemoteAuthCredential } from '@shared/ipc'
import { remoteServiceUrl, sameRemoteService } from '@shared/remote-service-url'
import { useApp } from '@renderer/core/app-context'
import { useT } from '@renderer/core/i18n'
import { toast } from '@renderer/core/toast'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { Select } from '@renderer/ui/Select'
import { CredentialInput } from '../settings/CredentialInput'
import { SettingsDisclosure, SettingsGroup, SettingsRow } from '../settings/SettingsGroup'
import { accountErrorMessage } from './account-errors'

type SaveCredential = (service: string, revision: number, value: RemoteAuthCredential | null) => Promise<EngineSnapshot>
const getMethods = (tr: ReturnType<typeof useT>) => [
  { value: 'api-key', label: 'API Key' },
  { value: 'bearer', label: tr('account.serviceCreds.methodBearer') }
]
const labelOf = (type: RemoteAuthCredential['type']): string => type === 'bearer' ? 'JWT' : 'API Key'

/** The live service wins; when authentication blocks startup, use the selected (saved) service. */
export function AccountServiceCredentials({ account, blocked, saving, onSave }: {
  account: AccountState; blocked: boolean; saving: boolean; onSave: SaveCredential
}): JSX.Element | null {
  const { engine: { snapshot }, userSettings, settingsLoaded } = useApp()
  const live = snapshot.phase === 'ready'
  const remote = live ? snapshot.mode === 'remote' : settingsLoaded && userSettings.engineMode === 'remote'
  if (!remote) return null
  let service: string
  try { service = remoteServiceUrl(live ? snapshot.baseUrl : userSettings.remoteBaseUrl) } catch { return null }
  const matched = account.connectionMode === 'remote' && sameRemoteService(service, account.serviceUrl)
  const personal = matched && (!!account.user || account.status === 'authenticated')
  return <ServiceDisclosure key={service} service={service} personal={personal} identity={personal ? JSON.stringify([account.user?.tenantId, account.user?.id]) : ''}
    blocked={blocked || !matched || snapshot.checkingConnection === true || snapshot.phase === 'starting' || snapshot.phase === 'installing' || snapshot.phase === 'stopping'}
    untrusted={matched && account.transport === 'http-untrusted'} saving={saving} onSave={onSave} />
}

interface EditorProps {
  service: string; personal: boolean; blocked: boolean; saving: boolean; untrusted: boolean; onSave: SaveCredential
}
function ServiceDisclosure({ identity, ...props }: EditorProps & { identity: string }): JSX.Element {
  const t = useT()
  const [open, setOpen] = useState(false)
  return <SettingsGroup title={t('account.serviceCreds.groupTitle')}>
    <div onToggle={event => { if (event.target instanceof HTMLDetailsElement) setOpen(event.target.open) }}>
      <SettingsDisclosure title={t('account.serviceCreds.disclosureTitle')} description={props.personal ? t('account.serviceCreds.disclosurePersonalDesc') : t('account.serviceCreds.disclosureDefaultDesc')}>
        {open ? <CredentialEditor key={identity} {...props} /> : null}
      </SettingsDisclosure>
    </div>
  </SettingsGroup>
}

function CredentialEditor({ service, personal, blocked, saving, untrusted, onSave }: EditorProps): JSX.Element {
  const t = useT()
  const [context, setContext] = useState<ServiceCredentialContext | null | undefined>(undefined)
  const metadata = context?.status
  const [revision, setRevision] = useState(0)
  const [draft, setDraft] = useState<{ type?: RemoteAuthCredential['type']; value?: string; generated?: boolean }>({})
  const [feedback, setFeedback] = useState<{ error?: boolean; message: string } | null>(null)
  const active = useRef(false), submitting = useRef(false)
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  useEffect(() => {
    let current = true
    void window.aether.account.getServiceCredentialContext(service).then(
      state => { if (current) setContext(state) }, () => { if (current) setContext(null) })
    return () => { current = false }
  }, [service, revision])
  const accountInUse = personal || metadata?.effective === 'account'
  const type = draft.type ?? metadata?.type ?? 'api-key'
  const typeLabel = labelOf(type), readError = metadata === null
  const disabled = blocked || !context || accountInUse
  const canApply = !disabled && draft.value !== undefined && (!untrusted || draft.value === '')
  const stored = metadata?.type && metadata.configured
    ? t(metadata.source === 'environment' ? 'account.serviceCreds.storedEnv' : 'account.serviceCreds.storedSaved', { type: labelOf(metadata.type) }) : ''
  const description = context === null ? t('account.serviceCreds.descReadError') : accountInUse ? t('account.serviceCreds.descAccountInUse')
    : metadata?.effective === 'signed-out' ? t('account.serviceCreds.descSignedOut')
      : untrusted ? t('account.serviceCreds.descUntrusted') : t('account.serviceCreds.descDefault')
  // A new personal identity, service, or closed disclosure unmounts this editor and discards its draft.
  const submit = async (): Promise<void> => {
    if (submitting.current || !canApply || !context || draft.value === undefined) return
    const clearing = draft.value === '', value = clearing ? null : { type, value: draft.value.trim() }
    if (value && !value.value) return
    submitting.current = true; setFeedback(null)
    try {
      const result = await onSave(service, context.revision, value)
      if (!active.current) return
      setDraft({}); setContext(undefined); setRevision(current => current + 1)
      if (clearing && result.connectionIssue === 'authentication-required') {
        setFeedback({ message: t('account.serviceCreds.clearedAuthRequired') })
      } else if (clearing && result.connectionIssue === 'http-trust-required') {
        setFeedback({ message: t('account.serviceCreds.clearedHttpTrust') })
      } else if (result.phase === 'error') {
        setFeedback({ error: true, message: result.error || t('account.serviceCreds.notReady') })
      } else {
        toast.success(clearing ? t('account.serviceCreds.removedToast') : t('account.serviceCreds.appliedToast'))
      }
    } catch (error) { if (active.current) setFeedback({ error: true, message: accountErrorMessage(error, t('account.serviceCreds.applyError')) }) }
    finally { submitting.current = false }
  }
  return <>
    <SettingsRow label={t('account.serviceCreds.rowLabel')} description={description}>
      <div className="engine-credential__auth" aria-busy={context === undefined || saving}>
        <Select value={type} options={getMethods(t)} ariaLabel={t('account.serviceCreds.methodAria')} width={150} disabled={disabled}
          onChange={next => { if ((next === 'api-key' || next === 'bearer') && next !== type) { setDraft({ type: next }); setFeedback(null) } }} />
        <CredentialInput key={`${type}:${accountInUse}:${revision}`} kind={type} value={draft.value} generated={draft.generated}
          personalAccount={accountInUse} disabled={disabled} readError={readError} canRemove={!accountInUse && (metadata?.source === 'stored' || readError)}
          placeholder={accountInUse ? t('account.serviceCreds.placeholderPersonal') : draft.value === '' ? t('account.serviceCreds.placeholderRemove') : stored ? t('account.serviceCreds.placeholderKeep', { stored }) : t('account.serviceCreds.placeholderEnter', { type: typeLabel })}
          edit={(value, generated) => { setDraft({ type, value, generated }); setFeedback(null) }} />
        {!accountInUse && !draft.generated ? <span className="engine-credential__hint">{type === 'bearer' ? t('account.serviceCreds.hintBearer') : t('account.serviceCreds.hintApiKey')}</span> : null}
      </div>
    </SettingsRow>
    {!accountInUse ? <div className="account-service-credential-actions"><button type="button" className="btn" disabled={!canApply} onClick={() => void submit()}>{saving ? t('account.serviceCreds.applying') : t('account.serviceCreds.apply')}</button></div> : null}
    {feedback ? <InlineNotice className={`account-message account-message--${feedback.error ? 'error' : 'success'}`} tone={feedback.error ? 'error' : 'success'} onDismiss={() => setFeedback(null)}>{feedback.message}</InlineNotice> : null}
  </>
}
