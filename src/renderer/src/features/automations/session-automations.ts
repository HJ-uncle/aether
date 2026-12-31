import type { CronAutomationRun } from '@shared/automation'
import { compareLocaleText, t } from '../../core/i18n'
import type { AutomationJob } from './automation-client'
import { getRunLabel } from './automation-draft'

export type SessionAutomationTone = 'running' | 'waiting' | 'failed' | 'enabled' | 'paused'

/**
 * Matches only automations explicitly bound to the given session.
 * Workspace path targets and standalone jobs are intentionally excluded.
 */
export function isJobBoundToSession(job: AutomationJob, sessionId: string): boolean {
  if (!sessionId) return false
  const target = job.configuration?.target
  if (target) {
    if (target.kind === 'session') return target.sessionId === sessionId
    if (target.kind === 'workspace') {
      return 'sourceSessionId' in target && target.sourceSessionId === sessionId
    }
    return false
  }
  return job.sessionId === sessionId
}

/** Filters to session-bound jobs with enabled jobs first and soonest nextRunAt at the front. */
export function filterSessionAutomations(
  jobs: readonly AutomationJob[],
  sessionId: string
): AutomationJob[] {
  return jobs
    .filter((job) => isJobBoundToSession(job, sessionId))
    .slice()
    .sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1
      const aNext = typeof a.nextRunAt === 'number' ? a.nextRunAt : Number.POSITIVE_INFINITY
      const bNext = typeof b.nextRunAt === 'number' ? b.nextRunAt : Number.POSITIVE_INFINITY
      if (aNext !== bNext) return aNext - bNext
      const aUpdated = typeof a.updatedAt === 'number' ? a.updatedAt : a.createdAt
      const bUpdated = typeof b.updatedAt === 'number' ? b.updatedAt : b.createdAt
      if (aUpdated !== bUpdated) return bUpdated - aUpdated
      return compareLocaleText(a.name, b.name)
    })
}

export function compactScheduleLabel(
  job: Pick<AutomationJob, 'configuration' | 'cronExpr'>
): string {
  const schedule = job.configuration?.schedule
  if (!schedule) return job.cronExpr || t('automations.schedule.legacyFallback')
  if (schedule.kind === 'interval') {
    return 'everySeconds' in schedule && schedule.everySeconds !== undefined
      ? t('automations.schedule.everySeconds', { count: schedule.everySeconds })
      : t('automations.schedule.everyMinutes', { count: schedule.everyMinutes })
  }
  if (schedule.kind === 'once') return t('automations.schedule.onceShort')
  if (schedule.kind === 'legacy') return schedule.expression
  const days = schedule.daysOfWeek
  if (!days?.length || days.length === 7) return t('automations.schedule.dailyTime', { time: schedule.localTime })
  if (days.length === 5 && [1, 2, 3, 4, 5].every((day) => days.includes(day))) {
    return t('automations.schedule.weekdaysTime', { time: schedule.localTime })
  }
  return t('automations.schedule.weeklyTime', { time: schedule.localTime })
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function formatNextRunCompact(nextRunAt: number | undefined, now = Date.now()): string {
  if (typeof nextRunAt !== 'number' || !Number.isFinite(nextRunAt)) return ''
  const target = new Date(nextRunAt)
  const current = new Date(now)
  const time = target.getSeconds() !== 0
    ? `${pad2(target.getHours())}:${pad2(target.getMinutes())}:${pad2(target.getSeconds())}`
    : `${pad2(target.getHours())}:${pad2(target.getMinutes())}`
  const targetDay = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime()
  const currentDay = new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime()
  const diffDays = Math.round((targetDay - currentDay) / 86_400_000)
  if (diffDays === 0) return time
  if (diffDays === 1) return t('automations.schedule.tomorrowTime', { time })
  return `${target.getMonth() + 1}/${target.getDate()} ${time}`
}

export function isCompletedOnceJob(
  job: Pick<AutomationJob, 'configuration' | 'enabled' | 'nextRunAt' | 'lastRunAt'>
): boolean {
  return job.configuration?.schedule?.kind === 'once'
    && !job.enabled
    && job.nextRunAt == null
    && typeof job.lastRunAt === 'number'
    && Number.isFinite(job.lastRunAt)
}

export function resolveSessionAutomationStatus(
  job: AutomationJob,
  latestRun?: CronAutomationRun | null
): { tone: SessionAutomationTone; label: string } {
  if (latestRun?.status === 'claimed' || latestRun?.status === 'running') {
    return { tone: 'running', label: getRunLabel(latestRun.status) }
  }
  if (latestRun?.status === 'waiting') {
    return { tone: 'waiting', label: getRunLabel('waiting') }
  }
  if (job.configuration?.toolProfile === 'code') {
    return { tone: 'waiting', label: t('automations.status.pendingScope') }
  }
  if (isCompletedOnceJob(job)) {
    return { tone: 'paused', label: t('automations.status.completed') }
  }
  if (!job.enabled) {
    return { tone: 'paused', label: t('automations.status.paused') }
  }
  if (latestRun?.status === 'failed' || latestRun?.status === 'interrupted') {
    return { tone: 'failed', label: getRunLabel(latestRun.status) }
  }
  return { tone: 'enabled', label: t('automations.status.enabled') }
}
