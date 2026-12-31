import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import { useT } from '@renderer/core/i18n'
import { getEngineSource, getEngineStorageKey, subscribeEngineSource } from '@renderer/core/engine/source'
import { useSessionState } from '@renderer/features/sessions/state'
import { ACTION_LABELS, DEFAULT_GUARDIAN_CONFIG, DEFAULT_NETWORK_POLICY_CONFIG, GUARDIAN_TIMEOUT_MAX_MS, GUARDIAN_TIMEOUT_MIN_MS, MODE_DESCRIPTORS, SANDBOX_DOMAIN_PRESETS, SECURITY_AUDIT_EVENT_LABELS,
  clampGuardianTimeoutMs, deletePolicy, getGuardianConfig, getNetworkPolicy, getSourceChangeProtection, listPolicies, normalizeGuardianModelKey, parseDomainListInput, resetPolicies,
  setSourceChangeProtection, updateGuardianConfig, updateNetworkPolicy, updatePolicy,
  type GuardianConfig, type NetworkPolicyConfig, type PolicyAction, type PolicyRule, type SecurityMode } from '@renderer/core/engine/security'
import { changeSecurityMode, useSecurityMode } from '@renderer/core/engine/security-store'
import { Icon } from '@renderer/ui/icons'
import { Dialog } from '@renderer/ui/Dialog'
import { InlineNotice, useDismissedValue } from '@renderer/ui/InlineNotice'
import { Spinner } from '@renderer/ui/ui-primitives'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { Select } from '@renderer/ui/Select'
import { SettingsDisclosure, Toggle } from '../settings/SettingsGroup'
import { ResourceSettingsEmpty, ResourceSettingsHeader, ResourceSettingsMenu } from '../settings/ResourceSettings'
import '../settings/settings-pages.css'
import './security-settings.css'

const MODE_LABEL_KEYS: Record<SecurityMode, string> = {
  safe: 'security.mode.safe.label',
  standard: 'security.mode.standard.label',
  'full-access': 'security.mode.fullAccess.label'
}
const MODE_SUMMARY_KEYS: Record<SecurityMode, string> = {
  safe: 'security.mode.safe.summary',
  standard: 'security.mode.standard.summary',
  'full-access': 'security.mode.fullAccess.summary'
}
const ACTION_LABEL_KEYS: Record<PolicyAction, string> = {
  allow: 'security.action.allow',
  ask: 'security.action.ask',
  deny: 'security.action.deny'
}
const GUARDIAN_TIMEOUT_MIN_SECONDS = GUARDIAN_TIMEOUT_MIN_MS / 1000
const GUARDIAN_TIMEOUT_MAX_SECONDS = GUARDIAN_TIMEOUT_MAX_MS / 1000

function formatTimeoutSeconds(ms: number): string {
  const seconds = Math.round(ms) / 1000
  return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1).replace(/\.0$/, '')
}

function parseTimeoutSecondsToMs(raw: string): number {
  const parsed = Number(raw.trim())
  if (!Number.isFinite(parsed)) return DEFAULT_GUARDIAN_CONFIG.timeoutMs
  return clampGuardianTimeoutMs(Math.round(parsed * 1000))
}

export { SECURITY_AUDIT_EVENT_LABELS }

export function SecurityView(): JSX.Element {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  // A new engine must not inherit the previous engine's rules or pending dialogs.
  return <SecuritySettingsContent key={source} source={source} />
}

function SecuritySettingsContent({ source }: { source: number }): JSX.Element {
  const t = useT()
  const { ready } = useApp()
  const actionOptions = (Object.keys(ACTION_LABELS) as PolicyAction[]).map(value => ({ value, label: t(ACTION_LABEL_KEYS[value]) }))
  const sessionState = useSessionState(getEngineStorageKey())
  const sessionTask = sessionState.tasks.find(task => task.id === sessionState.activeTaskId)
  const sessionId = sessionTask?.id ?? sessionState.homeSessionId ?? ''
  const { mode: storedMode, loading: modeLoading, error: modeError, refresh: refreshMode } = useSecurityMode(sessionId)
  const modeErrorNotice = useDismissedValue(modeError, sessionId)
  const mode = ready ? storedMode : null
  const [rules, setRules] = useState<PolicyRule[]>([])
  const [rulesLoading, setRulesLoading] = useState(false)
  const [rulesError, setRulesError] = useState('')
  const [sourceProtection, setSourceProtection] = useState(false)
  const [sourceProtectionLoading, setSourceProtectionLoading] = useState(false)
  const [sourceProtectionSaving, setSourceProtectionSaving] = useState(false)
  const [sourceProtectionError, setSourceProtectionError] = useState('')
  const [guardian, setGuardian] = useState<GuardianConfig>(DEFAULT_GUARDIAN_CONFIG)
  const [guardianModelInput, setGuardianModelInput] = useState('')
  const [guardianTimeoutInput, setGuardianTimeoutInput] = useState(() => formatTimeoutSeconds(DEFAULT_GUARDIAN_CONFIG.timeoutMs))
  const [guardianLoading, setGuardianLoading] = useState(false)
  const [guardianSaving, setGuardianSaving] = useState(false)
  const [guardianError, setGuardianError] = useState('')
  const [networkPolicy, setNetworkPolicy] = useState<NetworkPolicyConfig>(DEFAULT_NETWORK_POLICY_CONFIG)
  const [allowDomainsInput, setAllowDomainsInput] = useState('')
  const [networkPolicyLoading, setNetworkPolicyLoading] = useState(false)
  const [networkPolicySaving, setNetworkPolicySaving] = useState(false)
  const [networkPolicyError, setNetworkPolicyError] = useState('')
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')
  const [actionFilter, setActionFilter] = useState('all')
  const [detail, setDetail] = useState<PolicyRule | null>(null)
  const alive = useRef(true), sequence = useRef(0), writing = useRef(false)
  const searchInput = useRef<HTMLInputElement>(null), focusAfterRemoval = useRef(false)
  const rulesSection = useRef<HTMLElement>(null)
  const current = useCallback(() => alive.current && source === getEngineSource(), [source])

  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const loadRules = useCallback(async (clearError = true): Promise<void> => {
    if (!current()) return
    const request = ++sequence.current
    setRulesLoading(true)
    if (clearError) setRulesError('')
    try {
      const next = await listPolicies()
      if (current() && request === sequence.current) setRules(next)
    } catch (error) {
      if (current() && request === sequence.current) setRulesError(error instanceof Error ? error.message : String(error))
    } finally {
      if (current() && request === sequence.current) setRulesLoading(false)
    }
  }, [current])
  const loadSourceProtection = useCallback(async (): Promise<void> => {
    if (!current()) return
    setSourceProtectionLoading(true)
    setSourceProtectionError('')
    try {
      const enabled = await getSourceChangeProtection()
      if (current()) setSourceProtection(enabled)
    } catch (error) {
      if (current()) setSourceProtectionError(error instanceof Error ? error.message : String(error))
    } finally {
      if (current()) setSourceProtectionLoading(false)
    }
  }, [current])
  const loadGuardian = useCallback(async (): Promise<void> => {
    if (!current()) return
    setGuardianLoading(true)
    setGuardianError('')
    try {
      const config = await getGuardianConfig()
      if (current()) {
        setGuardian(config)
        setGuardianModelInput(config.modelKey ?? '')
        setGuardianTimeoutInput(formatTimeoutSeconds(config.timeoutMs))
      }
    } catch (error) {
      if (current()) setGuardianError(error instanceof Error ? error.message : String(error))
    } finally {
      if (current()) setGuardianLoading(false)
    }
  }, [current])
  const loadNetworkPolicy = useCallback(async (): Promise<void> => {
    if (!current()) return
    setNetworkPolicyLoading(true)
    setNetworkPolicyError('')
    try {
      const cfg = await getNetworkPolicy()
      if (current()) {
        setNetworkPolicy(cfg)
        setAllowDomainsInput(cfg.allowDomains.join('\n'))
      }
    } catch (error) {
      if (current()) setNetworkPolicyError(error instanceof Error ? error.message : String(error))
    } finally {
      if (current()) setNetworkPolicyLoading(false)
    }
  }, [current])
  useEffect(() => { if (ready) { void loadRules(); void loadSourceProtection(); void loadGuardian(); void loadNetworkPolicy() } }, [ready, loadRules, loadSourceProtection, loadGuardian, loadNetworkPolicy])
  useEffect(() => { if (ready) void refreshMode(sessionId) }, [ready, sessionId, refreshMode])
  useLayoutEffect(() => {
    if (!focusAfterRemoval.current) return
    focusAfterRemoval.current = false
    // A changed action can remove the focused row from the active filter.
    ;(searchInput.current ?? rulesSection.current)?.focus({ preventScroll: true })
  }, [rules])

  const toggleSourceProtection = async (next: boolean): Promise<void> => {
    if (!ready || !current() || sourceProtectionSaving) return
    const previous = sourceProtection
    setSourceProtection(next)
    setSourceProtectionSaving(true)
    setSourceProtectionError('')
    try {
      const saved = await setSourceChangeProtection(next)
      if (current()) setSourceProtection(saved)
    } catch (error) {
      if (current()) {
        setSourceProtection(previous)
        setSourceProtectionError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (current()) setSourceProtectionSaving(false)
    }
  }
  const changeMode = async (next: SecurityMode): Promise<void> => {
    if (!ready || !sessionId || modeLoading || next === mode) return
    try { await changeSecurityMode(sessionId, next) } catch { /* The shared mode store owns the error. */ }
  }
  const mutateRules = async (action: () => Promise<void>): Promise<void> => {
    if (!ready || !current() || writing.current) return
    writing.current = true
    setBusy(true)
    setRulesError('')
    try { await action() } catch (error) {
      if (current()) {
        setRulesError(error instanceof Error ? error.message : String(error))
        // Keep the failure visible while restoring authoritative values.
        await loadRules(false)
      }
    } finally {
      writing.current = false
      if (current()) setBusy(false)
    }
  }
  const patchRule = (rule: PolicyRule, patch: Partial<PolicyRule>): void => {
    const id = rule.id
    if (id === undefined) return
    void mutateRules(async () => {
      focusAfterRemoval.current = actionFilter !== 'all' && patch.action !== undefined && patch.action !== actionFilter
      setRules(previous => previous.map(item => item.id === id ? { ...item, ...patch } : item))
      await updatePolicy(id, patch)
    })
  }
  const removeRule = async (rule: PolicyRule): Promise<void> => {
    const id = rule.id
    if (id === undefined) return
    const confirmed = await confirmDialog({ title: t('security.rules.deleteRule'), body: t('security.rules.deleteConfirmBody', { name: rule.name }), confirmText: t('security.rules.deleteConfirmAction'), danger: true })
    if (confirmed) void mutateRules(async () => {
      await deletePolicy(id)
      if (current()) {
        focusAfterRemoval.current = true
        setRules(previous => previous.filter(item => item.id !== id))
      }
    })
  }
  const restoreRules = async (): Promise<void> => {
    const confirmed = await confirmDialog({ title: t('security.rules.restoreConfirmTitle'), body: t('security.rules.restoreConfirmBody'), confirmText: t('security.rules.restoreConfirmAction'), danger: true })
    if (confirmed) void mutateRules(async () => { await resetPolicies(); await loadRules() })
  }
  const saveGuardian = async (nextPatch?: Partial<GuardianConfig>): Promise<void> => {
    if (!ready || guardianSaving) return
    setGuardianSaving(true)
    setGuardianError('')
    const payload: GuardianConfig = {
      enabled: nextPatch?.enabled ?? guardian.enabled,
      maxAutoApproveRisk: 'low',
      modelKey: normalizeGuardianModelKey(nextPatch?.modelKey !== undefined ? nextPatch.modelKey : guardianModelInput),
      timeoutMs: clampGuardianTimeoutMs(nextPatch?.timeoutMs !== undefined ? nextPatch.timeoutMs : parseTimeoutSecondsToMs(guardianTimeoutInput))
    }
    try {
      const saved = await updateGuardianConfig(payload)
      if (current()) {
        setGuardian(saved)
        setGuardianModelInput(saved.modelKey ?? '')
        setGuardianTimeoutInput(formatTimeoutSeconds(saved.timeoutMs))
      }
    } catch (error) {
      if (current()) setGuardianError(error instanceof Error ? error.message : String(error))
    } finally {
      if (current()) setGuardianSaving(false)
    }
  }
  const parsedAllowDomains = parseDomainListInput(allowDomainsInput)
  const allowDomainsDirty = parsedAllowDomains.join('\n') !== networkPolicy.allowDomains.join('\n')
  const saveSandboxProxyPolicy = async (patch?: Partial<NetworkPolicyConfig>): Promise<void> => {
    if (!ready || !current() || networkPolicySaving) return
    const nextAllowDomains = patch?.allowDomains ?? parsedAllowDomains
    const nextEnabled = patch?.sandboxProxyEnabled ?? networkPolicy.sandboxProxyEnabled
    const previous = networkPolicy
    const nextPolicy: NetworkPolicyConfig = {
      ...networkPolicy,
      ...patch,
      sandboxProxyEnabled: nextEnabled,
      allowDomains: nextAllowDomains,
      allowListEnabled: nextAllowDomains.length > 0 ? true : networkPolicy.allowListEnabled,
      blockPrivateIP: true
    }
    setNetworkPolicy(nextPolicy)
    setAllowDomainsInput(nextAllowDomains.join('\n'))
    setNetworkPolicySaving(true)
    setNetworkPolicyError('')
    try {
      const saved = await updateNetworkPolicy(nextPolicy)
      if (current()) {
        setNetworkPolicy(saved)
        setAllowDomainsInput(saved.allowDomains.join('\n'))
      }
    } catch (error) {
      if (current()) {
        setNetworkPolicy(previous)
        setAllowDomainsInput(previous.allowDomains.join('\n'))
        setNetworkPolicyError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (current()) setNetworkPolicySaving(false)
    }
  }
  const appendDomainPreset = (domains: readonly string[]): void => {
    const merged = parseDomainListInput([...parsedAllowDomains, ...domains].join('\n'))
    setAllowDomainsInput(merged.join('\n'))
  }
  const guardianDirty =
    normalizeGuardianModelKey(guardianModelInput) !== guardian.modelKey ||
    parseTimeoutSecondsToMs(guardianTimeoutInput) !== guardian.timeoutMs
  const activeAdvancedCount =
    Number(sourceProtection) +
    Number(guardian.enabled) +
    Number(networkPolicy.sandboxProxyEnabled)
  const hasCustomGuardian =
    guardian.modelKey !== null ||
    guardian.timeoutMs !== DEFAULT_GUARDIAN_CONFIG.timeoutMs
  const hasAdvancedConfig =
    activeAdvancedCount > 0 ||
    hasCustomGuardian ||
    networkPolicy.allowDomains.length > 0
  const advancedDefaultOpen =
    hasAdvancedConfig ||
    Boolean(sourceProtectionError || guardianError || networkPolicyError)
  const advancedBadge =
    activeAdvancedCount > 0
      ? t('security.advanced.badgeEnabled', { count: activeAdvancedCount })
      : hasAdvancedConfig
        ? t('security.advanced.badgeConfigured')
        : undefined
  const needle = query.trim().toLocaleLowerCase()
  const visibleRules = rules.filter(rule => (actionFilter === 'all' || rule.action === actionFilter) &&
    (!needle || [rule.name, rule.command, rule.argPattern, rule.description].filter(Boolean).join(' ').toLocaleLowerCase().includes(needle)))
    .sort((a, b) => a.priority - b.priority)
  const modeDisabled = !ready || !sessionId || modeLoading
  const rulesDisabled = !ready || rulesLoading || busy
  const selectedDetail = detail && (rules.find(rule => rule.id !== undefined && rule.id === detail.id) ?? detail)

  return <div className="settings-view resource-settings settings-view--security">
    {!ready ? <p className="resource-feedback" role="status">{t('security.engineNotReady')}</p> : null}

    <div className="security-scope-heading">
      <span>{t('security.scope.currentTitle')}</span>
      <small>{t('security.scope.currentDesc')}</small>
    </div>

    <section className="security-section" aria-label={t('security.mode.title')}>
      <ResourceSettingsHeader title={t('security.mode.title')} description={sessionTask?.title ? t('security.mode.currentSessionTitle', { title: sessionTask.title }) : sessionId ? t('security.mode.sessionOnlyDesc') : t('security.mode.noSessionDesc')} />
      <div className="resource-list security-mode-list" role="radiogroup" aria-label={t('security.mode.groupAria')} aria-busy={modeLoading}>
        {MODE_DESCRIPTORS.map((descriptor, index) => <button key={descriptor.value} type="button" role="radio"
          aria-label={t(MODE_LABEL_KEYS[descriptor.value])} aria-checked={mode === descriptor.value} disabled={!ready || !sessionId} aria-disabled={modeDisabled}
          tabIndex={mode === descriptor.value || (mode === null && index === 0) ? 0 : -1}
          className="security-mode" onClick={() => void changeMode(descriptor.value)} onKeyDown={event => {
            if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
            event.preventDefault()
            if (modeDisabled) return
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? 2 :
              (index + (event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1) + 3) % 3
            event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus()
            void changeMode(MODE_DESCRIPTORS[next].value)
          }}>
          <span className="security-mode__copy"><strong>{t(MODE_LABEL_KEYS[descriptor.value])}</strong><span>{t(MODE_SUMMARY_KEYS[descriptor.value])}</span></span>
          <span className="security-mode__radio" aria-hidden="true">{mode === descriptor.value ? <Icon name="check" size={12} /> : null}</span>
        </button>)}
      </div>
      <div className="security-mode-status" role="status">
        {modeLoading ? <><Spinner size={14} /><span>{t('security.mode.loading')}</span></> : mode ? <><Icon name={mode === 'safe' ? 'shield' : 'info'} size={14} /><span>{t(mode === 'safe' ? 'security.mode.statusSafe' : 'security.mode.statusUnrestricted')}</span></> : <span>{t(sessionId ? 'security.mode.unavailable' : 'security.mode.noSession')}</span>}
        {ready && sessionId && !modeLoading && mode === null ? <button type="button" className="btn" onClick={() => void refreshMode(sessionId)}>{t('security.mode.reload')}</button> : null}
      </div>
      {modeErrorNotice.visible ? <InlineNotice className="resource-feedback is-error" tone="error" onDismiss={modeErrorNotice.dismiss}>{modeErrorNotice.value}</InlineNotice> : null}
    </section>

    <div className="security-scope-heading security-scope-heading--global">
      <span>{t('security.scope.globalTitle')}</span>
      <small>{t('security.scope.globalDesc')}</small>
    </div>

    <div className="security-disclosure-card">
      <SettingsDisclosure
        title={t('security.advanced.title')}
        description={t('security.advanced.desc')}
        badge={advancedBadge}
        defaultOpen={advancedDefaultOpen}
        layout="row"
      >
        <div className="security-advanced-stack">
          <section className="security-section" aria-label={t('security.sourceProtection.title')}>
            <ResourceSettingsHeader
              title={t('security.sourceProtection.title')}
              description={t('security.sourceProtection.desc')}
            />
            <div className="resource-list" role="list" aria-label={t('security.sourceProtection.listAria')}>
              <article role="listitem" className="resource-row">
                <div className="resource-row__main">
                  <span className="resource-row__copy">
                    <strong>{t('security.sourceProtection.toggleTitle')}</strong>
                    <span className="security-rule__description">{t('security.sourceProtection.toggleDesc')}</span>
                  </span>
                </div>
                <div className="resource-row__actions">
                  <Toggle
                    checked={sourceProtection}
                    disabled={!ready || sourceProtectionLoading || sourceProtectionSaving}
                    label={t('security.sourceProtection.toggleTitle')}
                    onChange={next => void toggleSourceProtection(next)}
                  />
                </div>
              </article>
            </div>
            {sourceProtectionError ? <InlineNotice className="resource-feedback is-error" tone="error" onDismiss={() => setSourceProtectionError('')}>{sourceProtectionError}</InlineNotice> : null}
          </section>

          <section className="security-section" aria-label={t('security.guardian.title')}>
            <ResourceSettingsHeader
              title={t('security.guardian.title')}
              description={t('security.guardian.desc')}
            />
            <div className="resource-list security-guardian-card" role="list" aria-label={t('security.guardian.listAria')}>
              <article role="listitem" className="resource-row">
                <div className="resource-row__main">
                  <span className="resource-row__copy">
                    <strong>{t('security.guardian.toggleTitle')}</strong>
                    <span className="security-rule__description">{t('security.guardian.toggleDesc')}</span>
                  </span>
                </div>
                <div className="resource-row__actions">
                  <Toggle
                    checked={guardian.enabled}
                    disabled={!ready || guardianLoading || guardianSaving}
                    label={t('security.guardian.toggleTitle')}
                    onChange={next => void saveGuardian({ enabled: next })}
                  />
                </div>
              </article>
              {guardian.enabled || hasCustomGuardian ? (
                <SettingsDisclosure
                  title={t('security.guardian.configTitle')}
                  description={guardian.modelKey
                    ? t('security.guardian.descWithModel', { model: guardian.modelKey, seconds: formatTimeoutSeconds(guardian.timeoutMs) })
                    : t('security.guardian.descFollowModel', { seconds: formatTimeoutSeconds(guardian.timeoutMs) })}
                  badge={hasCustomGuardian ? t('security.guardian.customBadge') : undefined}
                  defaultOpen={hasCustomGuardian}
                  className="security-guardian-disclosure"
                >
                  <div className="security-guardian-fields">
                    <label className="security-guardian-field">
                      <span>{t('security.guardian.modelLabel')}</span>
                      <input
                        type="text"
                        className="field__input"
                        aria-label={t('security.guardian.modelAria')}
                        placeholder={t('security.guardian.modelPlaceholder')}
                        value={guardianModelInput}
                        disabled={!ready || guardianLoading || guardianSaving}
                        onChange={event => setGuardianModelInput(event.target.value)}
                      />
                    </label>
                    <label className="security-guardian-field security-guardian-field--timeout">
                      <span>{t('security.guardian.timeoutLabel')}</span>
                      <input
                        type="number"
                        className="field__input"
                        aria-label={t('security.guardian.timeoutLabel')}
                        min={GUARDIAN_TIMEOUT_MIN_SECONDS}
                        max={GUARDIAN_TIMEOUT_MAX_SECONDS}
                        step={0.5}
                        value={guardianTimeoutInput}
                        disabled={!ready || guardianLoading || guardianSaving}
                        onChange={event => setGuardianTimeoutInput(event.target.value)}
                      />
                    </label>
                    <div className="security-guardian-actions">
                      <button
                        type="button"
                        className="btn btn--primary"
                        disabled={!ready || guardianLoading || guardianSaving || !guardianDirty}
                        onClick={() => void saveGuardian()}
                      >
                        {t(guardianSaving ? 'security.guardian.saving' : 'security.guardian.save')}
                      </button>
                    </div>
                  </div>
                </SettingsDisclosure>
              ) : null}
            </div>
            {guardianError ? <InlineNotice className="resource-feedback is-error" tone="error" onDismiss={() => setGuardianError('')}>{guardianError}</InlineNotice> : null}
          </section>

          <section className="security-section" aria-label={t('security.proxy.title')}>
            <ResourceSettingsHeader
              title={t('security.proxy.title')}
              description={t('security.proxy.desc')}
            />
            <div className="resource-list security-proxy-card" role="list" aria-label={t('security.proxy.listAria')}>
              <article role="listitem" className="resource-row">
                <div className="resource-row__main">
                  <span className="resource-row__copy">
                    <strong>{t('security.proxy.toggleTitle')}</strong>
                    <span className="security-rule__description">{t('security.proxy.toggleDesc')}</span>
                  </span>
                </div>
                <div className="resource-row__actions">
                  <Toggle
                    checked={networkPolicy.sandboxProxyEnabled}
                    disabled={!ready || networkPolicyLoading || networkPolicySaving}
                    label={t('security.proxy.toggleTitle')}
                    onChange={next => void saveSandboxProxyPolicy({ sandboxProxyEnabled: next })}
                  />
                </div>
              </article>
              <div className="security-proxy-fields">
                <label className="security-guardian-field">
                  <span>{t('security.proxy.domainsLabel', { count: parsedAllowDomains.length })}</span>
                  <textarea
                    className="field__input security-proxy-textarea"
                    aria-label={t('security.proxy.domainsAria')}
                    rows={3}
                    placeholder={'registry.npmjs.org\npypi.org\ngithub.com'}
                    value={allowDomainsInput}
                    disabled={!ready || networkPolicyLoading || networkPolicySaving}
                    onChange={event => setAllowDomainsInput(event.target.value)}
                  />
                </label>
                <div className="security-proxy-toolbar">
                  <div className="security-proxy-presets" aria-label={t('security.proxy.presetsAria')}>
                    <span className="security-proxy-presets__label">{t('security.proxy.presetsLabel')}</span>
                    {SANDBOX_DOMAIN_PRESETS.map(preset => (
                      <button
                        key={preset.label}
                        type="button"
                        className="btn btn--ghost security-proxy-preset"
                        disabled={!ready || networkPolicyLoading || networkPolicySaving}
                        onClick={() => appendDomainPreset(preset.domains)}
                      >
                        + {preset.label}
                      </button>
                    ))}
                  </div>
                  <div className="security-guardian-actions">
                    <button
                      type="button"
                      className="btn btn--primary"
                      disabled={!ready || networkPolicyLoading || networkPolicySaving || !allowDomainsDirty}
                      onClick={() => void saveSandboxProxyPolicy()}
                    >
                      {t(networkPolicySaving ? 'security.guardian.saving' : 'security.proxy.save')}
                    </button>
                  </div>
                </div>
                <p className="security-proxy-note">
                  {t('security.proxy.platformNote')}
                </p>
              </div>
            </div>
            {networkPolicyError ? <InlineNotice className="resource-feedback is-error" tone="error" onDismiss={() => setNetworkPolicyError('')}>{networkPolicyError}</InlineNotice> : null}
          </section>
        </div>
      </SettingsDisclosure>
    </div>

    <div className="security-disclosure-card">
      <SettingsDisclosure
        title={t('security.rules.title')}
        description={t('security.rules.desc')}
        badge={rules.length > 0 ? t('security.rules.badgeCount', { count: rules.length }) : undefined}
        defaultOpen={Boolean(rulesError)}
        layout="row"
      >
        <section ref={rulesSection} tabIndex={-1} className="security-section security-rules-inner" aria-label={t('security.rules.sectionAria')}>
          <div className="security-rules-toolbar">
            <span className="security-rules-toolbar__meta">{t('security.rules.toolbarMeta', { count: rules.length })}</span>
            <div className="security-rules-toolbar__actions">
              <button type="button" className="resource-icon-button" aria-label={t('security.rules.refreshAria')} title={t('security.rules.refreshTitle')} disabled={rulesDisabled}
                onClick={() => { void loadRules(); void refreshMode(sessionId) }}>{rulesLoading ? <Spinner size={16} /> : <Icon name="refresh" size={17} />}</button>
              <ResourceSettingsMenu label={t('security.rules.sectionAria')} disabled={rulesDisabled} actions={[{ label: t('security.rules.restoreDefault'), icon: 'restart', danger: true, onSelect: () => void restoreRules() }]} />
            </div>
          </div>
          {rules.length > 0 ? <div className="security-filters">
            <div className="security-search"><Icon name="search" size={15} /><input ref={searchInput} className="field__input" type="search" aria-label={t('security.rules.searchAria')} placeholder={t('security.rules.searchPlaceholder')} value={query} onChange={event => setQuery(event.target.value)} /></div>
            <Select className="settings-menu-field" ariaLabel={t('security.rules.filterAria')} value={actionFilter} onChange={setActionFilter} options={[{ value: 'all', label: t('security.rules.filterAll') }, ...actionOptions]} />
          </div> : null}
          {rulesError ? <InlineNotice className="resource-feedback is-error" tone="error" onDismiss={() => setRulesError('')}>{rulesError}</InlineNotice> : null}
          <div className="resource-list" role="list" aria-label={t('security.rules.listAria')}>
            {visibleRules.length ? visibleRules.map(rule => <article key={rule.id ?? rule.name + '-' + rule.command} role="listitem" aria-label={rule.name}
              className={'resource-row security-rule' + (rule.enabled ? '' : ' is-disabled')}>
              <button type="button" className="resource-row__main" aria-label={t('security.rules.viewRuleAria', { name: rule.name })} onClick={() => setDetail(rule)}>
                <span className="resource-row__copy"><strong>{rule.name}</strong><code className="security-rule__command" title={[rule.command, rule.argPattern].filter(Boolean).join(' ')}>{rule.command}{rule.argPattern ? ' /' + rule.argPattern + '/' : ''}</code>
                  <span className="resource-row__meta"><span>{t('security.rules.priority', { priority: rule.priority })}</span><span>{t(rule.enabled ? 'security.rules.enabled' : 'security.rules.disabled')}</span></span>
                  {rule.description ? <span className="security-rule__description" title={rule.description}>{rule.description}</span> : null}</span>
              </button>
              <div className="resource-row__actions security-rule__actions">
                <Select className="settings-menu-field" ariaLabel={t('security.rules.actionAria', { name: rule.name })} value={rule.action} disabled={rule.id === undefined || rulesDisabled}
                  width={152} options={actionOptions} onChange={next => patchRule(rule, { action: next as PolicyAction })} />
                <Toggle checked={rule.enabled} disabled={rule.id === undefined || rulesDisabled} label={t('security.rules.toggleAria', { name: rule.name })} onChange={enabled => patchRule(rule, { enabled })} />
                <ResourceSettingsMenu label={t('security.rules.menuAria', { name: rule.name })} actions={[
                  { label: t('security.rules.viewDetail'), icon: 'info', onSelect: () => setDetail(rule) },
                  { label: t('security.rules.deleteRule'), icon: 'trash', danger: true, disabled: rule.id === undefined || rulesDisabled, onSelect: () => void removeRule(rule) }
                ]} />
              </div>
            </article>) : <ResourceSettingsEmpty icon="shield" loading={rulesLoading} title={t(rulesLoading ? 'security.rules.emptyLoading' : rules.length ? 'security.rules.emptyFiltered' : ready ? 'security.rules.emptyNone' : 'security.rules.emptyOffline')} description={rules.length ? t('security.rules.emptyFilteredDesc') : undefined} />}
          </div>
          <details className="resource-disclosure security-explanation"><summary>{t('security.rules.helpTitle')}</summary><div>
            <p>{t('security.rules.helpP1')}</p>
            <p>{t('security.rules.helpP2')}</p>
            <p>{t('security.rules.helpP3')}</p>
          </div></details>
        </section>
      </SettingsDisclosure>
    </div>
    {selectedDetail ? <Dialog title={t('security.detail.title')} width={600} className="resource-editor security-rule-detail" onClose={() => setDetail(null)}
      footer={<button type="button" className="btn" onClick={() => setDetail(null)}>{t('security.detail.done')}</button>}>
      <h3>{selectedDetail.name}</h3>
      {selectedDetail.description ? <p className="resource-description">{selectedDetail.description}</p> : null}
      <dl><div><dt>{t('security.detail.command')}</dt><dd><code>{selectedDetail.command}</code></dd></div>
        <div><dt>{t('security.detail.argPattern')}</dt><dd><code>{selectedDetail.argPattern || t('security.detail.anyArgs')}</code></dd></div>
        <div><dt>{t('security.detail.action')}</dt><dd>{t(ACTION_LABEL_KEYS[selectedDetail.action])}</dd></div>
        <div><dt>{t('security.detail.priority')}</dt><dd>{selectedDetail.priority}</dd></div>
        <div><dt>{t('security.detail.status')}</dt><dd>{t(selectedDetail.enabled ? 'security.rules.enabled' : 'security.rules.disabled')}</dd></div>
        <div><dt>{t('security.detail.scope')}</dt><dd>{t('security.detail.allSessions')}</dd></div></dl>
    </Dialog> : null}
  </div>
}
