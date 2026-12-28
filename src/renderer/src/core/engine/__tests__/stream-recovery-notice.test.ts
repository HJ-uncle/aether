import { describe, expect, it } from 'vitest'
import { streamRecoveryNoticeText } from '../stream-recovery-notice'

const connecting = { phase: 'connecting', failures: 0 } as const

describe('会话自动同步提示', () => {
  it('协作记录或连接发生变化时静默同步，仅在需要时提供通用进度', () => {
    for (const reason of ['child-gap', 'stream-changed'] as const) {
      expect(streamRecoveryNoticeText({ reason, restored: false }, connecting)).toBeNull()
    }
    expect(streamRecoveryNoticeText({ reason: 'invalid-cursor', restored: false }, connecting)).toBe('正在同步消息…')
  })

  it('记录恢复后只在连接重试时提示，重新连上后自动消失', () => {
    const notice = { reason: 'invalid-cursor', restored: true } as const
    expect(streamRecoveryNoticeText(notice, connecting)).toBeNull()
    for (const phase of ['connecting', 'retrying'] as const) {
      expect(streamRecoveryNoticeText(notice, { phase, failures: 1 })).toBe('连接中断，正在重新连接…')
    }
    for (const phase of ['attached', 'idle'] as const) {
      expect(streamRecoveryNoticeText(notice, { phase, failures: 0 })).toBeNull()
    }
  })

  it('恢复受阻和记录不完整时仍然提示用户', () => {
    const notice = { reason: 'child-gap', restored: true } as const
    expect(streamRecoveryNoticeText(notice, { phase: 'blocked', failures: 3 })).toContain('重新加载')
    expect(streamRecoveryNoticeText({ ...notice, incomplete: true }, connecting)).toContain('任务仍在执行')
    expect(streamRecoveryNoticeText({ ...notice, incomplete: true, executionFinished: true }, connecting)).toContain('请检查成果文件')
  })
})
