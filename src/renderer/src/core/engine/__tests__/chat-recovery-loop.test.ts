import { describe, expect, it } from 'vitest'
import {
  createRecoveryLoop,
  recoverSnapshot,
  snapshotRecoveryOutcome,
  type RecoveryScope,
  type RecoveryState,
} from '../chat-recovery-loop'
import { sessionConnectionPresentation } from '@renderer/features/conversation/shared/session-connection-presentation'

describe('snapshotRecoveryOutcome and bounded unattachable recovery', () => {
  it('immediately blocks with unlockable flag when snapshot reports cleanup_unknown or orphaned', () => {
    const cleanupUnknown = snapshotRecoveryOutcome({
      source: 'persisted',
      finished: true,
      eventId: null,
      run: { status: 'running' },
      executionHealth: 'cleanup_unknown',
      unsettledReason: 'CHILD_CLEANUP_UNKNOWN',
    })
    expect(cleanupUnknown).toEqual({
      blocked: expect.stringContaining('CHILD_CLEANUP_UNKNOWN'),
      unlockable: true,
    })

    const orphaned = snapshotRecoveryOutcome({
      source: 'persisted',
      finished: true,
      eventId: null,
      run: { status: 'running' },
      executionHealth: 'orphaned',
      unsettledReason: 'ORPHANED_RUNNING_RUN',
    })
    expect(orphaned).toEqual({
      blocked: expect.stringContaining('强制解锁会话'),
      unlockable: true,
    })
  })

  it('stops retrying after maxUnattachableRetries when legacy snapshot stays running without a live stream', async () => {
    const scope: RecoveryScope = { source: 1, sessionId: 'sess-stale', viewEpoch: 1 }
    const states: RecoveryState[] = []
    let scheduled: (() => void) | null = null
    let attempts = 0

    const loop = createRecoveryLoop({
      isScopeCurrent: () => true,
      maxUnattachableRetries: 3,
      schedule: cb => {
        scheduled = cb
        return 1
      },
      unschedule: () => {
        scheduled = null
      },
      onState: state => states.push(state),
      attempt: lease => {
        attempts++
        return recoverSnapshot(
          lease,
          async () => ({
            kind: 'restored',
            snapshot: {
              source: 'persisted' as const,
              finished: true,
              eventId: null,
              run: { status: 'running' },
            },
          }),
          () => undefined,
        )
      },
    })

    const promise = loop.resume(scope)
    // Wait for first attempt and trigger scheduled retries
    for (let i = 0; i < 5; i++) {
      await new Promise(resolve => setTimeout(resolve, 0))
      if (scheduled) {
        const cb = scheduled
        scheduled = null
        cb()
      }
    }
    const attached = await promise
    expect(attached).toBe(false)
    expect(attempts).toBe(3)
    expect(scheduled).toBeNull()
    expect(loop.state()).toMatchObject({
      phase: 'blocked',
      unlockable: true,
      reason: expect.stringContaining('强制解锁会话'),
    })
    expect(states.at(-1)?.phase).toBe('blocked')
  })

  it('does not count transport retries toward unattachable retry limit', async () => {
    const scope: RecoveryScope = { source: 1, sessionId: 'sess-transport', viewEpoch: 1 }
    let scheduled: (() => void) | null = null
    let attempts = 0

    const loop = createRecoveryLoop({
      isScopeCurrent: () => true,
      maxUnattachableRetries: 2,
      schedule: cb => {
        scheduled = cb
        return 1
      },
      unschedule: () => {
        scheduled = null
      },
      attempt: async () => {
        attempts++
        return attempts <= 4 ? 'retry' : 'idle'
      },
    })

    const promise = loop.resume(scope)
    for (let i = 0; i < 6; i++) {
      await new Promise(resolve => setTimeout(resolve, 0))
      if (scheduled) {
        const cb = scheduled
        scheduled = null
        cb()
      }
    }
    await promise
    expect(attempts).toBe(5)
    expect(loop.state().phase).toBe('idle')
  })

  it('presents force unlock action in SessionConnectionNotice only when blocked state is unlockable', () => {
    const scope: RecoveryScope = { source: 1, sessionId: 'sess-ui', viewEpoch: 1 }
    expect(
      sessionConnectionPresentation({
        ready: true,
        sessionId: 'sess-ui',
        source: 1,
        connection: { scope, phase: 'blocked', failures: 1, reason: 'cleanup_unknown', unlockable: true },
        active: true,
      }),
    ).toEqual({
      label: '任务状态异常，无法自动恢复连接',
      busy: false,
      retry: true,
      unlock: true,
    })

    expect(
      sessionConnectionPresentation({
        ready: true,
        sessionId: 'sess-ui',
        source: 1,
        connection: { scope, phase: 'blocked', failures: 1, reason: '401' },
        active: false,
      }),
    ).toEqual({
      label: '会话同步未完成，请检查连接后重试',
      busy: false,
      retry: true,
    })
  })
})
