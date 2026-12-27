import { describe, expect, it } from 'vitest'
import type { AutomationJob } from '../automation-client'
import {
  compactScheduleLabel,
  filterSessionAutomations,
  formatNextRunCompact,
  isJobBoundToSession,
  resolveSessionAutomationStatus
} from '../session-automations'

function makeJob(overrides: Partial<AutomationJob> = {}): AutomationJob {
  return {
    id: 'job-1',
    name: '测试任务',
    message: 'Check status',
    enabled: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    sessionId: null,
    cronExpr: null,
    configuration: {
      version: 2,
      schedule: { kind: 'interval', everyMinutes: 20, anchorAt: 1_700_000_000_000 },
      target: { kind: 'session', sessionId: 'sess-a' },
      notificationPolicy: 'all_runs',
      toolProfile: 'general'
    },
    ...overrides
  }
}

describe('session-automations helpers', () => {
  it('matches only jobs explicitly bound to the current session', () => {
    expect(isJobBoundToSession(makeJob(), 'sess-a')).toBe(true)
    expect(isJobBoundToSession(makeJob(), 'sess-b')).toBe(false)
    expect(isJobBoundToSession(makeJob(), '')).toBe(false)

    // Legacy workspace sourceSessionId binding is treated as bound to that session.
    const workspaceSourceJob = makeJob({
      configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 30, anchorAt: 1_700_000_000_000 },
        target: { kind: 'workspace', sourceSessionId: 'sess-a' },
        notificationPolicy: 'on_alert',
        toolProfile: 'general'
      }
    })
    expect(isJobBoundToSession(workspaceSourceJob, 'sess-a')).toBe(true)
    expect(isJobBoundToSession(workspaceSourceJob, 'sess-b')).toBe(false)

    // Direct workspacePath and standalone targets are excluded even if legacy sessionId matches.
    const workspacePathJob = makeJob({
      sessionId: 'sess-a',
      configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 30, anchorAt: 1_700_000_000_000 },
        target: { kind: 'workspace', workspacePath: 'D:/dev/aether' },
        notificationPolicy: 'on_alert',
        toolProfile: 'general'
      }
    })
    expect(isJobBoundToSession(workspacePathJob, 'sess-a')).toBe(false)

    const standaloneJob = makeJob({
      sessionId: 'sess-a',
      configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 30, anchorAt: 1_700_000_000_000 },
        target: { kind: 'standalone' },
        notificationPolicy: 'silent',
        toolProfile: 'general'
      }
    })
    expect(isJobBoundToSession(standaloneJob, 'sess-a')).toBe(false)

    // Legacy jobs without v2 configuration fall back to job.sessionId.
    const legacyJob = makeJob({ configuration: undefined, sessionId: 'sess-a', cronExpr: '0 9 * * *' })
    expect(isJobBoundToSession(legacyJob, 'sess-a')).toBe(true)
    expect(isJobBoundToSession(legacyJob, 'sess-b')).toBe(false)
  })

  it('sorts enabled jobs before paused jobs and by soonest nextRunAt', () => {
    const jobs = [
      makeJob({ id: 'paused-soon', name: 'Paused', enabled: false, nextRunAt: 100 }),
      makeJob({ id: 'enabled-later', name: 'Later', enabled: true, nextRunAt: 300 }),
      makeJob({ id: 'enabled-soon', name: 'Soon', enabled: true, nextRunAt: 200 }),
      makeJob({ id: 'other-session', name: 'Other', enabled: true, nextRunAt: 10, configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 10, anchorAt: 0 },
        target: { kind: 'session', sessionId: 'sess-other' },
        notificationPolicy: 'all_runs',
        toolProfile: 'general'
      } })
    ]
    expect(filterSessionAutomations(jobs, 'sess-a').map((job) => job.id)).toEqual([
      'enabled-soon',
      'enabled-later',
      'paused-soon'
    ])
  })

  it('formats compact schedules and next run timestamps', () => {
    expect(compactScheduleLabel(makeJob())).toBe('每 20 分钟')
    expect(compactScheduleLabel(makeJob({
      configuration: {
        version: 2,
        schedule: { kind: 'calendar', localTime: '09:30', daysOfWeek: [1, 2, 3, 4, 5], timeZone: 'Asia/Shanghai' },
        target: { kind: 'session', sessionId: 'sess-a' },
        notificationPolicy: 'all_runs',
        toolProfile: 'general'
      }
    }))).toBe('工作日 09:30')

    const now = new Date(2026, 11, 27, 10, 0, 0).getTime()
    const sameDay = new Date(2026, 11, 27, 11, 56, 0).getTime()
    const nextDay = new Date(2026, 11, 28, 8, 5, 0).getTime()
    const later = new Date(2026, 11, 30, 14, 20, 0).getTime()
    expect(formatNextRunCompact(sameDay, now)).toBe('11:56')
    expect(formatNextRunCompact(nextDay, now)).toBe('明天 08:05')
    expect(formatNextRunCompact(later, now)).toBe('12/30 14:20')
    expect(formatNextRunCompact(undefined, now)).toBe('')
  })

  it('resolves status tones cleanly for active, failed, paused, and code-migration jobs', () => {
    expect(resolveSessionAutomationStatus(makeJob({ enabled: true }))).toEqual({ tone: 'enabled', label: '已启用' })
    expect(resolveSessionAutomationStatus(makeJob({ enabled: false }))).toEqual({ tone: 'paused', label: '已暂停' })
    expect(resolveSessionAutomationStatus(makeJob({
      configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 20, anchorAt: 0 },
        target: { kind: 'session', sessionId: 'sess-a' },
        notificationPolicy: 'all_runs',
        toolProfile: 'code'
      }
    }))).toEqual({ tone: 'waiting', label: '待确认范围' })
    expect(resolveSessionAutomationStatus(makeJob(), {
      id: 'run-1', tenantId: 'default', jobId: 'job-1', jobRevision: 1, scheduleRevision: 1,
      scheduledAt: 0, status: 'running', sessionId: 'sess-a',
      snapshot: { name: '测试任务', message: 'Check', configuration: makeJob().configuration! }
    })).toEqual({ tone: 'running', label: '运行中' })
  })
})
