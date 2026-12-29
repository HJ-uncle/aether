import { useMemo, useRef, useState, type ReactNode } from 'react'
import type { ContextMenuItem } from '@renderer/ui/ContextMenu'
import { PromptDialog } from '@renderer/ui/PromptDialog'
import { Icon } from '@renderer/ui/icons'
import { toast } from '@renderer/core/toast'
import type { SessionTask, SessionTaskLabelColor } from './state'
import { SESSION_TASK_COLORS } from './sidebar-task'
import {
  getForkChildren,
  resolveForkParent,
  revealTargetForBranch,
  revealTargetForParent,
  type MessageRevealTarget,
  type SessionForkIndex
} from './conversation-fork'
import { sessionTaskCopyMenu } from '../conversation/conversation-reference'
import { useSessionOpenWithMenu } from '../workspace/useSessionOpenWithMenu'
import { requestSessionExportDialog } from './session-portability'
import { useT } from '@renderer/core/i18n'
import './sidebar-task.css'

export interface SessionTaskActionController {
  ready: boolean
  renameTask: (id: string, title: string) => void
  archiveTask: (id: string, archived?: boolean) => void
  deleteTask: (id: string) => Promise<void>
  stopTask: (id: string) => Promise<void>
  exportTask: (id: string) => Promise<string>
  addConversationReference: (id: string) => Promise<void>
  setTaskPinned: (id: string, pinned: boolean) => void
  setTaskUnread?: (id: string, unread: boolean) => void
  setTaskLabelColor: (id: string, color: SessionTaskLabelColor | undefined) => void
}

type Action = 'stop' | 'export' | 'reference' | 'delete'

/** Every task surface uses the same operations against its own task, without
 * selecting that conversation just to open a menu. */
export function useSessionTaskActions(task: SessionTask, controller: SessionTaskActionController, options: {
  showStop?: boolean
  onRename?: () => void
  extraItems?: ContextMenuItem[]
  forkIndex?: SessionForkIndex
  onOpenTask?: (id: string, reveal?: MessageRevealTarget) => void
} = {}): { items: ContextMenuItem[]; dialogs: ReactNode; busy: Action | null } {
  const t = useT()
  const [renaming, setRenaming] = useState(false)
  const [busy, setBusy] = useState<Action | null>(null)
  const busyRef = useRef(false)
  const liveRef = useRef({ controller, onRename: options.onRename, onOpenTask: options.onOpenTask })
  liveRef.current = { controller, onRename: options.onRename, onOpenTask: options.onOpenTask }
  const openWithMenu = useSessionOpenWithMenu(task)
  const active = task.status === 'running' || task.status === 'waiting'
  const hasOpenTask = Boolean(options.onOpenTask)
  const showStop = options.showStop
  const extraItems = options.extraItems
  const forkIndex = options.forkIndex
  const ready = controller.ready
  const items = useMemo<ContextMenuItem[]>(() => {
    const perform = (kind: Action, operation: () => Promise<unknown>): void => {
      if (busyRef.current) return
      busyRef.current = true
      setBusy(kind)
      void operation().catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)))
        .finally(() => { busyRef.current = false; setBusy(null) })
    }
    const forkItems: ContextMenuItem[] = []
    if (forkIndex && hasOpenTask) {
      const parent = resolveForkParent(task, forkIndex)
      if (parent) {
        forkItems.push({
          id: 'open-fork-parent',
          label: parent.parentTask ? t('sessions.actions.goToParent') : t('sessions.actions.parentDeleted'),
          hint: parent.parentTitle,
          title: parent.parentTask
            ? t('sessions.actions.goToParentTitle', { title: parent.parentTitle })
            : t('sessions.actions.parentDeletedTitle', { title: parent.parentTitle }),
          icon: <Icon name="source-branch" size={14} />,
          disabled: !parent.parentTask,
          separatorBefore: true,
          onSelect: () => {
            if (parent.parentTask) liveRef.current.onOpenTask?.(parent.parentTask.id, revealTargetForParent(parent.origin))
          }
        })
      }
      const children = getForkChildren(task.id, forkIndex)
      if (children.length === 1) {
        const child = children[0]
        forkItems.push({
          id: 'open-fork-child',
          label: t('sessions.actions.viewBranch'),
          hint: child.title,
          title: t('sessions.actions.viewBranchTitle', { title: child.title }),
          icon: <Icon name="source-branch" size={14} />,
          separatorBefore: forkItems.length === 0,
          onSelect: () => liveRef.current.onOpenTask?.(child.id, child.forkedFrom ? revealTargetForBranch(child.forkedFrom) : undefined)
        })
      } else if (children.length > 1) {
        forkItems.push({
          id: 'open-fork-children',
          label: t('sessions.actions.viewBranches', { count: children.length }),
          icon: <Icon name="source-branch" size={14} />,
          separatorBefore: forkItems.length === 0,
          children: children.map(child => ({
            id: `open-fork-child:${child.id}`,
            label: child.title,
            hint: child.archived ? t('sessions.actions.archived') : undefined,
            icon: <Icon name="source-branch" size={14} />,
            onSelect: () => liveRef.current.onOpenTask?.(child.id, child.forkedFrom ? revealTargetForBranch(child.forkedFrom) : undefined)
          })),
          onSelect: () => {}
        })
      }
    }
    return [
      ...(active && showStop !== false ? [{ id: 'stop', label: busy === 'stop' ? t('sessions.status.stopping') + '…' : t('sessions.actions.stopTask'),
        disabled: !ready || busy !== null, onSelect: () => perform('stop', () => liveRef.current.controller.stopTask(task.id)) }] : []),
      { id: 'rename', label: t('sessions.actions.renameTask'), separatorBefore: active && showStop !== false,
        onSelect: () => { if (liveRef.current.onRename) liveRef.current.onRename(); else setRenaming(true) } },
      { id: 'pin', label: task.pinned ? t('sessions.sidebar.unpin') : t('sessions.sidebar.pin'), onSelect: () => liveRef.current.controller.setTaskPinned(task.id, !task.pinned) },
      {
        id: 'unread',
        label: task.completionUnread ? t('sessions.actions.markRead') : t('sessions.actions.markUnread'),
        disabled: active,
        onSelect: () => liveRef.current.controller.setTaskUnread?.(task.id, !task.completionUnread)
      },
      {
        id: 'label',
        label: t('sessions.actions.colorLabel'),
        submenuLayout: 'swatches',
        onSelect: () => {},
        children: [
          {
            id: 'label-clear',
            label: t('sessions.actions.clearLabel'),
            icon: <Icon name="close" size={12} />,
            disabled: !task.labelColor,
            onSelect: () => liveRef.current.controller.setTaskLabelColor(task.id, undefined)
          },
          ...SESSION_TASK_COLORS.map(item => ({
            id: `label-${item.color}`,
            label: task.labelColor === item.color ? t('sessions.color.current', { color: item.label }) : item.label,
            swatch: `var(--task-label-${item.color})`,
            checked: task.labelColor === item.color,
            onSelect: () => liveRef.current.controller.setTaskLabelColor(task.id, item.color)
          }))
        ]
      },
      ...forkItems,
      ...(extraItems ?? []),
      { id: 'add-to-conversation', label: busy === 'reference' ? t('sessions.actions.adding') : t('sessions.actions.addToConversation'), separatorBefore: true,
        disabled: !ready || busy !== null, onSelect: () => perform('reference', () => liveRef.current.controller.addConversationReference(task.id)) },
      sessionTaskCopyMenu(task),
      openWithMenu,
      { id: 'export-bundle', label: t('sessions.actions.exportBundle'), disabled: busy !== null || !ready,
        onSelect: () => requestSessionExportDialog(task.id) },
      { id: 'export', label: t('sessions.actions.exportTask'), disabled: busy !== null || !ready && task.status !== 'draft',
        onSelect: () => perform('export', () => liveRef.current.controller.exportTask(task.id)) },
      { id: 'archive', label: task.archived ? t('sessions.actions.restoreTask') : t('sessions.actions.archiveTask'), separatorBefore: true,
        onSelect: () => liveRef.current.controller.archiveTask(task.id, !task.archived) },
      { id: 'delete', label: busy === 'delete' ? t('sessions.actions.deleting') : t('sessions.actions.deleteTask'), danger: true, disabled: busy !== null,
        onSelect: () => perform('delete', () => liveRef.current.controller.deleteTask(task.id)) }
    ]
  }, [task, active, showStop, busy, ready, forkIndex, hasOpenTask, extraItems, openWithMenu, t])
  const dialogs = <>
    {renaming && <PromptDialog title={t('sessions.actions.renameTask')} label={t('sessions.actions.taskNameAria')} initialValue={task.title}
      onConfirm={title => controller.renameTask(task.id, title)} onClose={() => setRenaming(false)} />}
  </>
  return { items, dialogs, busy }
}
