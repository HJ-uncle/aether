import type { JSX } from 'react'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import type { SessionTask, TaskStatus as Status } from './state'
import { sessionTaskWaitingStatus } from '../conversation/waiting-status'
import { useT, type CoreMessageKey } from '@renderer/core/i18n'

const LABEL_KEYS: Record<Status, CoreMessageKey> = {
  draft: 'sessions.status.draft',
  running: 'sessions.status.running',
  waiting: 'sessions.status.waiting',
  done: 'sessions.status.done',
  error: 'sessions.status.error',
  stopped: 'sessions.status.stopped',
  interrupted: 'sessions.status.interrupted'
}

export function TaskStatus({ task, ready }: { task: Pick<SessionTask, 'status' | 'activity'>; ready: boolean }): JSX.Element {
  const t = useT()
  const { status } = task
  const waiting = status === 'waiting' ? sessionTaskWaitingStatus(task) : undefined
  // A lost observer cannot assert whether the durable run has reached a terminal state.
  const disconnected = !ready && (status === 'running' || status === 'waiting')
  return (
    <span className={`work-status work-status--${disconnected ? 'interrupted' : status}`}
      title={disconnected ? t('sessions.status.disconnectedTitle') : undefined}>
      {disconnected ? <Icon name="alert-circle" size={12} /> : status === 'running' ? (
        <Spinner size={12} variant="pulse" />
      ) : (
        <Icon name={status === 'done' ? 'check' : status === 'error' || status === 'interrupted'
          ? 'alert-circle' : waiting?.icon ?? 'circle'} size={12} />
      )}
      {disconnected ? t('sessions.status.interrupted') : waiting?.label ?? t(LABEL_KEYS[status])}
    </span>
  )
}
