import { MIN_INTERVAL_SECONDS, type AutomationReceipt, type CronCapabilities, type CronConfigurationV2, type CronMissedRunPolicy, type CronNotificationPolicy, type CronRunStatus, type CronSchedule, type CronThinkingMode, type CronWorkspaceIsolation } from '@shared/automation'
import { isValidReasoningEffort } from '@shared/reasoning-effort'
import { formatDateTime, t } from '../../core/i18n'
import type { AutomationJob } from './automation-client'

export interface AutomationDraft {
  name: string
  message: string
  description: string
  repeat: 'once' | 'interval' | 'daily' | 'weekdays' | 'weekly' | 'legacy'
  runAt: number
  everyMinutes: string
  intervalUnit: 'minutes' | 'seconds'
  anchorAt: number
  localTime: string
  daysOfWeek: number[]
  timeZone: string
  expression: string
  target: CronConfigurationV2['target']['kind']
  sessionId: string
  workspaceMode: 'path' | 'session'
  workspacePath: string
  sourceSessionId: string
  workspaceIsolation: CronWorkspaceIsolation
  workspaceBaseRef: string
  agentId: string
  thinking: 'auto' | 'off' | 'on' | (string & {})
  timeoutPreset: string
  customTimeout: string
  timeoutChanged: boolean
  notificationPolicy: CronNotificationPolicy
  missedRunPolicy: CronMissedRunPolicy
  autoArchive: boolean
  confirmToolMigration: boolean
  enabled: boolean
}
const AUTOMATION_TIMEOUT_PRESETS = [
  { value: 'unlimited', labelKey: 'automations.timeout.unlimited' },
  { value: '120', labelKey: 'automations.timeout.2m' },
  { value: '600', labelKey: 'automations.timeout.10m' },
  { value: '1800', labelKey: 'automations.timeout.30m' },
  { value: '3600', labelKey: 'automations.timeout.60m' },
  { value: '10800', labelKey: 'automations.timeout.3h' },
  { value: '21600', labelKey: 'automations.timeout.6h' },
  { value: '86400', labelKey: 'automations.timeout.24h' },
  { value: 'custom', labelKey: 'automations.timeout.custom' }
] as const
export function getAutomationTimeoutOptions(): { value: string; label: string }[] {
  return AUTOMATION_TIMEOUT_PRESETS.map(option => ({ value: option.value, label: t(option.labelKey) }))
}
export function getRunLabel(status: CronRunStatus): string {
  return t(`automations.runStatus.${status}`)
}
export function localTimeZone(): string { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' }
interface ZoneParts { year: number; month: number; day: number; hour: number; minute: number; second?: number }
function zoneParts(at: number, timeZone: string, withSeconds = false): ZoneParts | null {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone, calendar: 'gregory', numberingSystem: 'latn',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', ...(withSeconds ? { second: '2-digit' } : {}), hourCycle: 'h23'
    })
    const parts = Object.fromEntries(formatter.formatToParts(at).map(part => [part.type, part.value]))
    return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour), minute: Number(parts.minute), ...(withSeconds ? { second: Number(parts.second) } : {}) }
  } catch { return null }
}
/** Format an epoch timestamp as a datetime-local string in the specified IANA time zone. */
export function formatDateTimeInputInZone(epochMs: number, timeZone: string, withSeconds = false): string {
  const parts = zoneParts(epochMs, timeZone, withSeconds)
  if (!parts) {
    const date = new Date(epochMs)
    const pad = (value: number): string => String(value).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}${withSeconds ? `:${pad(date.getSeconds())}` : ''}`
  }
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(parts.year).padStart(4, '0')}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}${withSeconds ? `:${pad(parts.second ?? 0)}` : ''}`
}
/** Parse a datetime-local string in the given IANA time zone, keeping the earliest instant on DST fall-back. */
export function parseDateTimeInputInZone(value: string, timeZone: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim())
  if (!match) return null
  const sec = match[6] === undefined ? 0 : Number(match[6])
  const local: ZoneParts = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]), hour: Number(match[4]), minute: Number(match[5]), second: sec }
  const nominal = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, sec)
  const offsets = new Set<number>()
  for (let hours = -36; hours <= 36; hours += 6) {
    const probe = nominal + hours * 3_600_000
    const actual = zoneParts(probe, timeZone, true)
    if (!actual) return null
    const actualNominal = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second ?? 0)
    offsets.add(actualNominal - Math.floor(probe / 1000) * 1000)
  }
  const candidates = [...offsets]
    .map(offset => nominal - offset)
    .filter(at => {
      const actual = zoneParts(at, timeZone, true)
      return Boolean(actual && actual.year === local.year && actual.month === local.month && actual.day === local.day && actual.hour === local.hour && actual.minute === local.minute && (actual.second ?? 0) === sec)
    })
    .sort((a, b) => a - b)
  return candidates[0] ?? null
}
export function automationTimeoutLabel(seconds?: number | null): string {
  if (seconds == null || seconds <= 0) return t('automations.timeout.unlimited')
  const preset = AUTOMATION_TIMEOUT_PRESETS.find(option => option.value === String(seconds))
  if (preset) return t(preset.labelKey)
  const minutes = Math.floor(seconds / 60), remainder = seconds % 60
  if (minutes && remainder) return t('automations.timeout.minutesSeconds', { minutes, seconds: remainder })
  if (minutes) return t('automations.timeout.minutes', { minutes })
  return t('automations.timeout.seconds', { seconds: remainder })
}
export function createAutomationDraft(options: { job?: AutomationJob; sessionId?: string; workspacePath?: string | null; agentId?: string; thinkingMode?: CronThinkingMode; capabilities: CronCapabilities | null; now?: number }): AutomationDraft {
  const { job, capabilities } = options
  const schedule = job?.configuration?.schedule
  const timeout = String(job?.timeoutSeconds ?? 0)
  const thinking = job ? job.thinkingMode : options.thinkingMode
  const target = job?.configuration?.target
  const supportsPathTarget = capabilities?.workspacePathTarget === true
  const workspaceMode: 'path' | 'session' = target?.kind === 'workspace'
    ? ('workspacePath' in target ? 'path' : 'session')
    : supportsPathTarget ? 'path' : 'session'
  return {
    name: job?.name ?? '', message: job?.message ?? '', description: job?.description ?? '',
    repeat: schedule?.kind === 'once' ? 'once' : schedule?.kind === 'interval' ? 'interval' : schedule?.kind === 'calendar'
      ? !schedule.daysOfWeek?.length || schedule.daysOfWeek.length === 7 ? 'daily'
        : schedule.daysOfWeek.length === 5 && [1, 2, 3, 4, 5].every(day => schedule.daysOfWeek!.includes(day)) ? 'weekdays' : 'weekly'
      : job || !capabilities ? 'legacy' : 'daily',
    runAt: schedule?.kind === 'once' ? schedule.runAt : Math.floor(((options.now ?? Date.now()) + 10 * 60000) / 1000) * 1000,
    everyMinutes: String(schedule?.kind === 'interval' ? ('everySeconds' in schedule && schedule.everySeconds !== undefined ? schedule.everySeconds : schedule.everyMinutes) : 60),
    intervalUnit: schedule?.kind === 'interval' && 'everySeconds' in schedule && schedule.everySeconds !== undefined ? 'seconds' : 'minutes',
    anchorAt: schedule?.kind === 'interval' ? schedule.anchorAt : Math.floor((options.now ?? Date.now()) / 60000) * 60000,
    localTime: schedule?.kind === 'calendar' ? schedule.localTime : '09:00',
    daysOfWeek: schedule?.kind === 'calendar' ? schedule.daysOfWeek ?? [] : [1],
    timeZone: schedule && schedule.kind !== 'interval' ? schedule.timeZone : localTimeZone(),
    expression: schedule?.kind === 'legacy' ? schedule.expression : job?.cronExpr ?? '0 9 * * 1-5',
    target: target?.kind ?? (job?.sessionId ? 'session' : capabilities?.targets.includes('standalone') ? 'standalone' : 'session'),
    sessionId: target?.kind === 'session' ? target.sessionId : job?.sessionId ?? options.sessionId ?? '',
    workspaceMode,
    workspacePath: target?.kind === 'workspace' && 'workspacePath' in target ? target.workspacePath : options.workspacePath?.trim() ?? '',
    sourceSessionId: target?.kind === 'workspace' && 'sourceSessionId' in target ? target.sourceSessionId : options.sessionId ?? '',
    workspaceIsolation: target?.kind === 'workspace' && target.isolation === 'worktree' ? 'worktree' : 'direct',
    workspaceBaseRef: target?.kind === 'workspace' && target.baseRef ? target.baseRef : '',
    agentId: job ? job.agentId ?? '' : options.agentId ?? '',
    thinking: thinking === false ? 'off' : thinking === true ? 'on' : thinking ?? 'auto',
    timeoutPreset: Number(timeout) <= 0 ? 'unlimited' : AUTOMATION_TIMEOUT_PRESETS.some(option => option.value === timeout) ? timeout : 'custom',
    customTimeout: timeout, timeoutChanged: false,
    notificationPolicy: job?.configuration?.notificationPolicy ?? 'all_runs',
    missedRunPolicy: job?.configuration?.missedRunPolicy ?? 'skip',
    autoArchive: Boolean(job?.configuration?.autoArchive),
    confirmToolMigration: false,
    enabled: job?.configuration?.toolProfile === 'code' ? false : job?.enabled ?? (capabilities ? capabilities.executionSupported : true)
  }
}
export function scheduleFromDraft(draft: AutomationDraft, minIntervalSeconds = MIN_INTERVAL_SECONDS): CronSchedule {
  if (draft.repeat === 'interval') {
    const amount = Number(draft.everyMinutes)
    if (draft.intervalUnit === 'seconds') {
      const minSeconds = Number.isSafeInteger(minIntervalSeconds) && minIntervalSeconds >= 1 ? minIntervalSeconds : MIN_INTERVAL_SECONDS
      if (!/^\d+$/.test(draft.everyMinutes.trim()) || !Number.isSafeInteger(amount) || amount < minSeconds || amount > Math.floor(Number.MAX_SAFE_INTEGER / 1000)) {
        throw new Error(t('automations.validation.minSeconds', { minSeconds }))
      }
      if (!Number.isSafeInteger(draft.anchorAt) || draft.anchorAt < 0 || draft.anchorAt > 8640000000000000 || draft.anchorAt % 1000 !== 0) {
        throw new Error(t('automations.validation.anchorSeconds'))
      }
      return { kind: 'interval', everySeconds: amount, anchorAt: draft.anchorAt }
    }
    if (!/^\d+$/.test(draft.everyMinutes.trim()) || !Number.isSafeInteger(amount) || amount < 1 || amount > Math.floor(Number.MAX_SAFE_INTEGER / 60000)) throw new Error(t('automations.validation.positiveMinutes'))
    if (!Number.isSafeInteger(draft.anchorAt) || draft.anchorAt < 0 || draft.anchorAt > 8640000000000000 || draft.anchorAt % 60000 !== 0) throw new Error(t('automations.validation.anchorMinutes'))
    return { kind: 'interval', everyMinutes: amount, anchorAt: draft.anchorAt }
  }
  try { new Intl.DateTimeFormat(undefined, { timeZone: draft.timeZone }).format(0) } catch { throw new Error(t('automations.validation.invalidTimeZone')) }
  if (draft.repeat === 'once') {
    if (!Number.isSafeInteger(draft.runAt) || draft.runAt < 0 || draft.runAt > 8640000000000000) throw new Error(t('automations.validation.invalidRunAt'))
    return { kind: 'once', runAt: draft.runAt, timeZone: draft.timeZone }
  }
  if (draft.repeat === 'legacy') {
    if (!draft.expression.trim()) throw new Error(t('automations.validation.expressionRequired'))
    return { kind: 'legacy', expression: draft.expression.trim(), timeZone: draft.timeZone }
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.localTime)) throw new Error(t('automations.validation.invalidLocalTime'))
  const days = draft.repeat === 'weekdays' ? [1, 2, 3, 4, 5] : draft.repeat === 'weekly' ? draft.daysOfWeek : []
  if (draft.repeat === 'weekly' && (!days.length || days.some(day => !Number.isInteger(day) || day < 0 || day > 6))) throw new Error(t('automations.validation.weekdayRequired'))
  return { kind: 'calendar', localTime: draft.localTime, timeZone: draft.timeZone, ...(days.length ? { daysOfWeek: [...new Set(days)].sort() } : {}) }
}
export function draftErrors(draft: AutomationDraft, capabilities: CronCapabilities | null): Partial<Record<'name' | 'message' | 'schedule' | 'target' | 'thinking' | 'timeout' | 'capabilities', string>> {
  const errors: ReturnType<typeof draftErrors> = {}
  if (!draft.name.trim()) errors.name = t('automations.validation.nameRequired')
  if (!draft.message.trim()) errors.message = t('automations.validation.messageRequired')
  try {
    const schedule = scheduleFromDraft(draft, capabilities?.minIntervalSeconds)
    if (capabilities && !capabilities.schedules.includes(schedule.kind)) errors.schedule = t('automations.validation.scheduleUnsupported')
  } catch (error) { errors.schedule = error instanceof Error ? error.message : t('automations.validation.scheduleInvalid') }
  if (draft.target === 'session' && !draft.sessionId) errors.target = t('automations.validation.sessionRequired')
  if (draft.target === 'workspace') {
    if (draft.workspaceMode === 'path' && !draft.workspacePath.trim()) errors.target = t('automations.validation.workspacePathRequired')
    if (draft.workspaceMode === 'session' && !draft.sourceSessionId) errors.target = t('automations.validation.sourceSessionRequired')
  }
  if (capabilities && !capabilities.targets.includes(draft.target)) errors.target = t('automations.validation.targetUnsupported')
  if (draft.thinking !== 'auto' && draft.thinking !== 'off' && draft.thinking !== 'on' && !isValidReasoningEffort(draft.thinking)) {
    errors.thinking = t('automations.validation.invalidThinking')
  }
  const seconds = draft.timeoutPreset === 'unlimited' ? '0' : draft.timeoutPreset === 'custom' ? draft.customTimeout : draft.timeoutPreset
  if (!/^\d+$/.test(seconds.trim()) || !Number.isSafeInteger(Number(seconds))) errors.timeout = t('automations.validation.invalidTimeout')
  if (capabilities && !capabilities.executionSupported && draft.enabled) errors.capabilities = t('automations.validation.executionUnsupported')
  if (capabilities && !capabilities.notificationPolicies.includes(draft.notificationPolicy)) errors.capabilities = t('automations.validation.notificationPolicyUnsupported')
  return errors
}
/** Names/metadata can be edited without replacing the legacy null/0 timeout. */
export function automationWriteBody(draft: AutomationDraft, capabilities: CronCapabilities | null, job?: AutomationJob): object {
  const migrating = job?.configuration?.toolProfile === 'code'
  if (migrating && (!draft.confirmToolMigration || job.revision === undefined)) {
    throw new Error(t('automations.validation.confirmToolMigration'))
  }
  const errors = draftErrors(draft, capabilities)
  if (Object.keys(errors).length) throw new Error(Object.values(errors)[0])
  const seconds = Number(draft.timeoutPreset === 'unlimited' ? 0 : draft.timeoutPreset === 'custom' ? draft.customTimeout : draft.timeoutPreset)
  const thinkingMode = draft.thinking === 'off' ? false : draft.thinking === 'on' ? true : draft.thinking === 'auto' ? null : draft.thinking.trim()
  const common = { name: draft.name.trim(), message: draft.message.trim(), description: draft.description.trim(), thinkingMode,
    ...(!job || draft.timeoutChanged ? { timeoutSeconds: seconds > 0 ? seconds : null } : {}),
    ...(migrating ? { confirmToolMigration: true, enabled: false } : !job || draft.enabled !== job.enabled ? { enabled: draft.enabled } : {}) }
  if (!capabilities) {
    if (job?.configuration) throw new Error(t('automations.validation.legacyEngineCannotEditV2'))
    return { ...common, cronExpr: draft.expression.trim(), sessionId: job?.sessionId || draft.sessionId }
  }
  const supportsWorktree = capabilities.worktreeIsolation === true
  const worktreeExtra = draft.target === 'workspace' && supportsWorktree && draft.workspaceIsolation === 'worktree'
    ? { isolation: 'worktree' as const, ...(draft.workspaceBaseRef.trim() ? { baseRef: draft.workspaceBaseRef.trim() } : {}) }
    : {}
  const target: CronConfigurationV2['target'] = draft.target === 'session'
    ? { kind: 'session', sessionId: draft.sessionId }
    : draft.target === 'workspace'
      ? draft.workspaceMode === 'path'
        ? { kind: 'workspace', workspacePath: draft.workspacePath.trim(), ...worktreeExtra }
        : { kind: 'workspace', sourceSessionId: draft.sourceSessionId, ...worktreeExtra }
      : { kind: 'standalone' }
  const supportsCoalesce = capabilities.missedRunPolicies?.includes('coalesce') === true
  const supportsAutoArchive = capabilities.autoArchive === true
  return { ...common, ...(draft.target === 'session' ? {} : draft.agentId ? { agentId: draft.agentId } : job?.agentId ? { agentId: null } : {}), configuration: {
    version: 2, schedule: scheduleFromDraft(draft, capabilities.minIntervalSeconds), target, notificationPolicy: draft.notificationPolicy,
    ...(supportsCoalesce && draft.missedRunPolicy === 'coalesce' ? { missedRunPolicy: 'coalesce' as const } : {}),
    ...(supportsAutoArchive && draft.target !== 'session' && draft.autoArchive ? { autoArchive: true } : {}),
    toolProfile: 'general'
  }, ...(job?.revision !== undefined ? { expectedRevision: job.revision } : {}) }
}
export function scheduleLabel(job: Pick<AutomationJob, 'configuration' | 'cronExpr'>): string {
  const schedule = job.configuration?.schedule
  if (!schedule) return job.cronExpr || t('automations.schedule.unavailable')
  if (schedule.kind === 'once') {
    return t('automations.schedule.once', {
      time: formatDateTime(schedule.runAt, { timeZone: schedule.timeZone, hour12: false }),
      timeZone: schedule.timeZone
    })
  }
  if (schedule.kind === 'interval') {
    return 'everySeconds' in schedule && schedule.everySeconds !== undefined
      ? t('automations.schedule.everySeconds', { count: schedule.everySeconds })
      : t('automations.schedule.everyMinutes', { count: schedule.everyMinutes })
  }
  if (schedule.kind === 'legacy') return `${schedule.expression} · ${schedule.timeZone}`
  const days = schedule.daysOfWeek
  const label = !days?.length || days.length === 7 ? t('automations.schedule.daily')
    : days.length === 5 && [1, 2, 3, 4, 5].every(day => days.includes(day)) ? t('automations.schedule.weekdays')
      : days.map(day => t(`automations.weekday.${day}`)).join(t('automations.common.listSep'))
  return `${label} ${schedule.localTime} · ${schedule.timeZone}`
}
export function parseAutomationReceipt(value: unknown): AutomationReceipt | null {
  let parsed: unknown = value
  if (typeof value === 'string') { try { parsed = JSON.parse(value) } catch { return null } }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const candidate = record.automationReceipt ?? parsed
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null
  const receipt = candidate as Record<string, unknown>
  if (receipt.kind !== 'automation' || receipt.schemaVersion !== 2 || typeof receipt.jobId !== 'string' || !receipt.jobId.trim()
    || !['created', 'updated', 'enabled', 'disabled', 'deleted'].includes(String(receipt.operation))) return null
  const status = receipt.status === 'deleted' || receipt.status === 'not_found' ? receipt.status : undefined
  let snapshot: AutomationReceipt['snapshot']
  if (receipt.snapshot && typeof receipt.snapshot === 'object' && !Array.isArray(receipt.snapshot)) {
    const raw = receipt.snapshot as Record<string, unknown>
    if (typeof raw.name === 'string' && raw.name.trim() && typeof raw.scheduleSummary === 'string' && raw.scheduleSummary.trim()) {
      const scheduleKind = ['once', 'interval', 'calendar', 'legacy'].includes(String(raw.scheduleKind))
        ? (raw.scheduleKind as NonNullable<AutomationReceipt['snapshot']>['scheduleKind'])
        : undefined
      const targetKind = ['session', 'standalone', 'workspace'].includes(String(raw.targetKind))
        ? (raw.targetKind as NonNullable<AutomationReceipt['snapshot']>['targetKind'])
        : undefined
      snapshot = {
        name: raw.name.trim(),
        scheduleSummary: raw.scheduleSummary.trim(),
        ...(scheduleKind ? { scheduleKind } : {}),
        ...(targetKind ? { targetKind } : {})
      }
    }
  }
  return {
    kind: 'automation',
    schemaVersion: 2,
    jobId: receipt.jobId,
    operation: receipt.operation as AutomationReceipt['operation'],
    ...(status ? { status } : {}),
    ...(snapshot ? { snapshot } : {})
  }
}
