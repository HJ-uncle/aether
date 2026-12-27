/** One bounded read queue for both workbenches; Git writes retain their own gate. */
export interface GitSyncRefreshResult {
  changed: boolean
  failed: boolean
  /** Terminal errors (missing workspace/git, dubious ownership, status limit overflow) pause auto polling until explicit wake or target switch. */
  terminal?: boolean
  /** Consecutive timeouts trip a circuit breaker after MAX_CONSECUTIVE_TIMEOUTS. */
  timeout?: boolean
  /** Large-repo truncated mode suppresses idle polling; refreshes only on explicit wake or .git change hints. */
  truncated?: boolean
  /** Active filesystem/stream watcher handles change detection; skip idle timer loop. */
  eventDriven?: boolean
}

export interface GitSyncSchedulerOptions {
  target: () => string
  eligible: () => boolean
  busy: () => boolean
  refresh: () => Promise<GitSyncRefreshResult>
}

const MIN_POLL = 2_500
const MAX_POLL = 30_000
const MAX_FAILURE = 30_000
const MAX_CONSECUTIVE_TIMEOUTS = 3
const BURST_DELAY = 80
const MIN_RECOVERY = 250
const LARGE_REPO_COOLDOWN = 5_000

export function createGitSyncScheduler(options: GitSyncSchedulerOptions): {
  wake: (opts?: { manual?: boolean }) => void
  changed: () => void
  dispose: () => void
} {
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let deadline = 0
  let running = false
  let queued = false
  let currentTarget = options.target()
  let enabled = false
  let generation = 0
  let delay = MIN_POLL
  let failureDelay = 0
  let consecutiveTimeouts = 0
  let paused = false
  let notBefore = 0

  const clear = (): void => {
    if (timer !== null) clearTimeout(timer)
    timer = null
    deadline = 0
  }
  const resetBackoff = (): void => {
    delay = MIN_POLL
    failureDelay = 0
    consecutiveTimeouts = 0
    paused = false
    notBefore = 0
  }
  const synchronize = (): boolean => {
    const nextTarget = options.target()
    const nextEnabled = !disposed && options.eligible()
    if (nextTarget !== currentTarget || nextEnabled !== enabled) {
      generation++
      clear()
      queued = false
      if (nextTarget !== currentTarget) resetBackoff()
      currentTarget = nextTarget
      enabled = nextEnabled
    }
    if (!nextEnabled) { clear(); queued = false }
    return nextEnabled
  }
  const schedule = (ms: number, allowWhenPaused = false): void => {
    if (!synchronize()) return
    if (paused && !allowWhenPaused) return
    if (running) { queued = true; return }
    const due = Math.max(Date.now() + ms, notBefore)
    // Repeated hints cannot postpone a pending refresh indefinitely.
    if (timer !== null && deadline <= due) return
    clear()
    deadline = due
    timer = setTimeout(() => { timer = null; deadline = 0; void run() }, Math.max(0, due - Date.now()))
  }
  const run = async (): Promise<void> => {
    if (!synchronize()) return
    if (paused) return
    if (running) { queued = true; return }
    if (options.busy()) { schedule(MIN_POLL); return }
    running = true
    const requestGeneration = generation
    const started = Date.now()
    let result: GitSyncRefreshResult = { changed: false, failed: true }
    try { result = await options.refresh() }
    catch { /* A failed read keeps the last good store snapshot and backs off. */ }
    finally {
      running = false
      if (!synchronize()) return
      if (requestGeneration !== generation) { queued = false; schedule(0); return }
      const pending = queued
      queued = false
      if (result.failed) {
        if (result.terminal) {
          paused = true
          clear()
          return
        }
        if (result.timeout) {
          consecutiveTimeouts++
          if (consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS) {
            paused = true
            clear()
            return
          }
        } else {
          consecutiveTimeouts = 0
        }
        failureDelay = Math.min(MAX_FAILURE, failureDelay ? failureDelay * 2 : MIN_POLL)
        notBefore = Date.now() + failureDelay
        schedule(pending ? 0 : failureDelay)
      } else {
        failureDelay = 0
        consecutiveTimeouts = 0
        delay = result.changed ? MIN_POLL : Math.min(MAX_POLL, delay * 2)
        const duration = Date.now() - started
        // Sustained tool output or slow large repos cannot monopolize the engine with tight loops.
        const cooldown = result.truncated
          ? LARGE_REPO_COOLDOWN
          : Math.max(MIN_RECOVERY, Math.min(MIN_POLL, duration))
        notBefore = Date.now() + cooldown
        // Event-driven mode (local .git watcher active) and truncated large repos do not schedule idle polling.
        if (pending) {
          schedule(0)
        } else if (!result.truncated && !result.eventDriven) {
          schedule(delay)
        }
      }
    }
  }
  return {
    wake: (opts?: { manual?: boolean }) => {
      if (opts?.manual) resetBackoff()
      schedule(0, Boolean(opts?.manual))
    },
    changed: () => {
      schedule(BURST_DELAY)
    },
    dispose: () => { disposed = true; enabled = false; queued = false; paused = false; clear() }
  }
}
