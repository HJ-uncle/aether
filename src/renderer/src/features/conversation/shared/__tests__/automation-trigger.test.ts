import { describe, expect, it } from 'vitest'
import {
  automationTriggerLabel,
  normalizeAutomationTrigger,
  stripInternalAutomationWrappers
} from '../automation-trigger'
import { parseAutomationReceipt } from '../../../automations/automation-draft'

describe('automation trigger metadata and deletion receipt helpers', () => {
  it('validates read-only trigger metadata and labels scheduled vs manual runs', () => {
    expect(normalizeAutomationTrigger({ kind: 'scheduled', jobId: 'j1', runId: 'r1', jobName: '晨间简报' })).toEqual({
      kind: 'scheduled',
      jobId: 'j1',
      runId: 'r1',
      jobName: '晨间简报'
    })
    expect(automationTriggerLabel({ kind: 'scheduled', jobId: 'j1', runId: 'r1', jobName: '晨间简报' })).toBe('定时任务 · 晨间简报')
    expect(automationTriggerLabel({ kind: 'manual', jobId: 'j1', runId: 'r1' })).toBe('手动试跑')
    expect(normalizeAutomationTrigger({ kind: 'unknown', jobId: 'j1', runId: 'r1' })).toBeUndefined()
    expect(normalizeAutomationTrigger({ kind: 'scheduled', jobId: '', runId: 'r1' })).toBeUndefined()
  })

  it('strips internal scheduling wrappers while preserving plain user text', () => {
    expect(stripInternalAutomationWrappers('检查构建状态\n<!--aether-delivery:v1-->内部规则<!--/aether-delivery-->')).toBe('检查构建状态')
    expect(stripInternalAutomationWrappers('<heartbeat>\n<automation_id>j1</automation_id>\n<current_time_iso>2026-12-28T10:00:00Z</current_time_iso>\n<instructions>\n核对日报\n</instructions>\n</heartbeat>')).toBe('核对日报')
    expect(stripInternalAutomationWrappers('Automation: 晨报\nAutomation ID: j1\nAutomation memory: /mem.md\nLast run: never\n\n生成今日摘要')).toBe('生成今日摘要')
    expect(stripInternalAutomationWrappers('帮我看一下 README')).toBe('帮我看一下 README')
  })

  it('parses structured cron_delete receipts with snapshot metadata', () => {
    expect(parseAutomationReceipt(JSON.stringify({
      automationReceipt: {
        kind: 'automation',
        schemaVersion: 2,
        jobId: 'job-del-1',
        operation: 'deleted',
        status: 'deleted',
        snapshot: {
          name: '待删除任务',
          scheduleSummary: '每 30 秒',
          scheduleKind: 'interval',
          targetKind: 'standalone'
        }
      }
    }))).toEqual({
      kind: 'automation',
      schemaVersion: 2,
      jobId: 'job-del-1',
      operation: 'deleted',
      status: 'deleted',
      snapshot: {
        name: '待删除任务',
        scheduleSummary: '每 30 秒',
        scheduleKind: 'interval',
        targetKind: 'standalone'
      }
    })
  })
})
