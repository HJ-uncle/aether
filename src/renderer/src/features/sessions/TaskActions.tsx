import { useEffect, useState, type JSX } from 'react'
import { toast } from '@renderer/core/toast'
import { Icon } from '@renderer/ui/icons'
import type { SessionTask } from './state'
import type { MessageRevealTarget, SessionForkIndex } from './conversation-fork'
import { TaskMenu } from './TaskMenu'
import { useSessionTaskActions, type SessionTaskActionController } from './useSessionTaskActions'
import { useT } from '@renderer/core/i18n'

/** Task actions are deliberately plain buttons so keyboard users get the same
 * operations as pointer users and a future task list can reuse the controller. */
export function TaskActions({
  task,
  controller,
  compact = false,
  showStop = true,
  onFindInConversation,
  onSelectConversation,
  conversationSelected = false,
  conversationDisabled = false,
  forkIndex,
  onOpenTask,
  titleTrigger
}: {
  task: SessionTask
  controller: SessionTaskActionController
  compact?: boolean
  showStop?: boolean
  /** Opens the lightweight in-conversation find bar from the overflow menu. */
  onFindInConversation?: () => void
  /** Opens the task's message selection mode from the overflow menu. */
  onSelectConversation?: () => void
  conversationSelected?: boolean
  conversationDisabled?: boolean
  forkIndex?: SessionForkIndex
  onOpenTask?: (id: string, reveal?: MessageRevealTarget) => void
  /** Renders the compact overflow menu directly on the task title with a dropdown chevron. */
  titleTrigger?: { title: string; tooltip?: string }
}): JSX.Element {
  const t = useT()
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const startRename = (): void => {
    setTitle(task.title)
    setEditing(true)
  }
  const extraItems = [
    ...(onFindInConversation
      ? [{
          id: 'find-in-conversation',
          label: t('sessions.actions.findInConversation'),
          hint: navigator.platform.toLowerCase().includes('mac') ? '⌘F' : 'Ctrl+F',
          separatorBefore: true,
          onSelect: onFindInConversation,
          disabled: conversationDisabled
        }]
      : []),
    ...(onSelectConversation
      ? [{
          id: 'select-conversation',
          label: conversationSelected ? t('sessions.actions.exitSelectConversation') : t('sessions.actions.copyExportConversation'),
          separatorBefore: !onFindInConversation,
          onSelect: onSelectConversation,
          disabled: conversationDisabled
        }]
      : [])
  ]
  const actions = useSessionTaskActions(task, controller, {
    showStop,
    onRename: startRename,
    forkIndex,
    onOpenTask,
    extraItems
  })
  useEffect(() => {
    setEditing(false)
  }, [task.id])
  const active = task.status === 'running' || task.status === 'waiting'
  const runAction = (action: () => Promise<unknown>): void => {
    if (busy) return
    setBusy(true)
    void action().catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : String(error))
    }).finally(() => setBusy(false))
  }
  const commit = (): void => {
    try {
      controller.renameTask(task.id, title)
      setEditing(false)
    } catch {
      setTitle(task.title)
    }
  }
  const isTitleMenu = Boolean(compact && titleTrigger)
  return (
    <div className={`work-task-actions${isTitleMenu ? ' work-task-actions--title' : ''}`} role="group" aria-label={t('sessions.actions.groupAria', { title: task.title })}>
      {editing ? (
        <input className={`ui-input ui-input--compact${isTitleMenu ? ' work-task-heading__rename-input' : ''}`}
          aria-label={t('sessions.actions.taskNameAria')}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commit()
            if (event.key === 'Escape') setEditing(false)
          }}
          onBlur={commit}
          autoFocus
        />
      ) : !compact ? (
        <button type="button" onClick={startRename} aria-label={t('sessions.actions.renameTask')}>
          {t('sessions.actions.rename')}
        </button>
      ) : null}
      {compact ? (
        isTitleMenu && editing ? null : (
          <TaskMenu
            key={task.id}
            label={t('sessions.actions.moreActions')}
            disabled={busy || actions.busy !== null}
            items={actions.items}
            className={isTitleMenu ? 'work-task-heading__menu' : undefined}
            triggerClassName={isTitleMenu ? 'work-task-heading__title-trigger' : undefined}
            triggerTitle={isTitleMenu ? titleTrigger?.tooltip : undefined}
            triggerContent={isTitleMenu && titleTrigger ? (
              <>
                <h1>{titleTrigger.title}</h1>
                <Icon name="chevron-down" size={14} className="work-task-heading__title-chevron" />
              </>
            ) : undefined}
          />
        )
      ) : <>
      <button type="button" disabled={busy || !controller.ready} onClick={() => runAction(() => controller.addConversationReference(task.id))}>{t('sessions.actions.addToConversation')}</button>
      {active && showStop ? (
        <button type="button" disabled={busy} onClick={() => runAction(() => controller.stopTask(task.id))} aria-label={t('sessions.actions.stopTask')}>
          {t('action.stop')}
        </button>
      ) : null}
      <button type="button" onClick={() => controller.archiveTask(task.id, !task.archived)}>
        {task.archived ? t('sessions.actions.restore') : t('action.archive')}
      </button>
      <button type="button" disabled={busy} onClick={() => runAction(() => controller.exportTask(task.id))}>{t('sessions.actions.export')}</button>
      <button type="button" disabled={busy} onClick={() => runAction(() => controller.deleteTask(task.id))}>{t('sessions.actions.delete')}</button>
      </>}
      {actions.dialogs}
    </div>
  )
}

