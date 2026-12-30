import type { IconName } from '@renderer/ui/icons'
import type { SessionTask, SessionTaskLabelColor } from './state'
import { sessionDependencyProgress } from './dependency-progress'
import { sessionTaskWaitingStatus } from '../conversation/waiting-status'
import { compareLocaleText, t } from '@renderer/core/i18n'

export const SESSION_TASK_COLORS: ReadonlyArray<{ color: SessionTaskLabelColor; label: string }> = [
  { color: 'red', get label() { return t('sessions.color.red') } },
  { color: 'orange', get label() { return t('sessions.color.orange') } },
  { color: 'yellow', get label() { return t('sessions.color.yellow') } },
  { color: 'green', get label() { return t('sessions.color.green') } },
  { color: 'blue', get label() { return t('sessions.color.blue') } },
  { color: 'purple', get label() { return t('sessions.color.purple') } }
]

export function isSessionTaskUnread(task: Pick<SessionTask, 'status' | 'completionUnread'>): boolean {
  return task.completionUnread === true && task.status !== 'running' && task.status !== 'waiting'
}

export function countUnreadSidebarTasks(tasks: readonly Pick<SessionTask, 'status' | 'completionUnread'>[]): number {
  return tasks.reduce((count, task) => count + (isSessionTaskUnread(task) ? 1 : 0), 0)
}

export interface SessionSidebarStatus { kind: string; label: string; icon?: IconName; active?: boolean }
export function isSidebarTaskActive(task: Pick<SessionTask, 'status'>): boolean {
  return task.status === 'running' || task.status === 'waiting'
}
export function sessionSidebarStatus(task: SessionTask, ready: boolean, stopping = false): SessionSidebarStatus {
  const active = isSidebarTaskActive(task)
  if (stopping) return { kind: 'stopping', label: t('sessions.status.stopping'), active: true }
  if (!ready && active) return { kind: 'disconnected', label: t('sessions.status.disconnectedTitle'), icon: 'alert-circle' }
  if (task.status === 'waiting') return sessionTaskWaitingStatus(task)
  if (task.status === 'running') {
    const progress = task.activity?.status === 'running' ? sessionDependencyProgress({ status: 'running', activity: task.activity.execution }) : undefined
    return { kind: 'running', label: progress?.accessibleLabel ?? t('sessions.status.runningShort'), active: true }
  }
  return {
    done: { kind: 'done', label: t('sessions.status.done') },
    error: { kind: 'error', label: t('sessions.status.error'), icon: 'alert-circle' },
    interrupted: { kind: 'interrupted', label: t('sessions.status.execInterrupted'), icon: 'alert-circle' },
    stopped: { kind: 'stopped', label: t('sessions.status.stopped') },
    draft: { kind: 'draft', label: t('sessions.status.draft'), icon: 'pencil' }
  }[task.status] as SessionSidebarStatus
}

export interface ProjectSidebarStatus extends SessionSidebarStatus {
  /** Number of sessions sharing the most urgent state, not pending requests. */
  count: number
  detail: string
}

// 'waiting' is the auto-resuming source guard: it needs no user action, so
// it must not outrank real approvals or questions in the project summary.
export const PROJECT_STATUS_PRIORITY = ['permission', 'question', 'disconnected', 'running', 'waiting', 'error', 'interrupted', 'unread'] as const

/** Lower rank means more urgent/active; idle projects rank last. */
export function projectSidebarStatusRank(tasks: readonly SessionTask[], ready = true, options: { includeArchived?: boolean } = {}): number {
  const status = projectSidebarStatus(tasks, ready, options)
  if (!status) return PROJECT_STATUS_PRIORITY.length
  const rank = PROJECT_STATUS_PRIORITY.indexOf(status.kind as typeof PROJECT_STATUS_PRIORITY[number])
  return rank === -1 ? PROJECT_STATUS_PRIORITY.length : rank
}

/** Summarize the full project, including sessions outside the visible page. */
export function projectSidebarStatus(tasks: readonly SessionTask[], ready: boolean, options: { includeArchived?: boolean } = {}): ProjectSidebarStatus | undefined {
  const waiting: SessionSidebarStatus[] = []
  const counts = new Map<string, { status: SessionSidebarStatus; count: number }>()
  for (const task of tasks) {
    if (task.archived && !options.includeArchived) continue
    let status = sessionSidebarStatus(task, ready)
    if (task.completionUnread && status.kind !== 'running' && status.kind !== 'waiting' && status.kind !== 'permission' && status.kind !== 'question') {
      status = { kind: 'unread', label: task.status === 'done' ? t('sessions.status.unreadDone') : t('sessions.status.unread') }
    }
    if (['done', 'stopped', 'draft'].includes(status.kind)) continue
    if (status.kind === 'permission' || status.kind === 'question') waiting.push(status)
    // Dependency progress belongs to each session; the project counts running
    // sessions without suggesting that their different progress can be summed.
    if (status.kind === 'running') status = { ...status, label: t('sessions.status.runningShort') }
    const key = status.kind + ':' + status.label
    const previous = counts.get(key)
    if (previous) previous.count++
    else counts.set(key, { status, count: 1 })
  }
  const states = [...counts.values()].sort((a, b) =>
    PROJECT_STATUS_PRIORITY.indexOf(a.status.kind as typeof PROJECT_STATUS_PRIORITY[number]) -
    PROJECT_STATUS_PRIORITY.indexOf(b.status.kind as typeof PROJECT_STATUS_PRIORITY[number]) ||
    compareLocaleText(a.status.label, b.status.label))
  if (!states.length) return undefined
  const detail = states.map(({ status, count }) => t('sessions.sidebar.projectSummary', { status: status.label, count })).join(t('sessions.sidebar.projectSummarySep'))
  if (waiting.length) {
    const permission = waiting.some(status => status.kind === 'permission')
    const awaitingReply = t('conversation.core.waiting.ask')
    const awaitingBoth = t('conversation.core.waiting.permissionAndAsk')
    const question = waiting.some(status => status.label === awaitingReply || status.label === awaitingBoth)
    return {
      kind: permission ? 'permission' : 'question',
      label: permission ? question ? t('sessions.status.awaitingApprovalAndReply') : t('sessions.status.awaitingApproval') : question ? t('sessions.status.awaitingReply') : t('sessions.status.waiting'),
      icon: permission ? 'shield' : 'chat', count: waiting.length, detail
    }
  }
  return { ...states[0].status, count: states[0].count, detail }
}

export interface SessionSort {
  field: 'activity' | 'created' | 'name' | 'color'
  direction: 'asc' | 'desc'
}
export const DEFAULT_SESSION_SORT: SessionSort = { field: 'activity', direction: 'desc' }
const colorOrder = new Map(SESSION_TASK_COLORS.map(({ color }, index) => [color, index]))
const activityTime = (task: SessionTask): number => Math.max(task.runStartedAt ?? 0, task.updatedAt)

export function sortSessionSidebarTasks(tasks: readonly SessionTask[], sort = DEFAULT_SESSION_SORT): SessionTask[] {
  const sign = sort.direction === 'asc' ? 1 : -1
  return [...tasks].sort((a, b) => {
    const pinned = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
    if (pinned) return pinned
    let order: number
    switch (sort.field) {
      case 'activity': return sign * (activityTime(a) - activityTime(b) || a.createdAt - b.createdAt)
      case 'created': order = a.createdAt - b.createdAt; break
      case 'name': order = compareLocaleText(a.title, b.title, { numeric: true }); break
      case 'color': {
        const left = a.labelColor && colorOrder.get(a.labelColor)
        const right = b.labelColor && colorOrder.get(b.labelColor)
        if (left == null || right == null) order = 0
        else order = left - right
        if ((left == null) !== (right == null)) return left == null ? 1 : -1
        break
      }
    }
    return sign * order || activityTime(b) - activityTime(a) || b.createdAt - a.createdAt
  })
}

export interface GroupVisibilityState {
  revealed: Record<string, ReadonlySet<string>>
  suppressed: Record<string, ReadonlySet<string>>
}

export const EMPTY_GROUP_VISIBILITY_STATE: GroupVisibilityState = {
  revealed: {},
  suppressed: {}
}

export interface VisibleGroupTasks<T> {
  shown: T[]
  hidden: T[]
  revealedBeyondLimit: number
  firstHiddenIndex: number
}

/** Keep sessions that are active (unless explicitly hidden for the current run)
 * or were previously revealed beyond the default page cap, preserving list order. */
export function resolveVisibleGroupTasks<T extends Pick<SessionTask, 'id' | 'status'>>(
  tasks: readonly T[],
  limit: number,
  revealedIds?: ReadonlySet<string>,
  suppressedIds?: ReadonlySet<string>
): VisibleGroupTasks<T> {
  const shown: T[] = []
  const hidden: T[] = []
  let revealedBeyondLimit = 0
  let firstHiddenIndex = -1
  for (let index = 0; index < tasks.length; index++) {
    const task = tasks[index]
    const activeUnsuppressed = isSidebarTaskActive(task) && !suppressedIds?.has(task.id)
    const keepVisible = index < limit || Boolean(revealedIds?.has(task.id)) || activeUnsuppressed
    if (keepVisible) {
      shown.push(task)
      if (index >= limit) revealedBeyondLimit++
    } else {
      if (firstHiddenIndex < 0) firstHiddenIndex = index
      hidden.push(task)
    }
  }
  return { shown, hidden, revealedBeyondLimit, firstHiddenIndex }
}

/** Record active sessions so they remain visible after completion, and clear
 * deleted or finished suppression markers without changing object identity when idle. */
export function reconcileGroupVisibilityState(
  groups: ReadonlyArray<{ key: string; tasks: ReadonlyArray<Pick<SessionTask, 'id' | 'status'>> }>,
  previous: GroupVisibilityState
): GroupVisibilityState {
  let nextRevealed: Record<string, ReadonlySet<string>> | null = null
  let nextSuppressed: Record<string, ReadonlySet<string>> | null = null
  const seenKeys = new Set<string>()

  for (const group of groups) {
    seenKeys.add(group.key)
    const taskIds = new Set<string>()
    const prevRev = previous.revealed[group.key]
    const prevSup = previous.suppressed[group.key]
    let rev: Set<string> | null = null
    let sup: Set<string> | null = null

    for (const task of group.tasks) {
      taskIds.add(task.id)
      const active = isSidebarTaskActive(task)
      const isSuppressed = Boolean(prevSup?.has(task.id))
      if (isSuppressed && !active) {
        if (!sup) sup = new Set(prevSup)
        sup.delete(task.id)
      }
      if (active && !isSuppressed && !prevRev?.has(task.id)) {
        if (!rev) rev = new Set(prevRev)
        rev.add(task.id)
      }
    }

    if (prevRev) {
      for (const id of prevRev) {
        if (!taskIds.has(id)) {
          if (!rev) rev = new Set(prevRev)
          rev.delete(id)
        }
      }
    }
    if (prevSup) {
      for (const id of prevSup) {
        if (!taskIds.has(id)) {
          if (!sup) sup = new Set(prevSup)
          sup.delete(id)
        }
      }
    }

    if (rev) {
      if (!nextRevealed) nextRevealed = { ...previous.revealed }
      if (rev.size) nextRevealed[group.key] = rev
      else delete nextRevealed[group.key]
    }
    if (sup) {
      if (!nextSuppressed) nextSuppressed = { ...previous.suppressed }
      if (sup.size) nextSuppressed[group.key] = sup
      else delete nextSuppressed[group.key]
    }
  }

  for (const key of Object.keys(previous.revealed)) {
    if (!seenKeys.has(key)) {
      if (!nextRevealed) nextRevealed = { ...previous.revealed }
      delete nextRevealed[key]
    }
  }
  for (const key of Object.keys(previous.suppressed)) {
    if (!seenKeys.has(key)) {
      if (!nextSuppressed) nextSuppressed = { ...previous.suppressed }
      delete nextSuppressed[key]
    }
  }

  if (!nextRevealed && !nextSuppressed) return previous
  return {
    revealed: nextRevealed ?? previous.revealed,
    suppressed: nextSuppressed ?? previous.suppressed
  }
}

/** Explicit hide-more clears sticky rows for this group and suppresses only
 * currently hidden active rows until their next run so the collapse takes effect immediately. */
export function hideMoreGroupVisibilityState(
  key: string,
  tasks: ReadonlyArray<Pick<SessionTask, 'id' | 'status'>>,
  limit: number,
  previous: GroupVisibilityState
): GroupVisibilityState {
  const activeIds = new Set<string>()
  for (let index = limit; index < tasks.length; index++) {
    const task = tasks[index]
    if (isSidebarTaskActive(task)) activeIds.add(task.id)
  }
  const hasRevealed = key in previous.revealed
  const prevSup = previous.suppressed[key]
  const sameSup = activeIds.size === (prevSup?.size ?? 0) &&
    [...activeIds].every(id => prevSup?.has(id))
  if (!hasRevealed && sameSup) return previous
  const nextRevealed = hasRevealed ? { ...previous.revealed } : previous.revealed
  if (hasRevealed) delete nextRevealed[key]
  const nextSuppressed = sameSup ? previous.suppressed : { ...previous.suppressed }
  if (!sameSup) {
    if (activeIds.size) nextSuppressed[key] = activeIds
    else delete nextSuppressed[key]
  }
  return { revealed: nextRevealed, suppressed: nextSuppressed }
}
