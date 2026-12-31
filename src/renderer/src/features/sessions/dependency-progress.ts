import type { RootRunActivity, RootRunStatus } from '@shared/root-run'
import { t } from '@renderer/core/i18n'

/** Groups may share dependencies: show one named group, never sum their counts. */
export function sessionDependencyProgress(run: { status: RootRunStatus; activity?: RootRunActivity } | undefined):
  { groupId: string; label: string; detail: string; accessibleLabel: string } | undefined {
  if (run?.status !== 'running' || run.activity?.phase !== 'waiting_children') return undefined
  const groups = run.activity.groups
  const group = groups.find(item => item.state === 'blocked') ?? groups.find(item => item.state === 'waiting')
    ?? groups.find(item => item.state === 'ready')
  if (!group) return undefined
  const phase = group.state === 'blocked' ? t('sessions.deps.blocked') : group.state === 'ready' ? t('sessions.deps.ready') : t('sessions.deps.waiting')
  const label = `${phase} · ${group.settled}/${group.total}`
  const suffix = group.state === 'blocked' ? t('sessions.deps.suffixBlocked') : group.state === 'ready' ? t('sessions.deps.suffixReady') : t('sessions.deps.suffixWaiting')
  const failedPart = group.failed ? t('sessions.deps.failedPart', { count: group.failed }) : ''
  const detail = t('sessions.deps.detail', { label: group.label, settled: group.settled, total: group.total, failedPart, suffix })
  return { groupId: group.id, label, detail, accessibleLabel: t('sessions.deps.accessible', { label: group.label, phaseLabel: label, failedPart }) }
}
