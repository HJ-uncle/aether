import { expect, test } from 'vitest'
import {
  EMPTY_GROUP_VISIBILITY_STATE,
  countUnreadSidebarTasks,
  hideMoreGroupVisibilityState,
  reconcileGroupVisibilityState,
  resolveVisibleGroupTasks
} from '../sessions/sidebar-task'
import type { SessionTask } from '../sessions/state'

function task(id: string, status: SessionTask['status'], patch: Partial<SessionTask> = {}): SessionTask {
  return {
    id,
    title: id,
    status,
    draft: '',
    createdAt: 1,
    updatedAt: 2,
    workspacePath: '/projects/example',
    modelId: '',
    attachments: [],
    sources: [],
    ...patch
  }
}

test('active sessions beyond the first 6 stay visible in order and remain visible after completion', () => {
  const key = 'projects:/projects/example'
  const tasks = Array.from({ length: 10 }, (_, index) => task(`t${index + 1}`, 'done'))
  tasks[7] = task('t8', 'running')
  tasks[9] = task('t10', 'waiting')

  // Immediately visible even before effect reconciliation runs.
  const immediate = resolveVisibleGroupTasks(tasks, 6)
  expect(immediate.shown.map(item => item.id)).toEqual(['t1', 't2', 't3', 't4', 't5', 't6', 't8', 't10'])
  expect(immediate.hidden.map(item => item.id)).toEqual(['t7', 't9'])
  expect(immediate.revealedBeyondLimit).toBe(2)
  expect(immediate.firstHiddenIndex).toBe(6)

  // Reconciliation records the active rows; when they finish, they must NOT auto-collapse.
  const activeState = reconcileGroupVisibilityState([{ key, tasks }], EMPTY_GROUP_VISIBILITY_STATE)
  const finished = tasks.map(item =>
    item.id === 't8'
      ? { ...item, status: 'done' as const, completionUnread: true }
      : item.id === 't10'
        ? { ...item, status: 'stopped' as const }
        : item
  )
  finished[6] = task('t7', 'done', { completionUnread: true })

  const afterFinishState = reconcileGroupVisibilityState([{ key, tasks: finished }], activeState)
  expect(afterFinishState).toBe(activeState)

  const resolved = resolveVisibleGroupTasks(finished, 6, afterFinishState.revealed[key], afterFinishState.suppressed[key])
  expect(resolved.shown.map(item => item.id)).toEqual(['t1', 't2', 't3', 't4', 't5', 't6', 't8', 't10'])
  expect(resolved.hidden.map(item => item.id)).toEqual(['t7', 't9'])
  // Hidden unread count must not double-count t8, which is still visible.
  expect(countUnreadSidebarTasks(resolved.hidden)).toBe(1)
})

test('hideMore collapses extra rows, suppresses hidden active runs until next run, and spares visible active rows', () => {
  const key = 'projects:/projects/example'
  const tasks = Array.from({ length: 10 }, (_, index) => task(`t${index + 1}`, 'done'))
  tasks[1] = task('t2', 'running')
  tasks[7] = task('t8', 'running')
  tasks[8] = task('t9', 'done')

  // First reveal t8 and pretend t9 had previously been revealed before finishing.
  const prevState = reconcileGroupVisibilityState(
    [{ key, tasks: tasks.map(item => item.id === 't9' ? { ...item, status: 'running' as const } : item) }],
    EMPTY_GROUP_VISIBILITY_STATE
  )
  const collapsed = hideMoreGroupVisibilityState(key, tasks, 6, prevState)

  // t8 is suppressed for the current run; t2 (inside top 6) is NOT suppressed.
  expect(collapsed.revealed[key]).toBeUndefined()
  expect(collapsed.suppressed[key]?.has('t8')).toBe(true)
  expect(collapsed.suppressed[key]?.has('t2')).toBe(false)

  const afterHide = resolveVisibleGroupTasks(tasks, 6, collapsed.revealed[key], collapsed.suppressed[key])
  expect(afterHide.shown.map(item => item.id)).toEqual(['t1', 't2', 't3', 't4', 't5', 't6'])
  expect(afterHide.hidden.map(item => item.id)).toEqual(['t7', 't8', 't9', 't10'])
  expect(afterHide.revealedBeyondLimit).toBe(0)

  // Even while t8 remains running, reconcile must not pop it back out.
  const stillRunning = reconcileGroupVisibilityState([{ key, tasks }], collapsed)
  expect(stillRunning.revealed[key]?.has('t8') ?? false).toBe(false)
  expect(stillRunning.suppressed[key]?.has('t8')).toBe(true)

  // Once t8 finishes, its suppression marker is cleared; a later run reveals it again.
  const finished = tasks.map(item => item.id === 't8' ? { ...item, status: 'done' as const } : item)
  const afterDone = reconcileGroupVisibilityState([{ key, tasks: finished }], stillRunning)
  expect(afterDone.suppressed[key]).toBeUndefined()

  const rerun = finished.map(item => item.id === 't8' ? { ...item, status: 'running' as const } : item)
  const afterRerun = reconcileGroupVisibilityState([{ key, tasks: rerun }], afterDone)
  expect(afterRerun.revealed[key]?.has('t8')).toBe(true)
  expect(resolveVisibleGroupTasks(rerun, 6, afterRerun.revealed[key], afterRerun.suppressed[key]).shown.map(item => item.id))
    .toEqual(['t1', 't2', 't3', 't4', 't5', 't6', 't8'])

  // If t2 (active in top 6) later gets pushed beyond index 6, it stays visible because it was never suppressed.
  const pushed = [
    task('n1', 'done'), task('n2', 'done'), task('n3', 'done'),
    task('n4', 'done'), task('n5', 'done'), task('n6', 'done'),
    task('t2', 'running')
  ]
  expect(resolveVisibleGroupTasks(pushed, 6, collapsed.revealed[key], collapsed.suppressed[key]).shown.map(item => item.id))
    .toContain('t2')
})

test('firstHiddenIndex skips contiguous revealed rows and reconciliation prunes removed tasks and groups', () => {
  const key = 'projects:/projects/example'
  const tasks = Array.from({ length: 14 }, (_, index) => task(`t${index + 1}`, 'done'))
  const revealed = new Set(['t7', 't8', 't9', 't10', 't11', 't12'])
  const view = resolveVisibleGroupTasks(tasks, 6, revealed)
  expect(view.shown.length).toBe(12)
  expect(view.hidden.map(item => item.id)).toEqual(['t13', 't14'])
  expect(view.firstHiddenIndex).toBe(12)

  // All tasks visible when tail rows are all revealed -> hidden is empty.
  const allRevealed = resolveVisibleGroupTasks(tasks.slice(0, 8), 6, new Set(['t7', 't8']))
  expect(allRevealed.hidden).toEqual([])
  expect(allRevealed.firstHiddenIndex).toBe(-1)

  // Pruning removed tasks and vanished groups.
  const initial = {
    revealed: {
      [key]: new Set(['t7', 'gone']),
      'projects:/projects/removed': new Set(['x1'])
    },
    suppressed: {
      [key]: new Set(['gone-sup'])
    }
  }
  const pruned = reconcileGroupVisibilityState([{ key, tasks: tasks.slice(0, 8) }], initial)
  expect([...pruned.revealed[key] ?? []]).toEqual(['t7'])
  expect(pruned.revealed['projects:/projects/removed']).toBeUndefined()
  expect(pruned.suppressed[key]).toBeUndefined()
})
