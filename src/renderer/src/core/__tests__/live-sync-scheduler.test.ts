import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createGitSyncScheduler } from '../git/live-sync-scheduler'
import { classifyGitFailureCode, isTerminalGitErrorCode } from '../../../../shared/git-error-state'

describe('live-sync-scheduler circuit breaker & event-driven mode', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('pauses immediately on terminal failures and only resumes on manual wake or target change', async () => {
    let currentTarget = 'repo-a'
    const refresh = vi.fn().mockResolvedValue({ changed: false, failed: true, terminal: true })
    const scheduler = createGitSyncScheduler({
      target: () => currentTarget,
      eligible: () => true,
      busy: () => false,
      refresh
    })

    scheduler.wake()
    await vi.advanceTimersByTimeAsync(10)
    expect(refresh).toHaveBeenCalledTimes(1)

    // Subsequent idle time, focus wakes, and change hints do not re-trigger the loop.
    await vi.advanceTimersByTimeAsync(120_000)
    scheduler.wake()
    scheduler.changed()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(refresh).toHaveBeenCalledTimes(1)

    // Explicit manual retry lifts the breaker.
    refresh.mockResolvedValueOnce({ changed: true, failed: false, eventDriven: true })
    scheduler.wake({ manual: true })
    await vi.advanceTimersByTimeAsync(10)
    expect(refresh).toHaveBeenCalledTimes(2)

    // Switching targets also resets breaker state.
    refresh.mockResolvedValueOnce({ changed: false, failed: true, terminal: true })
    scheduler.changed()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(refresh).toHaveBeenCalledTimes(3)

    currentTarget = 'repo-b'
    refresh.mockResolvedValueOnce({ changed: false, failed: false, eventDriven: true })
    scheduler.wake()
    await vi.advanceTimersByTimeAsync(10)
    expect(refresh).toHaveBeenCalledTimes(4)

    scheduler.dispose()
  })

  it('trips the circuit breaker after 3 consecutive timeouts', async () => {
    const refresh = vi.fn().mockResolvedValue({ changed: false, failed: true, timeout: true })
    const scheduler = createGitSyncScheduler({
      target: () => 'repo-slow',
      eligible: () => true,
      busy: () => false,
      refresh
    })

    scheduler.wake()
    await vi.advanceTimersByTimeAsync(10) // attempt 1
    expect(refresh).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(3_000) // attempt 2 after 2500ms
    expect(refresh).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(6_000) // attempt 3 after 5000ms -> trips breaker
    expect(refresh).toHaveBeenCalledTimes(3)

    await vi.advanceTimersByTimeAsync(300_000) // remains paused
    expect(refresh).toHaveBeenCalledTimes(3)

    scheduler.dispose()
  })

  it('stops idle polling in event-driven or truncated mode while still honoring change hints', async () => {
    const refresh = vi.fn().mockResolvedValue({ changed: false, failed: false, eventDriven: true })
    const scheduler = createGitSyncScheduler({
      target: () => 'repo-watch',
      eligible: () => true,
      busy: () => false,
      refresh
    })

    scheduler.wake()
    await vi.advanceTimersByTimeAsync(10)
    expect(refresh).toHaveBeenCalledTimes(1)

    // No idle polling over 2 minutes when watcher is active.
    await vi.advanceTimersByTimeAsync(120_000)
    expect(refresh).toHaveBeenCalledTimes(1)

    // A watcher change hint refreshes promptly.
    refresh.mockResolvedValueOnce({ changed: true, failed: false, truncated: true })
    scheduler.changed()
    await vi.advanceTimersByTimeAsync(200)
    expect(refresh).toHaveBeenCalledTimes(2)

    // Truncated large repo also avoids idle polling.
    await vi.advanceTimersByTimeAsync(120_000)
    expect(refresh).toHaveBeenCalledTimes(2)

    scheduler.dispose()
  })

  it('classifies overflow, timeout, and dubious ownership errors accurately', () => {
    expect(classifyGitFailureCode(undefined, 'Git command output exceeded limit')).toBe('status-limit-exceeded')
    expect(classifyGitFailureCode(undefined, 'Git command timed out')).toBe('git-timeout')
    expect(classifyGitFailureCode(undefined, 'fatal: detected dubious ownership in repository')).toBe('dubious-ownership')
    expect(isTerminalGitErrorCode('status-limit-exceeded')).toBe(true)
    expect(isTerminalGitErrorCode('dubious-ownership')).toBe(true)
    expect(isTerminalGitErrorCode('git-timeout')).toBe(false)
  })
})
