import { useEffect, useRef, useState, type CSSProperties, type JSX } from 'react'
import { t, useT } from '@renderer/core/i18n'
import { useApp } from '@renderer/core/app-context'
import { useModels } from '@renderer/core/engine/model-store'
import { changeSecurityMode, useSecurityMode } from '@renderer/core/engine/security-store'
import { MODE_DESCRIPTORS, type SecurityMode } from '@renderer/core/engine/security'
import { changeSessionMemoryEnabled, useMemoryScope } from '@renderer/core/engine/memory-store'
import { Icon, type IconName } from '@renderer/ui/icons'
import { Popover } from '@renderer/ui/Popover'
import { Select } from '@renderer/ui/Select'
import { Toggle } from '@renderer/features/settings/SettingsGroup'
import {
  DEFAULT_REASONING_EFFORT_TIERS,
  formatReasoningEffortLabel,
  isDisableReasoningEffort,
  normalizeReasoningEffort,
} from '@shared/reasoning-effort'
import { normalizeSessionThinkingMode, type SessionThinkingMode } from './session-thinking-store'
import { useSessionThinkingVisible } from './session-display-store'
import type { ComposerThinkingMode } from './session-request-config'
import { ComposerCodegraphRow, resolveCodegraphAgentAccess } from './ComposerCodegraphRow'
import './composer-options.css'

const EFFORT_SUMMARY_KEYS: Record<string, string> = {
  low: 'conversation.s1.composerOpts.effortSummaryLow',
  high: 'conversation.s1.composerOpts.effortSummaryHigh',
  max: 'conversation.s1.composerOpts.effortSummaryMax',
}

const EFFORT_HINT_KEYS: Record<string, string> = {
  off: 'conversation.s1.composerOpts.effortHintOff',
  low: 'conversation.s1.composerOpts.effortHintLow',
  medium: 'conversation.s1.composerOpts.effortHintMedium',
  high: 'conversation.s1.composerOpts.effortHintHigh',
  max: 'conversation.s1.composerOpts.effortHintMax',
}

interface ThinkingMenuItem {
  value: string
  label: string
  triggerLabel: string
  summary: string
  isCustom?: boolean
}

function buildThinkingMenuItems(
  supportedEfforts: readonly string[] | undefined,
  modelDefaultEffort: string | undefined,
  currentMode: ComposerThinkingMode,
): ThinkingMenuItem[] {
  const defaultNormalized = normalizeReasoningEffort(modelDefaultEffort)
  const defaultDisabled = defaultNormalized !== undefined && isDisableReasoningEffort(defaultNormalized)

  const items: ThinkingMenuItem[] = [
    { value: 'off', label: t('conversation.s1.composerOpts.off'), triggerLabel: t('conversation.s1.composerOpts.off'), summary: t('conversation.s1.composerOpts.effortOffSummary') },
  ]

  const tierList: string[] = []
  const seen = new Set<string>(['off'])
  const pushTier = (tier: string | undefined): void => {
    const normalized = normalizeReasoningEffort(tier)
    if (!normalized || isDisableReasoningEffort(normalized) || seen.has(normalized)) return
    seen.add(normalized)
    tierList.push(normalized)
  }

  const baseTiers = supportedEfforts && supportedEfforts.length > 0
    ? supportedEfforts
    : DEFAULT_REASONING_EFFORT_TIERS
  for (const tier of baseTiers) pushTier(tier)
  if (!defaultDisabled) pushTier(defaultNormalized)

  const currentEffort = currentMode !== 'auto' && currentMode !== 'off' && currentMode !== 'on'
    ? normalizeReasoningEffort(currentMode)
    : undefined
  const isExtraCurrent = Boolean(currentEffort && !seen.has(currentEffort))
  if (currentEffort) pushTier(currentEffort)

  for (const tier of tierList) {
    const lower = tier.toLowerCase()
    const friendly = formatReasoningEffortLabel(tier)
    const label = friendly
    const presetKey = EFFORT_SUMMARY_KEYS[lower]
    const isCustom = !presetKey && isExtraCurrent && tier === currentEffort
    const summary = presetKey
      ? t(presetKey)
      : isCustom
        ? t('conversation.s1.composerOpts.effortCustomSummary')
        : t('conversation.s1.composerOpts.effortExtendedSummary')
    items.push({ value: tier, label, triggerLabel: friendly, summary, ...(isCustom ? { isCustom: true } : {}) })
  }

  return items
}

const SECURITY_MENU_KEYS: Record<SecurityMode, { icon: IconName; descriptionKey: string }> = {
  safe: { icon: 'shield', descriptionKey: 'conversation.s1.composerOpts.securitySafeDesc' },
  standard: { icon: 'terminal', descriptionKey: 'conversation.s1.composerOpts.securityStandardDesc' },
  'full-access': { icon: 'lock-open', descriptionKey: 'conversation.s1.composerOpts.securityFullAccessDesc' }
}

/** 菜单里的一个选项行：名称 + 说明 + 选中勾 */
function MenuOption({
  value,
  current,
  label,
  summary,
  icon,
  disabled = false,
  onSelect
}: {
  value: string
  current: string
  label: string
  summary: string
  icon?: IconName
  disabled?: boolean
  onSelect: (value: string) => void
}): JSX.Element {
  return (
    <button
      type="button"
      role="menuitem"
      aria-current={value === current ? 'true' : undefined}
      className={`composer-options__dd-item${value === current ? ' is-active' : ''}`}
      disabled={disabled}
      onClick={() => onSelect(value)}
    >
      {icon ? <Icon name={icon} size={16} className="composer-options__dd-icon" /> : null}
      <span className="composer-options__dd-text">
        <span className="composer-options__dd-label">{label}</span>
        <span className="composer-options__dd-hint">{summary}</span>
      </span>
      <span className="composer-options__dd-check" aria-hidden="true">{value === current ? <Icon name="check" size={16} /> : null}</span>
    </button>
  )
}

function useThinkingOptions(modelId: string, thinkingMode: ComposerThinkingMode) {
  const translate = useT()
  const { models } = useModels()
  const currentModel = models.find((m) => m.id === modelId || m.modelId === modelId)
  const supportsThinking = Boolean(currentModel?.capabilities?.thinking ?? currentModel?.resolvedCapabilities?.thinking)
  const modelDefaultEffort = currentModel?.capabilities?.defaultReasoningEffort ?? currentModel?.resolvedCapabilities?.defaultReasoningEffort
  const modelSupportedEfforts = currentModel?.capabilities?.supportedReasoningEfforts ?? currentModel?.resolvedCapabilities?.supportedReasoningEfforts
  const thinkingOptions = buildThinkingMenuItems(modelSupportedEfforts, modelDefaultEffort, thinkingMode)
  const sliderIndex = thinkingOptions.findIndex(item => item.value === thinkingMode)
  const thinkDescriptor =
    thinkingOptions[sliderIndex] ??
    (thinkingMode === 'on'
      ? { value: 'on', label: translate('conversation.s1.composerOpts.on'), triggerLabel: translate('conversation.s1.composerOpts.on'), summary: translate('conversation.s1.composerOpts.effortOnSummary') }
      : thinkingOptions[0])
  return { supportsThinking, thinkingOptions, thinkDescriptor, sliderIndex }
}

export function ComposerThinkingSlider({ modelId, thinkingMode, onThinkingChange, ready }: {
  modelId: string
  thinkingMode: ComposerThinkingMode
  onThinkingChange: (mode: SessionThinkingMode) => void
  ready: boolean
}): JSX.Element {
  const translate = useT()
  const { thinkingOptions, thinkDescriptor, sliderIndex } = useThinkingOptions(modelId, thinkingMode)
  // Keep the continuous position local. Only the final detent updates the session.
  const [position, setPosition] = useState<number | null>(null)
  const pointer = useRef<number | null>(null)
  const last = thinkingOptions.length - 1
  const value = Math.min(last, position ?? Math.max(0, sliderIndex))
  const index = Math.round(value)
  const current = position === null ? thinkDescriptor : thinkingOptions[index]
  const commit = (step: number): void => {
    const mode = normalizeSessionThinkingMode(thinkingOptions[Math.round(step)]?.value)
    if (ready && mode && mode !== thinkingMode) onThinkingChange(mode)
  }
  const cancelDrag = (): void => {
    pointer.current = null
    setPosition(null)
  }
  const dense = thinkingOptions.length > 6 || thinkingOptions.some(item => item.triggerLabel.length > 6)
  const ratio = last > 0 ? value / last : 0
  const isOff = current.value === 'off'
  const fillWidth = ratio <= 0 ? '0px' : `calc(${ratio * 100}% + ${8 - ratio * 16}px)`
  const activeHintKey = EFFORT_HINT_KEYS[current.value.toLowerCase()]
  const activeHint = activeHintKey ? translate(activeHintKey) : translate('conversation.s1.composerOpts.customEffortHint')
  return (
    <div
      className={`composer-thinking${dense ? ' composer-thinking--dense' : ''}${isOff ? ' is-off' : ''}`}
      onKeyDown={event => { if (event.key === 'Escape') cancelDrag() }}
    >
      <div className="composer-thinking__heading">
        <span>{translate('conversation.s1.composerOpts.thinkingEffort')}</span>
        {dense ? (
          <div className="composer-thinking__reel" aria-hidden="true">
            <div className="composer-thinking__strip" style={{ transform: `translateX(${-value * 100}%)` }}>
              {thinkingOptions.map((item, i) => (
                <span key={item.value} className={i === index ? 'is-current' : undefined}
                  title={i === index ? current.label : item.label}>
                  {i === index ? current.triggerLabel : item.triggerLabel}
                </span>
              ))}
            </div>
          </div>
        ) : (
          <span className="composer-thinking__hint">{activeHint}</span>
        )}
      </div>
      <div className="composer-thinking__scale" style={{ '--fill': fillWidth } as CSSProperties}>
        <div className="composer-thinking__control">
          <div className="composer-thinking__track" aria-hidden="true">
            <div className="composer-thinking__fill" />
            <div className="composer-thinking__dots">
              {thinkingOptions.map((item, i) => (
                <span
                  key={item.value}
                  className={`composer-thinking__dot${i === index ? ' is-current' : i < value ? ' is-passed' : ''}`}
                />
              ))}
            </div>
          </div>
          <input
            type="range"
            aria-label={translate('conversation.s1.composerOpts.slideThinkingEffort')}
            aria-valuetext={current.label}
            min={0}
            max={last}
            step={position === null ? 1 : 'any'}
            value={value}
            disabled={!ready}
            onPointerDown={event => {
              if (event.button !== 0 || !event.isPrimary) return
              pointer.current = event.pointerId
              event.currentTarget.setPointerCapture(event.pointerId)
              setPosition(value)
            }}
            onChange={event => {
              const next = event.currentTarget.valueAsNumber
              if (pointer.current !== null) setPosition(next)
              else commit(next)
            }}
            onPointerUp={event => {
              if (event.pointerId !== pointer.current) return
              commit(event.currentTarget.valueAsNumber)
              cancelDrag()
            }}
            onPointerCancel={cancelDrag}
            onLostPointerCapture={cancelDrag}
          />
        </div>
        <div className="composer-thinking__ticks" aria-hidden="true">
          {thinkingOptions.map((item, i) => (
            <span key={item.value} className={index === i ? 'is-current' : undefined}>
              {!dense && (
                <span
                  className={ready ? 'is-interactive' : undefined}
                  onClick={() => { if (ready) commit(i) }}
                >
                  {item.triggerLabel}
                </span>
              )}
            </span>
          ))}
        </div>
        {dense && (
          <div className="composer-thinking__legend" aria-hidden="true">
            <span>{thinkingOptions[0]?.triggerLabel ?? translate('conversation.s1.composerOpts.off')}</span>
            <small>{index + 1} / {last + 1}</small>
            <span>{thinkingOptions[last].triggerLabel.length <= 6 ? thinkingOptions[last].triggerLabel : translate('conversation.s1.composerOpts.lastTier')}</span>
          </div>
        )}
      </div>
    </div>
  )
}

/** Keep session preferences together; model selection stays in the composer.
 * Nested choices share the overlay stack so Escape dismisses only the active layer. */
export function ComposerOptions({ sessionId, modelId, thinkingMode, onThinkingChange, workspacePath, agentId, agentAllowedTools, agentLoading }: { sessionId: string; modelId: string; thinkingMode: ComposerThinkingMode; onThinkingChange: (mode: SessionThinkingMode) => void; workspacePath?: string; agentId?: string; agentAllowedTools?: readonly string[]; agentLoading?: boolean }): JSX.Element {
  const translate = useT()
  const { ready } = useApp()
  const { supportsThinking, thinkingOptions, thinkDescriptor } = useThinkingOptions(modelId, thinkingMode)
  const [thinkingVisible, setThinkingVisible] = useSessionThinkingVisible(sessionId)
  const [openMenu, setOpenMenu] = useState<'memory' | 'thinking' | 'security' | null>(null)
  const [optionsOpen, setOptionsOpen] = useState(false)
  const [customEffortDraft, setCustomEffortDraft] = useState('')
  const [customEffortError, setCustomEffortError] = useState('')
  const [customEffortExpanded, setCustomEffortExpanded] = useState(false)
  const isCustomEffortActive = !['auto', 'off', 'on'].includes(thinkingMode) && !thinkingOptions.some(option => option.value === thinkingMode && !option.isCustom)
  const { mode: storedMode, loaded, loading, error, refresh } = useSecurityMode(sessionId)
  const {
    sessionOverride: memoryOverride,
    sessionEnabled,
    sessionDefaultEnabled,
    mode: memoryPolicyMode,
    memoryPolicyVersion,
    enabled: memoryEnabled,
    loaded: memoryLoaded,
    loading: memoryLoading,
    error: memoryError,
    refresh: refreshMemory
  } = useMemoryScope(sessionId)
  const mode = ready ? storedMode : null

  // 引擎重启会把安全模式 store 清空：会话就绪后补拉一次（Popover 内部管理开关状态，
  // 这里拿不到 open，改为就绪即拉，代价很小）
  useEffect(() => {
    if (ready && sessionId && !loaded && !loading && !error) void refresh(sessionId)
  }, [ready, sessionId, loaded, loading, error, refresh])

  // Memory scope is persisted by the engine (tenant + session), so refresh it
  // after a connection/session switch instead of copying it to localStorage.
  useEffect(() => {
    if (ready && sessionId && !memoryLoaded && !memoryLoading && !memoryError) void refreshMemory(sessionId)
  }, [ready, sessionId, memoryLoaded, memoryLoading, memoryError, refreshMemory])

  const secDescriptor = MODE_DESCRIPTORS.find((item) => item.value === mode)
  const thinkSummary =
    thinkingMode === 'off'
      ? translate('conversation.s1.composerOpts.thinkOffNextSend')
      : supportsThinking
        ? thinkDescriptor.summary
        : translate('conversation.s1.composerOpts.thinkUnsupportedWarning')
  const secSummary = loading
    ? translate('conversation.s1.composerOpts.loadingSecurityMode')
    : error ?? (mode ? translate(SECURITY_MENU_KEYS[mode].descriptionKey) : translate('conversation.s1.composerOpts.securityUnconfirmed'))
  const memoryV1 = memoryPolicyVersion === 1
  const memoryModePaused = memoryV1 && (memoryPolicyMode === 'off' || memoryPolicyMode === 'explicit')
  const memoryRowTitle = memoryV1 ? translate('conversation.s1.composerOpts.memoryRowTitleAuto') : translate('conversation.s1.composerOpts.memoryRowTitle')
  const memoryChoice = !memoryLoaded ? '' : memoryOverride === null ? 'default' : memoryOverride ? 'on' : 'off'
  const memoryLabel = !ready ? translate('conversation.s1.composerOpts.engineDisconnected') : memoryLoading ? translate('conversation.s1.composerOpts.syncing') : memoryEnabled === false ? translate('conversation.s1.composerOpts.serverDisabled')
    : !memoryLoaded ? translate('conversation.s1.composerOpts.unconfirmed')
      : memoryPolicyMode === 'off' ? translate('conversation.s1.composerOpts.closed')
        : memoryPolicyMode === 'explicit' ? translate('conversation.s1.composerOpts.explicitOnly')
          : memoryOverride === null ? (sessionEnabled ? translate('conversation.s1.composerOpts.memoryFollowDefaultOn') : translate('conversation.s1.composerOpts.memoryFollowDefaultOff'))
            : (sessionEnabled ? translate('conversation.s1.composerOpts.memorySessionOn') : translate('conversation.s1.composerOpts.memorySessionOff'))
  const memoryOptions = [
    { value: 'on', label: translate('conversation.s1.composerOpts.memorySessionOn'), summary: translate('conversation.s1.composerOpts.memorySessionOnSummary') },
    { value: 'off', label: translate('conversation.s1.composerOpts.memorySessionOff'), summary: translate('conversation.s1.composerOpts.memorySessionOffSummary') },
    { value: 'default', label: translate('conversation.s1.composerOpts.memoryRestoreDefault'), summary: sessionDefaultEnabled ? translate('conversation.s1.composerOpts.memoryDefaultOnSummary') : translate('conversation.s1.composerOpts.memoryDefaultOffSummary') }
  ]
  const memorySummary = memoryLoading
    ? translate('conversation.s1.composerOpts.memorySyncingSummary')
    : memoryError
      ? memoryEnabled === false ? translate('conversation.s1.composerOpts.memoryServerDisabledSummary') : translate('conversation.s1.composerOpts.memorySyncFailedSummary')
      : memoryEnabled === false
        ? translate('conversation.s1.composerOpts.memoryServerDisabledSummary')
        : !memoryLoaded ? translate('conversation.s1.composerOpts.memoryUnconfirmedSummary')
          : memoryPolicyMode === 'off' ? translate('conversation.s1.composerOpts.memoryPolicyOffSummary')
            : memoryPolicyMode === 'explicit' ? translate('conversation.s1.composerOpts.memoryPolicyExplicitSummary')
              : memoryOverride === null ? translate('conversation.s1.composerOpts.memoryDefaultSummary')
                : translate('conversation.s1.composerOpts.memoryOverrideSummary')

  const pickThinking = (next: string): void => {
    if (!ready) return
    const normalized = normalizeSessionThinkingMode(next)
    if (normalized) onThinkingChange(normalized)
  }

  const applyCustomEffort = (): void => {
    if (!ready) return
    const trimmed = customEffortDraft.trim()
    if (!trimmed) {
      setCustomEffortError(translate('conversation.s1.composerOpts.customEffortRequired'))
      return
    }
    const normalized = normalizeSessionThinkingMode(trimmed)
    if (!normalized) {
      setCustomEffortError(translate('conversation.s1.composerOpts.customEffortInvalid'))
      return
    }
    setCustomEffortDraft('')
    setCustomEffortError('')
    onThinkingChange(normalized)
    setOpenMenu(null)
  }

  const pickSecurity = (next: string): void => {
    if (next === mode || loading || !ready || !sessionId) return
    if (!MODE_DESCRIPTORS.some(item => item.value === next)) return
    void changeSecurityMode(sessionId, next as SecurityMode).catch(() => undefined)
  }

  const pickMemory = (next: string): void => {
    if (next === memoryChoice || memoryLoading || !memoryLoaded || !ready || !sessionId || memoryModePaused) return
    if (next !== 'on' && next !== 'off' && next !== 'default') return
    if (next === 'on' && memoryEnabled === false) return
    void changeSessionMemoryEnabled(sessionId, next === 'default' ? null : next === 'on').catch(() => undefined)
  }

  return (
    <>
    <Select
      className={`composer-access-picker${mode === 'full-access' ? ' is-full-access' : ''}`}
      panelClassName="composer-access-menu"
      ariaLabel={translate('conversation.s1.composerOpts.switchAccessAria', { level: secDescriptor?.label ?? translate('conversation.s1.composerOpts.unconfirmed') })}
      title={secSummary}
      triggerLabel={loading ? translate('conversation.s1.composerOpts.loadingAccess') : secDescriptor?.label ?? translate('conversation.s1.composerOpts.accessPermission')}
      value={mode ?? ''}
      options={MODE_DESCRIPTORS.map(item => ({ value: item.value, label: item.label, icon: SECURITY_MENU_KEYS[item.value].icon, description: translate(SECURITY_MENU_KEYS[item.value].descriptionKey), ...(item.value === 'full-access' ? { tone: 'warning' as const } : {}) }))}
      onChange={pickSecurity}
      disabled={!ready || loading || !sessionId}
      placement="up"
      width={340}
      hint={error ?? undefined}
      actions={error ? [{ id: 'retry-security', label: translate('conversation.s1.composerOpts.retryAccess'), icon: 'restart',
        onSelect: () => { void refresh(sessionId).catch(() => undefined) } }] : []}
    />
    <Popover
      className="composer-options"
      panelClassName="composer-options-panel"
      label={translate('conversation.s1.composerOpts.preferencesTitle')}
      placement="up"
      align="start"
      width={360}
      flush
      open={optionsOpen}
      onOpenChange={(open) => { setOptionsOpen(open); if (!open) setOpenMenu(null) }}
      trigger={({ open: isOpen }) => (
        <button
          type="button"
          className={`composer-options__trigger${isOpen ? ' is-open' : ''}`}
          title={translate('conversation.s1.composerOpts.preferencesTooltip', { access: secDescriptor?.label ?? translate('conversation.s1.composerOpts.accessUnconfirmed') })}
          aria-label={translate('conversation.s1.composerOpts.preferencesTitle')}
          aria-expanded={isOpen}
          aria-haspopup="dialog"
        >
          <Icon name="settings" size={16} />
        </button>
      )}
    >
      <div className="composer-options__popup">
        <header className="composer-options__header">
          <h3>{translate('conversation.s1.composerOpts.preferencesTitle')}</h3>
          <button type="button" className="composer-options__close" aria-label={translate('conversation.s1.composerOpts.closePreferences')} title={translate('conversation.s1.composerOpts.close')}
            onClick={() => { setOptionsOpen(false); setOpenMenu(null) }}><Icon name="close" size={16} /></button>
        </header>
        <div className="composer-options__settings">
        <div className="composer-options__row">
          <Icon name="graph" size={16} />
          <div className="composer-options__text">
            <div className="composer-options__title">{memoryRowTitle}</div>
            <div className="composer-options__summary">
              {memorySummary}
              {memoryEnabled === false && !memoryError ? (
                <button type="button" disabled={memoryLoading} onClick={() => void refreshMemory(sessionId)}>{translate('conversation.s1.composerOpts.rereadMemorySettings')}</button>
              ) : null}
            </div>
          </div>
          <Popover
            className="composer-options__dd"
            label={memoryRowTitle}
            placement="up"
            align="end"
            width={320}
            flush
            open={openMenu === 'memory'}
            onOpenChange={(open) => setOpenMenu(open ? 'memory' : null)}
            trigger={({ open: isOpen }) => (
              <button
                type="button"
                className={`composer-options__dd-btn${isOpen ? ' is-open' : ''}`}
                disabled={!ready || !sessionId || memoryLoading || !memoryLoaded || memoryModePaused}
                title={
                  !sessionId ? translate('conversation.s1.composerOpts.memoryNeedSession')
                    : memoryModePaused
                      ? memoryPolicyMode === 'explicit'
                        ? translate('conversation.s1.composerOpts.memoryExplicitTooltip')
                        : translate('conversation.s1.composerOpts.memoryOffTooltip')
                      : memoryEnabled === false ? translate('conversation.s1.composerOpts.memoryServerDisabledTooltip')
                        : translate('conversation.s1.composerOpts.memorySelectTooltip')
                }
                aria-label={translate('conversation.s1.composerOpts.labeledValue', { title: memoryRowTitle, value: memoryLabel })}
                aria-expanded={isOpen}
                aria-haspopup="menu"
              >
                <span>{memoryLabel}</span>
                <Icon className="composer-options__dd-caret" name="chevron-down" size={16} />
              </button>
            )}
          >
            <div className="composer-options__dd-menu" role="menu" aria-label={memoryRowTitle}>
              {memoryOptions.map((item) => (
                <MenuOption
                  key={item.value}
                  value={item.value}
                  current={memoryChoice}
                  label={item.label}
                  summary={item.summary}
                  icon="graph"
                  disabled={!ready || !sessionId || memoryLoading || !memoryLoaded || (item.value === 'on' && memoryEnabled === false)}
                  onSelect={(next) => { pickMemory(next); setOpenMenu(null) }}
                />
              ))}
            </div>
          </Popover>
        </div>

        {memoryError ? (
          <div className="composer-options__error">
            {translate('conversation.s1.composerOpts.memorySyncError')}
            <button type="button" onClick={() => void refreshMemory(sessionId)}>{translate('conversation.s1.composerOpts.rereadMemory')}</button>
            <details className="composer-options__diagnostics"><summary>{translate('conversation.s1.composerOpts.viewDiagnostics')}</summary><div>{memoryError}</div></details>
          </div>
        ) : null}

        <div className="composer-options__row">
          <Icon name="brain" size={16} />
          <div className="composer-options__text">
            <div className="composer-options__title">{translate('conversation.s1.composerOpts.thinkingEffort')}</div>
            <div className="composer-options__summary">{thinkSummary}</div>
          </div>
          <Popover
            className="composer-options__dd"
            label={translate('conversation.s1.composerOpts.thinkingEffort')}
            placement="up"
            align="end"
            width={320}
            flush
            open={openMenu === 'thinking'}
            onOpenChange={(open) => {
              setOpenMenu(open ? 'thinking' : null)
              if (!open) {
                setCustomEffortDraft('')
                setCustomEffortError('')
                setCustomEffortExpanded(false)
              }
            }}
            trigger={({ open: isOpen }) => (
              <button
                type="button"
                className={`composer-options__dd-btn${isOpen ? ' is-open' : ''}`}
                disabled={!ready}
                title={translate('conversation.s1.composerOpts.selectThinkingEffort')}
                aria-label={translate('conversation.s1.composerOpts.thinkingEffortAria', { value: thinkDescriptor.triggerLabel })}
                aria-expanded={isOpen}
                aria-haspopup="menu"
              >
                <span>{thinkDescriptor.triggerLabel}</span>
                <Icon className="composer-options__dd-caret" name="chevron-down" size={16} />
              </button>
            )}
          >
            <div className="composer-options__dd-menu" role="menu" aria-label={translate('conversation.s1.composerOpts.thinkingEffort')}>
              {thinkingOptions.map((item) => (
                <MenuOption
                  key={item.value}
                  value={item.value}
                  current={thinkingMode}
                  label={item.label}
                  summary={item.summary}
                  icon="brain"
                  disabled={!ready}
                  onSelect={(next) => { pickThinking(next); setOpenMenu(null) }}
                />
              ))}
              <div className="composer-options__custom-effort">
                {customEffortExpanded || isCustomEffortActive ? (
                  <>
                    <div className="composer-options__custom-effort-row">
                      <input
                        type="text"
                        className="composer-options__custom-effort-input"
                        aria-label={translate('conversation.s1.composerOpts.customEffortAria')}
                        placeholder={translate('conversation.s1.composerOpts.customEffortPlaceholder')}
                        autoFocus={customEffortExpanded}
                        disabled={!ready}
                        value={customEffortDraft}
                        onChange={(event) => {
                          setCustomEffortDraft(event.target.value)
                          if (customEffortError) setCustomEffortError('')
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            applyCustomEffort()
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="composer-options__custom-effort-btn"
                        disabled={!ready || !customEffortDraft.trim()}
                        onClick={applyCustomEffort}
                      >
                        {translate('conversation.s1.composerOpts.apply')}
                      </button>
                    </div>
                    {customEffortError ? (
                      <div className="composer-options__custom-effort-error" role="alert">{customEffortError}</div>
                    ) : null}
                  </>
                ) : (
                  <button
                    type="button"
                    className="composer-options__dd-item"
                    disabled={!ready}
                    onClick={() => setCustomEffortExpanded(true)}
                  >
                    <Icon name="settings" size={14} />
                    <span className="composer-options__dd-text">
                      <span className="composer-options__dd-label">{translate('conversation.s1.composerOpts.customTrigger')}</span>
                      <span className="composer-options__dd-hint">{translate('conversation.s1.composerOpts.customTriggerHint')}</span>
                    </span>
                  </button>
                )}
              </div>
            </div>
          </Popover>
        </div>

        <div className="composer-options__row composer-options__display-row">
          <Icon name="eye-outline" size={16} />
          <div className="composer-options__text">
            <div className="composer-options__title">{translate('conversation.s1.composerOpts.showThinking')}</div>
            <div className="composer-options__summary">{translate('conversation.s1.composerOpts.showThinkingSummary')}</div>
          </div>
          <Toggle label={translate('conversation.s1.composerOpts.showThinking')} checked={thinkingVisible} onChange={setThinkingVisible} />
        </div>

        <div className="composer-options__row">
          <Icon name="shield" size={16} />
          <div className="composer-options__text">
            <div className="composer-options__title">{translate('conversation.s1.composerOpts.securityMode')}</div>
            <div className="composer-options__summary">
              {secSummary}
              {error ? <button type="button" onClick={() => void refresh(sessionId)}>{translate('conversation.s1.composerOpts.rereadSecurityMode')}</button> : null}
            </div>
          </div>
          <Popover
            className="composer-options__dd"
            label={translate('conversation.s1.composerOpts.securityMode')}
            placement="up"
            align="end"
            width={320}
            flush
            open={openMenu === 'security'}
            onOpenChange={(open) => setOpenMenu(open ? 'security' : null)}
            trigger={({ open: isOpen }) => (
              <button
                type="button"
                className={`composer-options__dd-btn${isOpen ? ' is-open' : ''}`}
                disabled={!ready || !sessionId || loading}
                aria-label={translate('conversation.s1.composerOpts.securityModeAria', { value: secDescriptor?.label ?? translate('conversation.s1.composerOpts.unconfirmed') })}
                aria-expanded={isOpen}
                aria-haspopup="menu"
                title={
                  !sessionId
                    ? translate('conversation.s1.composerOpts.securityNeedSession')
                    : translate('conversation.s1.composerOpts.selectSecurityMode')
                }
              >
                <span>{loading ? translate('conversation.s1.composerOpts.readingEllipsis') : (secDescriptor?.label ?? translate('conversation.s1.composerOpts.statusUnknown'))}</span>
                <Icon className="composer-options__dd-caret" name="chevron-down" size={16} />
              </button>
            )}
          >
            <div className="composer-options__dd-menu" role="menu" aria-label={translate('conversation.s1.composerOpts.securityMode')}>
              {MODE_DESCRIPTORS.map((item) => (
                <MenuOption
                  key={item.value}
                  value={item.value}
                  current={mode ?? ''}
                  label={item.label}
                  summary={translate(SECURITY_MENU_KEYS[item.value].descriptionKey)}
                  icon={SECURITY_MENU_KEYS[item.value].icon}
                  disabled={!ready || !sessionId || loading}
                  onSelect={(next) => { pickSecurity(next); setOpenMenu(null) }}
                />
              ))}
            </div>
          </Popover>
        </div>
        </div>
        {workspacePath?.trim() && resolveCodegraphAgentAccess({ agentId, agentAllowedTools, agentLoading }) !== 'disabled' ? (
          <div className="composer-options__workspace">
            <ComposerCodegraphRow
              sessionId={sessionId}
              path={workspacePath}
              active={optionsOpen}
              agentId={agentId}
              agentAllowedTools={agentAllowedTools}
              agentLoading={agentLoading}
            />
          </div>
        ) : null}
      </div>
    </Popover>
    </>
  )
}
