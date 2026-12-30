import { ErrorText } from '@renderer/ui/ErrorText'
import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import type { CronAutomationRun, CronCapabilities, CronPreviewResponse, CronThinkingMode } from '@shared/automation'
import { getEngineSource } from '@renderer/core/engine/source'
import { formatDateTime, useT } from '@renderer/core/i18n'
import { Dialog } from '@renderer/ui/Dialog'
import { useMotionDismiss } from '@renderer/ui/MotionPresence'
import { Select } from '@renderer/ui/Select'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { clearAutomationMemory, getAutomationAgents, getAutomationMemory, getAutomationSessionBinding, previewAutomation, runAutomationNow, saveAutomation, setAutomationEnabled,
  type AutomationAgent, type AutomationJob, type AutomationMemorySnapshot, type AutomationSession, type AutomationSessionBinding } from './automation-client'
import { getAutomationTimeoutOptions, automationWriteBody, createAutomationDraft, draftErrors, formatDateTimeInputInZone, parseDateTimeInputInZone, scheduleFromDraft, type AutomationDraft } from './automation-draft'
import { AutomationRuns } from './AutomationRuns'
import { SettingsDisclosure } from '../settings/SettingsGroup'
import '../settings/settings-pages.css'

function toLocalInput(value: number, withSeconds = false): string {
  const date = new Date(value)
  const pad = (number: number): string => String(number).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}${withSeconds ? `:${pad(date.getSeconds())}` : ''}`
}
function formatPreviewTime(timestamp: number, timeZone?: string): string {
  return formatDateTime(timestamp, timeZone ? { timeZone } : undefined)
}

const WEEKDAY_KEYS = [0, 1, 2, 3, 4, 5, 6] as const

export function AutomationEditor({ job, capabilities, sessions, currentSessionId, currentWorkspacePath, currentAgentId, thinkingMode, initialTab = 'settings', onClose: dismiss, onSaved, onOpenRun, onManageAgent }: {
  job?: AutomationJob
  capabilities: CronCapabilities | null
  sessions: AutomationSession[]
  currentSessionId?: string
  currentWorkspacePath?: string | null
  currentAgentId?: string
  thinkingMode?: CronThinkingMode
  initialTab?: 'settings' | 'runs'
  onClose: () => void
  onSaved: (job: AutomationJob) => void
  onOpenRun: (run: CronAutomationRun) => void | Promise<void>
  onManageAgent: () => void
}): JSX.Element {
  const t = useT()
  const { show, close: onClose } = useMotionDismiss(dismiss)
  const [savedJob, setSavedJob] = useState(job)
  const [draft, setDraft] = useState(() => createAutomationDraft({ job, capabilities, sessionId: currentSessionId, workspacePath: currentWorkspacePath, agentId: currentAgentId, thinkingMode }))
  const [baselineDraft, setBaselineDraft] = useState(() => JSON.stringify(draft))
  const [tab, setTab] = useState(initialTab)
  const [isRemoteEngine, setIsRemoteEngine] = useState(false)
  const [pickingFolder, setPickingFolder] = useState(false)
  const [agents, setAgents] = useState<AutomationAgent[]>([])
  const [agentError, setAgentError] = useState('')
  const [binding, setBinding] = useState<AutomationSessionBinding | null>(null)
  const [bindingError, setBindingError] = useState(''), [bindingLoading, setBindingLoading] = useState(false)
  const [preview, setPreview] = useState<CronPreviewResponse | null>(null), [previewError, setPreviewError] = useState(''), [previewLoading, setPreviewLoading] = useState(false)
  const [saving, setSaving] = useState(false), [changingEnabled, setChangingEnabled] = useState(false), [runningNow, setRunningNow] = useState(false), [error, setError] = useState(''), [attempted, setAttempted] = useState(false)
  const [memory, setMemory] = useState<AutomationMemorySnapshot | null>(null), [clearingMemory, setClearingMemory] = useState(false)
  const [confirmManage, setConfirmManage] = useState(false)
  const owned = useRef(true), savePending = useRef(false), nameRef = useRef<HTMLInputElement>(null), formRef = useRef<HTMLFormElement>(null)
  const id = useId()
  useEffect(() => {
    owned.current = true
    const source = getEngineSource()
    const frame = requestAnimationFrame(() => { if (initialTab === 'settings') nameRef.current?.focus() })
    void getAutomationAgents().then(value => { if (owned.current && source === getEngineSource()) setAgents(value) })
      .catch(cause => { if (owned.current && source === getEngineSource()) setAgentError(cause instanceof Error ? cause.message : t('automations.editor.error.loadAgents')) })
    void window.aether?.engine?.getSnapshot?.().then(status => {
      if (owned.current && source === getEngineSource()) setIsRemoteEngine(status?.mode === 'remote')
    }).catch(() => undefined)
    return () => { owned.current = false; cancelAnimationFrame(frame) }
  }, [initialTab])
  useEffect(() => {
    let alive = true
    const source = getEngineSource()
    setBinding(null); setBindingError('')
    if (draft.target !== 'session' || !draft.sessionId) { setBindingLoading(false); return }
    setBindingLoading(true)
    void getAutomationSessionBinding(draft.sessionId).then(value => {
      if (alive && source === getEngineSource()) { setBinding(value); setBindingLoading(false) }
    }).catch(cause => { if (alive && source === getEngineSource()) { setBindingError(cause instanceof Error ? cause.message : t('automations.editor.error.loadBinding')); setBindingLoading(false) } })
    return () => { alive = false }
  }, [draft.target, draft.sessionId])
  useEffect(() => {
    let alive = true
    const source = getEngineSource()
    if (!savedJob?.id || !capabilities?.jobMemory || draft.target === 'session') { setMemory(null); return }
    void getAutomationMemory(savedJob.id).then(value => {
      if (alive && source === getEngineSource()) setMemory(value)
    }).catch(() => undefined)
    return () => { alive = false }
  }, [savedJob?.id, capabilities?.jobMemory, draft.target])
  const migrating = savedJob?.configuration?.toolProfile === 'code'
  const update = <K extends keyof AutomationDraft>(key: K, value: AutomationDraft[K]): void => setDraft(previous => ({
    ...previous, [key]: value,
    ...(['agentId', 'target', 'sessionId', 'sourceSessionId', 'workspacePath', 'workspaceMode'].includes(key) ? { confirmToolMigration: false } : {})
  }))
  const errors = useMemo(() => draftErrors(draft, capabilities), [draft, capabilities])
  const scheduleKey = JSON.stringify({ repeat: draft.repeat, runAt: draft.runAt, everyMinutes: draft.everyMinutes, intervalUnit: draft.intervalUnit, anchorAt: draft.anchorAt, localTime: draft.localTime, daysOfWeek: draft.daysOfWeek, timeZone: draft.timeZone, expression: draft.expression })
  useEffect(() => {
    let alive = true
    const source = getEngineSource()
    setPreview(null); setPreviewError('')
    if (!capabilities) { setPreviewLoading(false); return }
    let schedule: ReturnType<typeof scheduleFromDraft>
    try { schedule = scheduleFromDraft(draft) } catch (cause) { setPreviewLoading(false); setPreviewError(cause instanceof Error ? cause.message : t('automations.editor.error.invalidSchedule')); return }
    setPreviewLoading(true)
    const timer = window.setTimeout(() => {
      void previewAutomation({ schedule, count: 3 }).then(value => {
        if (alive && source === getEngineSource()) { setPreview(value); setPreviewLoading(false) }
      }).catch(cause => { if (alive && source === getEngineSource()) { setPreviewError(cause instanceof Error ? cause.message : t('automations.editor.error.previewFailed')); setPreviewLoading(false) } })
    }, 350)
    return () => { alive = false; window.clearTimeout(timer) }
    // Only schedule fields affect the preview; editing the prompt must not rerun it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scheduleKey, capabilities])
  const save = async (): Promise<void> => {
    setAttempted(true)
    if (savePending.current || changingEnabled || Object.keys(errors).length || (migrating && !draft.confirmToolMigration)) return
    if (draft.target === 'session' && (bindingLoading || bindingError)) { setError(bindingError || t('automations.editor.error.waitForBinding')); return }
    savePending.current = true; setSaving(true); setError('')
    const source = getEngineSource()
    try {
      const updated = await saveAutomation(savedJob?.id, automationWriteBody(draft, capabilities, savedJob))
      if (!owned.current || source !== getEngineSource()) return
      onSaved(updated); onClose()
    } catch (cause) { if (owned.current && source === getEngineSource()) setError(cause instanceof Error ? cause.message : t('automations.editor.error.saveFailed')) }
    finally { savePending.current = false; if (owned.current && source === getEngineSource()) setSaving(false) }
  }
  const toggleEnabled = async (): Promise<void> => {
    if (!savedJob || changingEnabled || saving || (migrating && !savedJob.enabled)) return
    const source = getEngineSource()
    setChangingEnabled(true); setError('')
    try {
      const updated = await setAutomationEnabled(savedJob.id, !savedJob.enabled)
      if (!owned.current || source !== getEngineSource()) return
      // Pausing does not commit the unsaved name, prompt, or schedule.
      setSavedJob(updated)
      setDraft(previous => {
        const next = { ...previous, enabled: updated.enabled }
        setBaselineDraft(currentBaseline => {
          try { return JSON.stringify({ ...(JSON.parse(currentBaseline) as AutomationDraft), enabled: updated.enabled }) } catch { return currentBaseline }
        })
        return next
      })
      onSaved(updated)
    } catch (cause) { if (owned.current && source === getEngineSource()) setError(cause instanceof Error ? cause.message : t('automations.editor.error.updateStatusFailed')) }
    finally { if (owned.current && source === getEngineSource()) setChangingEnabled(false) }
  }
  const hasUnsavedChanges = useMemo(() => JSON.stringify(draft) !== baselineDraft, [draft, baselineDraft])
  const runNow = async (): Promise<void> => {
    if (!savedJob || runningNow || saving || changingEnabled || migrating || hasUnsavedChanges) return
    const source = getEngineSource()
    setRunningNow(true); setError('')
    try {
      await runAutomationNow(savedJob.id)
      if (!owned.current || source !== getEngineSource()) return
      if (capabilities?.runHistory) setTab('runs')
    } catch (cause) { if (owned.current && source === getEngineSource()) setError(cause instanceof Error ? cause.message : t('automations.strip.runNowError')) }
    finally { if (owned.current && source === getEngineSource()) setRunningNow(false) }
  }
  const selectedAgent = agents.find(agent => agent.id === (draft.target === 'session' ? binding?.agentId : draft.agentId))
  const knownSessions = draft.sessionId && !sessions.some(session => session.id === draft.sessionId)
    ? [{ id: draft.sessionId, title: t('automations.editor.fallbackSessionTitle', { id: draft.sessionId }) }, ...sessions] : sessions
  const workspaceSessions = sessions.filter(session => session.workspacePath)
  if (draft.sourceSessionId && !workspaceSessions.some(session => session.id === draft.sourceSessionId)) workspaceSessions.unshift({ id: draft.sourceSessionId, title: t('automations.editor.fallbackSourceSessionTitle', { id: draft.sourceSessionId }) })
  const recentWorkspacePaths = useMemo(() => {
    const unique = new Set<string>()
    if (currentWorkspacePath?.trim()) unique.add(currentWorkspacePath.trim())
    for (const session of workspaceSessions) {
      if (session.workspacePath?.trim()) unique.add(session.workspacePath.trim())
    }
    return [...unique]
  }, [currentWorkspacePath, workspaceSessions])
  const supportsWorkspacePathTarget = capabilities?.workspacePathTarget === true
  const selectedLegacySource = workspaceSessions.find(session => session.id === draft.sourceSessionId)
  const pickWorkspaceFolder = async (): Promise<void> => {
    if (pickingFolder || disabled || isRemoteEngine) return
    setPickingFolder(true)
    try {
      const picked = await window.aether?.fs?.pickFolder?.()
      if (owned.current && picked?.trim()) {
        setDraft(previous => ({ ...previous, workspaceMode: 'path', workspacePath: picked.trim(), confirmToolMigration: false }))
      }
    } finally {
      if (owned.current) setPickingFolder(false)
    }
  }
  const supportsLegacyCron = !capabilities || capabilities.schedules.includes('legacy')
  const repeatOptions = [
    ...(capabilities?.schedules.includes('once') ? [{ value: 'once', label: t('automations.editor.repeat.once') }] : []),
    ...(capabilities?.schedules.includes('interval') ? [{ value: 'interval', label: t('automations.editor.repeat.interval') }] : []),
    ...(capabilities?.schedules.includes('calendar') ? [{ value: 'daily', label: t('automations.editor.repeat.daily') }, { value: 'weekdays', label: t('automations.editor.repeat.weekdays') }, { value: 'weekly', label: t('automations.editor.repeat.weekly') }] : []),
    ...(!capabilities || draft.repeat === 'legacy' ? [{ value: 'legacy', label: t('automations.editor.repeat.legacy') }] : [])
  ]
  const targetOptions = [
    ...(!capabilities || capabilities.targets.includes('session') ? [{ value: 'session', label: t('automations.editor.target.session'), description: t('automations.editor.target.sessionDesc') }] : []),
    ...(capabilities?.targets.includes('standalone') ? [{ value: 'standalone', label: t('automations.editor.target.standalone'), description: t('automations.editor.target.standaloneDesc') }] : []),
    ...(capabilities?.targets.includes('workspace') ? [{ value: 'workspace', label: t('automations.editor.target.workspace'), description: supportsWorkspacePathTarget ? t('automations.editor.target.workspacePathDesc') : t('automations.editor.target.workspaceSessionDesc') }] : [])
  ]
  const timeoutOptions = getAutomationTimeoutOptions()
  const hasAdvancedConfig =
    draft.repeat === 'legacy' ||
    draft.thinking !== 'auto' ||
    draft.timeoutPreset !== 'unlimited' ||
    draft.notificationPolicy !== 'all_runs' ||
    draft.missedRunPolicy === 'coalesce' ||
    draft.autoArchive ||
    Boolean(draft.description.trim())
  const initialAdvancedOpen = useRef(Boolean(job) && hasAdvancedConfig).current
  const advancedHasError = attempted && Boolean(errors.thinking || errors.timeout || (draft.repeat === 'legacy' && errors.schedule))
  const disabled = saving || changingEnabled || runningNow
  const canRunNow = Boolean(savedJob && capabilities?.manualRun && capabilities.executionSupported && !migrating)
  return <Dialog open={show} title={savedJob ? t('automations.editor.titleEdit') : t('automations.editor.titleCreate')} width={760} className="automation-editor" closeDisabled={saving} onClose={() => { if (!saving) onClose() }} footer={<>
    <div className="automation-editor__footer-status">{savedJob ? <><button className="btn btn--sm" type="button" disabled={disabled || (!savedJob.enabled && (migrating || capabilities?.executionSupported === false))} onClick={() => void toggleEnabled()}>{changingEnabled ? <Spinner size={13} /> : <Icon name={savedJob.enabled ? 'stop' : 'play'} size={13} />}{savedJob.enabled ? t('automations.card.pausedFuture') : t('automations.strip.resumed')}</button>{canRunNow ? <button className="btn btn--sm" type="button" disabled={disabled || hasUnsavedChanges} title={hasUnsavedChanges ? t('automations.editor.footer.runNowSaveFirst') : t('automations.view.runNowTitle')} onClick={() => void runNow()}>{runningNow ? <Spinner size={13} /> : <Icon name="play" size={13} />}{t('automations.view.runNow')}</button> : null}</> : <label className="automation-toggle"><input type="checkbox" checked={draft.enabled} disabled={disabled || capabilities?.executionSupported === false} onChange={event => update('enabled', event.target.checked)} />{t('automations.editor.footer.enableAfterSave')}</label>}</div>
    <button className="btn" type="button" disabled={saving} onClick={onClose}>{t('automations.common.cancel')}</button>
    {tab === 'settings' ? <button className="btn btn--primary" type="button" disabled={disabled || Boolean(errors.timeout) || (migrating && !draft.confirmToolMigration)} onClick={() => formRef.current?.requestSubmit()}>{saving ? <Spinner size={14} /> : <Icon name="check" size={14} />}{saving ? t('automations.editor.footer.saving') : t('automations.editor.footer.save')}</button> : <button className="btn btn--primary" type="button" onClick={onClose}>{t('automations.common.done')}</button>}
  </>}>
    {savedJob && capabilities?.runHistory ? <div className="automation-editor__tabs" role="tablist" aria-label={t('automations.editor.tabsAria')}><button type="button" role="tab" aria-selected={tab === 'settings'} disabled={saving} onClick={() => setTab('settings')}>{t('automations.editor.tabSettings')}</button><button type="button" role="tab" aria-selected={tab === 'runs'} disabled={saving} onClick={() => setTab('runs')}>{t('automations.runs.title')}</button></div> : null}
    {error ? <p className="automation-error" role="alert"><ErrorText message={error} /></p> : null}
    {capabilities?.executionSupported === false ? <p className="automation-note" role="status">{capabilities.reason === 'scheduler_disabled' ? t('automations.editor.schedulerDisabledNote') : t('automations.editor.authDisabledNote')}</p> : !capabilities ? <p className="automation-note">{t('automations.editor.legacyEngineNote')}</p> : null}
    {tab === 'runs' && savedJob && capabilities?.runHistory ? <AutomationRuns key={savedJob.id} jobId={savedJob.id} capabilities={capabilities} onOpenRun={onOpenRun} /> : <form ref={formRef} className="automation-editor__form" onSubmit={event => { event.preventDefault(); void save() }} onKeyDown={event => {
      // Some IMEs report their commit Enter as keyCode 229 even after isComposing clears.
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); void save() }
    }}>
      <section className="automation-editor__section">
        <label className="automation-field"><span>{t('automations.editor.field.name')}</span><input className="ui-input" ref={nameRef} value={draft.name} disabled={disabled} placeholder={t('automations.editor.field.namePlaceholder')} onChange={event => update('name', event.target.value)} aria-invalid={attempted && Boolean(errors.name)} aria-describedby={errors.name && attempted ? `${id}-name-error` : undefined} /></label>
        {attempted && errors.name ? <p id={`${id}-name-error`} className="automation-field-error">{errors.name}</p> : null}
        <label className="automation-field"><span>{t('automations.editor.field.message')}</span><textarea className="ui-input" rows={4} value={draft.message} disabled={disabled} placeholder={t('automations.editor.field.messagePlaceholder')} onChange={event => update('message', event.target.value)} aria-invalid={attempted && Boolean(errors.message)} aria-describedby={errors.message && attempted ? `${id}-message-error` : undefined} /></label>
        {attempted && errors.message ? <p id={`${id}-message-error`} className="automation-field-error">{errors.message}</p> : null}
      </section>
      <section className="automation-editor__section" aria-label={t('automations.editor.section.schedule')}>
        <div className="automation-section-heading"><h3>{t('automations.editor.section.schedule')}</h3></div>
        <div className="automation-field-grid"><div className="automation-field"><span>{t('automations.editor.field.repeat')}</span><Select panelClassName="automation-select-panel" ariaLabel={t('automations.editor.field.repeatAria')} value={draft.repeat} options={repeatOptions} disabled={disabled} onChange={value => update('repeat', value as AutomationDraft['repeat'])} /></div>
          {draft.repeat === 'once' ? <label className="automation-field"><span>{t('automations.editor.field.runAt', { timeZone: draft.timeZone })}</span><input className="ui-input" type="datetime-local" step={1} value={formatDateTimeInputInZone(draft.runAt, draft.timeZone, true)} disabled={disabled} onChange={event => { const parsed = parseDateTimeInputInZone(event.target.value, draft.timeZone); if (parsed !== null) update('runAt', parsed) }} /></label> : draft.repeat === 'interval' ? <div className="automation-field"><span>{t('automations.editor.field.interval')}</span><div className="automation-path-row"><input className="ui-input" type="number" min={draft.intervalUnit === 'seconds' ? (capabilities?.minIntervalSeconds ?? 10) : 1} step={1} value={draft.everyMinutes} disabled={disabled} onChange={event => update('everyMinutes', event.target.value)} /><Select panelClassName="automation-select-panel" ariaLabel={t('automations.editor.field.intervalUnitAria')} value={draft.intervalUnit} disabled={disabled} options={[{ value: 'minutes', label: t('automations.editor.unit.minutes') }, { value: 'seconds', label: t('automations.editor.unit.seconds') }]} onChange={value => { const nextUnit = value as 'minutes' | 'seconds'; setDraft(previous => ({ ...previous, intervalUnit: nextUnit, anchorAt: nextUnit === 'minutes' ? Math.floor(previous.anchorAt / 60000) * 60000 : Math.floor(previous.anchorAt / 1000) * 1000, everyMinutes: nextUnit === 'seconds' && Number(previous.everyMinutes) < (capabilities?.minIntervalSeconds ?? 10) ? String(capabilities?.minIntervalSeconds ?? 10) : previous.everyMinutes })) }} /></div></div> : draft.repeat === 'legacy' ? <label className="automation-field"><span>{t('automations.editor.field.cron')}</span><input className="ui-input" value={draft.expression} disabled={disabled} placeholder={t('automations.editor.field.cronPlaceholder')} onChange={event => update('expression', event.target.value)} /></label> : <label className="automation-field"><span>{t('automations.editor.field.localTime')}</span><input className="ui-input" type="time" value={draft.localTime} disabled={disabled} onChange={event => update('localTime', event.target.value)} /></label>}
        </div>
        {draft.repeat === 'weekly' ? <div className="automation-weekdays" role="group" aria-label={t('automations.editor.weekdaysAria')}>{WEEKDAY_KEYS.map(dayIndex => <button type="button" key={dayIndex} aria-pressed={draft.daysOfWeek.includes(dayIndex)} disabled={disabled} onClick={() => update('daysOfWeek', draft.daysOfWeek.includes(dayIndex) ? draft.daysOfWeek.filter(value => value !== dayIndex) : [...draft.daysOfWeek, dayIndex])}>{t(`automations.weekday.${dayIndex}`)}</button>)}</div> : null}
        {draft.repeat === 'interval' ? <label className="automation-field"><span>{t('automations.editor.field.anchorLocal')}</span><input className="ui-input" type="datetime-local" step={draft.intervalUnit === 'seconds' ? 1 : 60} value={toLocalInput(draft.anchorAt, draft.intervalUnit === 'seconds')} disabled={disabled} onChange={event => { const value = new Date(event.target.value).getTime(); if (Number.isFinite(value)) update('anchorAt', draft.intervalUnit === 'seconds' ? Math.floor(value / 1000) * 1000 : Math.floor(value / 60000) * 60000) }} /></label> : capabilities ? <label className="automation-field"><span>{t('automations.editor.field.timeZone')}</span><input className="ui-input" list={`${id}-timezones`} value={draft.timeZone} disabled={disabled} onChange={event => {
          const nextZone = event.target.value
          setDraft(previous => {
            if (previous.repeat !== 'once') return { ...previous, timeZone: nextZone }
            const wall = formatDateTimeInputInZone(previous.runAt, previous.timeZone, true)
            const reparsed = parseDateTimeInputInZone(wall, nextZone)
            return { ...previous, timeZone: nextZone, ...(reparsed !== null ? { runAt: reparsed } : {}) }
          })
        }} /><datalist id={`${id}-timezones`}>{[...new Set([draft.timeZone, 'Asia/Shanghai', 'UTC', 'Asia/Tokyo', 'Europe/London', 'America/New_York', 'America/Los_Angeles'])].map(zone => <option key={zone} value={zone} />)}</datalist></label> : null}
        <div className="automation-preview" aria-live="polite">{previewLoading ? <span><Spinner size={13} />{t('automations.editor.preview.loading')}</span> : previewError ? <p className="automation-field-error"><ErrorText message={previewError} /></p> : preview ? <><strong>{preview.summary}</strong><span>{t('automations.card.nextRun', { time: preview.nextRunAt ? formatPreviewTime(preview.nextRunAt, draft.repeat === 'interval' ? undefined : draft.timeZone) : t('automations.editor.preview.noExecutableTime') })}</span><small>{draft.repeat === 'once' ? t('automations.editor.preview.onceNote', { timeZone: draft.timeZone }) : draft.repeat === 'interval' ? t('automations.editor.preview.intervalNote') : t('automations.editor.preview.zoneNote', { timeZone: draft.timeZone })} {draft.missedRunPolicy === 'coalesce' ? t('automations.editor.preview.coalesceNote') : t('automations.editor.preview.skipNote')}{t('automations.editor.preview.overlapNote')}</small></> : <span>{savedJob?.nextRunAt ? t('automations.card.nextRun', { time: formatDateTime(savedJob.nextRunAt) }) : t('automations.editor.preview.pendingSave')}</span>}</div>
        {attempted && errors.schedule ? <p className="automation-field-error">{errors.schedule}</p> : null}
      </section>
      <section className="automation-editor__section" aria-label={t('automations.editor.section.target')}>
        <div className="automation-section-heading"><h3>{t('automations.editor.section.target')}</h3></div>
        <div className="automation-field"><span>{t('automations.editor.field.targetMode')}</span><Select panelClassName="automation-select-panel" ariaLabel={t('automations.editor.field.targetModeAria')} value={draft.target} disabled={disabled} options={targetOptions} onChange={value => update('target', value as AutomationDraft['target'])} /></div>
        {draft.target === 'session' ? <><div className="automation-field"><span>{t('automations.editor.field.session')}</span><Select panelClassName="automation-select-panel" ariaLabel={t('automations.editor.field.sessionAria')} value={draft.sessionId} disabled={disabled} triggerLabel={!draft.sessionId ? t('automations.editor.field.sessionPlaceholder') : undefined} options={knownSessions.map(session => ({ value: session.id, label: session.title, description: session.workspacePath || t('automations.editor.field.standaloneDesc') }))} onChange={value => update('sessionId', value)} /></div><p className={bindingError ? 'automation-field-error' : 'automation-note'}>{bindingLoading ? t('automations.editor.binding.loading') : bindingError || t('automations.editor.binding.note', { agent: binding?.agent?.name || selectedAgent?.name || binding?.agentId || t('automations.runs.engineDefault') })}</p></> : draft.target === 'workspace' ? <>{supportsWorkspacePathTarget && draft.workspaceMode === 'path' ? <><div className="automation-field"><span>{t('automations.editor.field.workspacePath')}</span><div className="automation-path-row"><input className="ui-input" value={draft.workspacePath} disabled={disabled} list={recentWorkspacePaths.length ? `${id}-recent-workspaces` : undefined} placeholder={isRemoteEngine ? t('automations.editor.field.workspacePathRemotePlaceholder') : t('automations.editor.field.workspacePathLocalPlaceholder')} onChange={event => update('workspacePath', event.target.value)} />{!isRemoteEngine && typeof window.aether?.fs?.pickFolder === 'function' ? <button className="btn btn--sm" type="button" disabled={disabled || pickingFolder} onClick={() => void pickWorkspaceFolder()}>{pickingFolder ? <Spinner size={13} /> : <Icon name="folder-open-outline" size={13} />}{t('automations.editor.field.pickFolder')}</button> : null}</div>{recentWorkspacePaths.length ? <datalist id={`${id}-recent-workspaces`}>{recentWorkspacePaths.map(dir => <option key={dir} value={dir} />)}</datalist> : null}</div><p className="automation-note">{t('automations.editor.workspacePath.note')}{isRemoteEngine ? t('automations.editor.workspacePath.remoteNote') : t('automations.editor.workspacePath.localNote')}</p></> : <><div className="automation-field"><span>{t('automations.editor.field.sourceSession')}</span><Select panelClassName="automation-select-panel" ariaLabel={t('automations.editor.field.sourceSessionAria')} value={draft.sourceSessionId} disabled={disabled} triggerLabel={!draft.sourceSessionId ? t('automations.editor.field.sourceSessionPlaceholder') : undefined} options={workspaceSessions.map(session => ({ value: session.id, label: session.title, description: session.workspacePath || t('automations.editor.field.sourceSessionFallbackDesc') }))} onChange={value => update('sourceSessionId', value)} /></div><p className="automation-note">{t('automations.editor.sourceSession.note')}{supportsWorkspacePathTarget ? <button type="button" className="automation-link" onClick={() => setDraft(previous => ({ ...previous, workspaceMode: 'path', workspacePath: selectedLegacySource?.workspacePath?.trim() || previous.workspacePath || currentWorkspacePath?.trim() || '' }))}>{t('automations.editor.sourceSession.switchToPath')}</button> : null}</p></>}{capabilities?.worktreeIsolation ? <div className="automation-field"><label className="automation-toggle"><input type="checkbox" checked={draft.workspaceIsolation === 'worktree'} disabled={disabled} onChange={event => update('workspaceIsolation', event.target.checked ? 'worktree' : 'direct')} />{t('automations.editor.worktree.toggle')}</label>{draft.workspaceIsolation === 'worktree' ? <><input className="ui-input" aria-label={t('automations.editor.worktree.baseRefAria')} value={draft.workspaceBaseRef} disabled={disabled} placeholder={t('automations.editor.worktree.baseRefPlaceholder')} onChange={event => update('workspaceBaseRef', event.target.value)} /><p className="automation-note">{t('automations.editor.worktree.noteBefore')}<code>aether/auto/…</code>{t('automations.editor.worktree.noteAfter')}</p></> : null}</div> : null}</> : <p className="automation-note">{t('automations.editor.standalone.note')}</p>}
        {draft.target !== 'session' ? <div className="automation-field"><span>Agent</span><Select panelClassName="automation-select-panel" ariaLabel={t('automations.editor.field.agentAria')} value={draft.agentId} disabled={disabled} options={[{ value: '', label: t('automations.editor.agent.default') }, ...(draft.agentId && !agents.some(agent => agent.id === draft.agentId) ? [{ value: draft.agentId, label: draft.agentId, description: t('automations.editor.agent.missing') }] : []), ...agents.map(agent => ({ value: agent.id, label: agent.name, description: agent.model || t('automations.editor.agent.followModel') }))]} onChange={value => update('agentId', value)} /><button className="automation-link" type="button" onClick={() => setConfirmManage(true)}>{t('automations.editor.agent.manage')}</button>{confirmManage ? <p className="automation-note">{t('automations.editor.agent.manageConfirm')}<button type="button" className="btn btn--sm" onClick={onManageAgent}>{t('automations.editor.agent.discardAndOpen')}</button><button type="button" className="btn btn--sm" onClick={() => setConfirmManage(false)}>{t('automations.editor.agent.keepEditing')}</button></p> : null}{agentError ? <p className="automation-field-error"><ErrorText message={agentError} /></p> : null}</div> : null}
        <p className="automation-note">{t('automations.editor.model.note', { model: selectedAgent?.model ? t('automations.editor.model.configured', { model: selectedAgent.model }) : t('automations.editor.model.runtime') })}</p>
        {migrating ? <div className="automation-preview">
          <p className="automation-note" role="status">{draft.target === 'session' ? t('automations.editor.migration.noteSession') : t('automations.editor.migration.noteNonSession')}</p>
          <label className="automation-toggle"><input type="checkbox" checked={draft.confirmToolMigration} disabled={disabled} onChange={event => update('confirmToolMigration', event.target.checked)} />{t('automations.editor.migration.confirm')}</label>
        </div> : null}
        {attempted && errors.target ? <p className="automation-field-error">{errors.target}</p> : null}
      </section>
      <SettingsDisclosure
        title={t('automations.editor.advanced.title')}
        description={t('automations.editor.advanced.description')}
        badge={hasAdvancedConfig ? t('automations.editor.advanced.badgeCustom') : undefined}
        defaultOpen={initialAdvancedOpen || advancedHasError}
        className="automation-advanced"
      >
        <div className="automation-advanced__body">
          {capabilities ? <><div className="automation-field"><span>{t('automations.editor.field.notification')}</span><Select panelClassName="automation-select-panel" ariaLabel={t('automations.editor.field.notificationAria')} value={draft.notificationPolicy} disabled={disabled} options={capabilities.notificationPolicies.map(value => ({ value, label: value === 'all_runs' ? t('automations.editor.notification.allRuns') : value === 'on_alert' ? t('automations.editor.notification.onAlert') : t('automations.editor.notification.silent') }))} onChange={value => update('notificationPolicy', value as AutomationDraft['notificationPolicy'])} /></div>{draft.notificationPolicy === 'on_alert' ? <p className="automation-note">{t('automations.editor.notification.onAlertNote')}</p> : null}</> : null}
          {capabilities?.missedRunPolicies?.includes('coalesce') ? <><div className="automation-field"><span>{t('automations.editor.field.missedRunPolicy')}</span><Select panelClassName="automation-select-panel" ariaLabel={t('automations.editor.field.missedRunPolicyAria')} value={draft.missedRunPolicy} disabled={disabled} options={[{ value: 'skip', label: t('automations.editor.missedRun.skip') }, { value: 'coalesce', label: t('automations.editor.missedRun.coalesce') }]} onChange={value => update('missedRunPolicy', value as AutomationDraft['missedRunPolicy'])} /></div>{draft.missedRunPolicy === 'coalesce' ? <p className="automation-note">{t('automations.editor.missedRun.coalesceNote')}</p> : null}</> : null}
          {capabilities?.autoArchive && draft.target !== 'session' ? <div className="automation-field"><label className="automation-toggle"><input type="checkbox" checked={draft.autoArchive} disabled={disabled} onChange={event => update('autoArchive', event.target.checked)} />{t('automations.editor.autoArchive.toggle')}</label><p className="automation-note">{t('automations.editor.autoArchive.note')}</p></div> : null}
          <div className="automation-field-grid"><div className="automation-field"><span>{t('automations.editor.field.thinking')}</span><Select panelClassName="automation-select-panel" ariaLabel={t('automations.editor.field.thinkingAria')} value={['auto', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'on'].includes(draft.thinking) ? draft.thinking : '__custom__'} disabled={disabled} options={[{ value: 'auto', label: t('automations.editor.thinking.auto') }, { value: 'off', label: t('automations.editor.thinking.off') }, { value: 'minimal', label: t('automations.editor.thinking.minimal') }, { value: 'low', label: t('automations.editor.thinking.low') }, { value: 'medium', label: t('automations.editor.thinking.medium') }, { value: 'high', label: t('automations.editor.thinking.high') }, { value: 'xhigh', label: t('automations.editor.thinking.xhigh') }, ...(draft.thinking === 'on' ? [{ value: 'on', label: t('automations.editor.thinking.on') }] : []), { value: '__custom__', label: t('automations.editor.thinking.custom') }]} onChange={value => update('thinking', value === '__custom__' ? (['auto', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'on'].includes(draft.thinking) ? '' : draft.thinking) : value)} /></div>
            <div className="automation-field"><span>{t('automations.editor.field.timeout')}</span><Select panelClassName="automation-select-panel" ariaLabel={t('automations.editor.field.timeoutAria')} value={draft.timeoutPreset} disabled={disabled} options={timeoutOptions} onChange={value => setDraft(previous => ({ ...previous, timeoutPreset: value, timeoutChanged: true, customTimeout: value === 'custom' && previous.timeoutPreset !== 'custom' ? previous.timeoutPreset === 'unlimited' ? '0' : previous.timeoutPreset : previous.customTimeout }))} /></div></div>
          {!['auto', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'on'].includes(draft.thinking) ? <label className="automation-field"><span id={`${id}-thinking-label`}>{t('automations.editor.field.customThinking')}</span><input className="ui-input" value={draft.thinking} disabled={disabled} placeholder={t('automations.editor.field.customThinkingPlaceholder')} aria-labelledby={`${id}-thinking-label`} aria-describedby={errors.thinking ? `${id}-thinking-error` : undefined} aria-invalid={Boolean(errors.thinking)} onChange={event => update('thinking', event.target.value)} />{errors.thinking ? <small id={`${id}-thinking-error`} className="automation-field-error">{errors.thinking}</small> : null}</label> : null}
          {draft.timeoutPreset === 'custom' ? <label className="automation-field"><span id={`${id}-timeout-label`}>{t('automations.editor.field.customTimeout')}</span><input className="ui-input" type="number" min={0} step={1} value={draft.customTimeout} disabled={disabled} aria-labelledby={`${id}-timeout-label`} aria-describedby={errors.timeout ? `${id}-timeout-error` : undefined} aria-invalid={Boolean(errors.timeout)} onChange={event => setDraft(previous => ({ ...previous, customTimeout: event.target.value, timeoutChanged: true }))} />{errors.timeout ? <small id={`${id}-timeout-error`} className="automation-field-error">{errors.timeout}</small> : null}</label> : null}
          <p className="automation-note">{t('automations.editor.timeout.note')}</p>
          {supportsLegacyCron && capabilities ? (
            <div className="automation-field">
              <label className="automation-toggle">
                <input
                  type="checkbox"
                  checked={draft.repeat === 'legacy'}
                  disabled={disabled}
                  onChange={event => update('repeat', event.target.checked ? 'legacy' : 'daily')}
                />
                {t('automations.editor.legacyCron.toggle')}
              </label>
              {draft.repeat === 'legacy' ? (
                <input
                  className="ui-input"
                  aria-label={t('automations.editor.legacyCron.aria')}
                  value={draft.expression}
                  disabled={disabled}
                  placeholder={t('automations.editor.legacyCron.placeholder')}
                  onChange={event => update('expression', event.target.value)}
                />
              ) : null}
            </div>
          ) : null}
          <label className="automation-field"><span>{t('automations.editor.field.description')}</span><input className="ui-input" value={draft.description} disabled={disabled} onChange={event => update('description', event.target.value)} /></label>
          {savedJob?.id && capabilities?.jobMemory && draft.target !== 'session' ? (
            <div className="automation-field">
              <span>{t('automations.editor.memory.title')}</span>
              <p className="automation-note">
                {memory?.exists
                  ? t('automations.editor.memory.used', { usedKb: (memory.byteLength / 1024).toFixed(1), maxKb: (memory.maxBytes / 1024).toFixed(0) })
                  : t('automations.editor.memory.empty')}
                {memory?.exists ? (
                  <button
                    type="button"
                    className="automation-link"
                    disabled={disabled || clearingMemory}
                    onClick={() => {
                      if (!savedJob?.id) return
                      setClearingMemory(true)
                      void clearAutomationMemory(savedJob.id)
                        .then(() => setMemory({ exists: false, content: '', byteLength: 0, maxBytes: memory.maxBytes, truncated: false }))
                        .catch(cause => setError(cause instanceof Error ? cause.message : t('automations.editor.error.clearMemoryFailed')))
                        .finally(() => setClearingMemory(false))
                    }}
                  >
                    {clearingMemory ? t('automations.editor.memory.clearing') : t('automations.editor.memory.clear')}
                  </button>
                ) : null}
              </p>
            </div>
          ) : null}
        </div>
      </SettingsDisclosure>
      {attempted && errors.capabilities ? <p className="automation-field-error" role="alert">{errors.capabilities}</p> : null}
    </form>}
  </Dialog>
}
