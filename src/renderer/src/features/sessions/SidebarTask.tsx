import { memo, useEffect, useRef, useState, type CSSProperties, type JSX } from 'react'
import { ContextMenu } from '@renderer/ui/ContextMenu'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { useHoverDetail } from '@renderer/ui/useHoverDetail'
import { useExtensionMenuItems } from '../extensions'
import { extensionIcon } from '@renderer/app/navigation'
import type { SessionTask } from './state'
import { getForkChildren, resolveForkParent, type MessageRevealTarget, type SessionForkIndex } from './conversation-fork'
import { isSessionTaskUnread, SESSION_TASK_COLORS, sessionSidebarStatus } from './sidebar-task'
import { useSessionTaskActions, type SessionTaskActionController } from './useSessionTaskActions'
import { useT } from '@renderer/core/i18n'
import './sidebar-task.css'

export const SESSION_WORKSPACE_DRAG_MIME = 'application/x-aether-session-workspace'

function SessionRunTime({ startedAt }: { startedAt: Date }): JSX.Element {
  const t = useT()
  const minutes = Math.max(0, Math.floor((Date.now() - startedAt.getTime()) / 60_000))
  const label = minutes === 0 ? t('sessions.time.justNow')
    : minutes < 60 ? t('sessions.time.minutesAgo', { count: minutes })
    : minutes < 1440 ? t('sessions.time.hoursAgo', { count: Math.floor(minutes / 60) })
    : t('sessions.time.daysAgo', { count: Math.floor(minutes / 1440) })
  return <time dateTime={startedAt.toISOString()} title={startedAt.toLocaleString()}>{label}</time>
}

export const SidebarTask = memo(function SidebarTask({ task, controller, selected, onOpen, forkIndex, onDragStart, onDragEnd, projectName }: {
  task: SessionTask
  projectName?: string
  controller: SessionTaskActionController
  selected: boolean
  onOpen: (id: string, reveal?: MessageRevealTarget) => void
  forkIndex?: SessionForkIndex
  onDragStart?: (id: string) => void
  onDragEnd?: () => void
}): JSX.Element {
  const t = useT()
  const [menuPosition, setMenuPosition] = useState<{ id: number; x: number; y: number } | null>(null)
  const [overflowPx, setOverflowPx] = useState(0)
  const menuSequence = useRef(0)
  const titleRef = useRef<HTMLSpanElement>(null)
  const hoverMeasureFrame = useRef<number | null>(null)
  const hoveringRef = useRef(false)
  const measureTitleOverflow = (): number => {
    const element = titleRef.current
    if (!element) return 0
    const diff = element.scrollWidth - element.clientWidth
    return diff > 2 ? Math.ceil(diff) : 0
  }
  useEffect(() => () => {
    if (hoverMeasureFrame.current !== null) cancelAnimationFrame(hoverMeasureFrame.current)
  }, [])
  // 常态下也测量标题溢出，使渐隐提示不依赖悬停；悬停时标题区会缩窄，
  // 因此保留下面的悬停测量并在离开时恢复常态值。
  useEffect(() => {
    const element = titleRef.current
    if (!element) return
    const measure = (): void => {
      if (hoveringRef.current) return
      setOverflowPx(measureTitleOverflow())
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [task.title])
  const { items, dialogs, busy } = useSessionTaskActions(task, controller, { forkIndex, onOpenTask: onOpen })
  const pluginItems = useExtensionMenuItems('session.context', { sessionId: task.id, workspacePath: task.workspacePath, engineReady: controller.ready })
  const status = sessionSidebarStatus(task, controller.ready, busy === 'stop')
  const unread = isSessionTaskUnread(task)
  const showStatus = (status.kind !== 'draft' && task.status !== 'done') || unread
  const statusLabel = unread ? (task.status === 'done' ? t('sessions.status.unreadDone') : t('sessions.status.unread')) : status.label
  const statusText: Record<string, string> = {
    permission: status.label, question: status.label,
    // Auto-resuming source guard: name the wait instead of an empty slot.
    waiting: status.label,
    error: t('sessions.status.errorShort'), interrupted: t('sessions.status.interruptedShort'), disconnected: t('sessions.status.interrupted'), stopped: t('sessions.status.stopped')
  }
  const label = SESSION_TASK_COLORS.find(item => item.color === task.labelColor)?.label
  const forkParent = forkIndex ? resolveForkParent(task, forkIndex) : null
  const forkChildren = forkIndex ? getForkChildren(task.id, forkIndex) : []
  const metadata = [task.pinned && t('sessions.sidebar.pinned'), label && t('sessions.color.tag', { color: label })].filter(Boolean).join(' · ')
  const description = [task.title, showStatus && statusLabel, metadata].filter(Boolean).join(' · ')
  // The live timer may use a local fallback; the detail only shows engine-confirmed time.
  const startedAt = task.activity?.startedAt ? new Date(task.activity.startedAt) : undefined
  const sessionOrigin = forkParent
    ? t('sessions.sidebar.forkOrigin', { title: forkParent.parentTitle, deletedSuffix: forkParent.parentTask ? '' : t('sessions.sidebar.deletedSuffix') })
    : task.origin?.kind === 'automation' ? t('sessions.sidebar.automationOrigin') : undefined
  const detailMeta = [metadata, forkChildren.length ? t('sessions.sidebar.forkCount', { count: forkChildren.length }) : null]
    .filter(Boolean).join('\n')
  const { triggerProps, tooltip } = useHoverDetail({
    enabled: !menuPosition,
    label: t('sessions.sidebar.taskDetailAria'),
    placement: 'side',
    sideAnchor: '.work-sidebar',
    panelClassName: 'work-sidebar__task-detail',
    content: <>
      <div className="work-sidebar__task-detail-title">{task.title}</div>
      <dl className="work-sidebar__task-detail-fields">
        <dt>{t('sessions.sidebar.taskDetailProject')}</dt><dd>{projectName ?? t('sessions.sidebar.independent')}</dd>
        <dt>{t('sessions.sidebar.taskDetailLastRun')}</dt><dd>{startedAt ? <SessionRunTime startedAt={startedAt} />
          : task.status === 'draft' && !task.activity ? t('sessions.sidebar.taskDetailNotRunYet') : t('sessions.sidebar.taskDetailNoRunTime')}</dd>
        {sessionOrigin && <><dt>{t('sessions.sidebar.taskDetailOrigin')}</dt><dd>{sessionOrigin}</dd></>}
      </dl>
      {detailMeta ? <div className="work-sidebar__task-detail-meta">{detailMeta}</div> : null}
    </>
  })
  return <div className={`work-sidebar__task-row${task.archived ? ' work-sidebar__archived-row' : ''}`} data-task-id={task.id}
    data-selected={selected || undefined} data-unread={unread || undefined} data-pinned={task.pinned || undefined}
    data-fork-origin={task.forkedFrom?.sourceSessionId || undefined}
    data-fork-count={forkChildren.length || undefined}
    data-menu-open={Boolean(menuPosition) || undefined}
    onMouseEnter={() => {
      hoveringRef.current = true
      if (hoverMeasureFrame.current !== null) cancelAnimationFrame(hoverMeasureFrame.current)
      // 等 hover 缩窄标题区后再测真实溢出宽度，避免短标题误触发滚动。
      hoverMeasureFrame.current = requestAnimationFrame(() => {
        hoverMeasureFrame.current = null
        setOverflowPx(measureTitleOverflow())
      })
    }}
    onMouseLeave={() => {
      hoveringRef.current = false
      if (hoverMeasureFrame.current !== null) {
        cancelAnimationFrame(hoverMeasureFrame.current)
        hoverMeasureFrame.current = null
      }
      // 离开后标题区恢复原宽，重新测量常态溢出而不是直接清零。
      hoverMeasureFrame.current = requestAnimationFrame(() => {
        hoverMeasureFrame.current = null
        setOverflowPx(measureTitleOverflow())
      })
    }}
    onContextMenu={event => {
      // Portaled menu events still bubble through React; only the actual task
      // row owns the context-menu trigger, otherwise the menu can reopen itself.
      if (!event.currentTarget.contains(event.target as Node)) return
      event.preventDefault()
      event.stopPropagation()
      setMenuPosition({ id: ++menuSequence.current, x: event.clientX, y: event.clientY })
    }}
    onKeyDown={event => {
      if (!event.currentTarget.contains(event.target as Node)) return
      if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') {
        event.preventDefault()
        event.stopPropagation()
        const rect = event.currentTarget.getBoundingClientRect()
        setMenuPosition({ id: ++menuSequence.current, x: rect.left, y: rect.bottom + 4 })
      }
    }}>
    <button {...triggerProps} type="button" className="work-sidebar__task" aria-label={description}
      aria-haspopup="menu" aria-expanded={Boolean(menuPosition)} aria-keyshortcuts="Shift+F10"
      draggable={Boolean(onDragStart)}
      onDragStart={event => {
        if (!onDragStart) return
        event.dataTransfer.setData(SESSION_WORKSPACE_DRAG_MIME, JSON.stringify({ id: task.id }))
        event.dataTransfer.effectAllowed = 'move'
        onDragStart(task.id)
      }}
      onDragEnd={() => onDragEnd?.()}
      aria-current={selected ? 'true' : undefined} onClick={() => onOpen(task.id)}>
      {label || forkParent ? <span className="work-sidebar__task-markers" aria-hidden="true">
        {label ? <i className="work-task-label-dot" data-label-color={task.labelColor} /> : null}
        {forkParent ? <Icon name="source-branch" size={12} className="work-sidebar__task-fork-icon" /> : null}
      </span> : null}
      <span
        ref={titleRef}
        className="work-sidebar__task-title"
        data-overflow={overflowPx > 0 ? 'true' : undefined}
        style={overflowPx > 0 ? ({
          '--task-title-overflow': `${overflowPx}px`,
          '--task-title-scroll-duration': `${Math.max(2.5, overflowPx / 36).toFixed(2)}s`
        } as CSSProperties) : undefined}
      >
        <span className="work-sidebar__task-title-text">{task.title}</span>
      </span>
      {!showStatus && forkChildren.length > 0 ? <span className="work-sidebar__task-fork-count" aria-hidden="true">
        <Icon name="source-branch" size={11} />
        <span>{forkChildren.length}</span>
      </span> : null}
      {showStatus ? <span className="work-sidebar__task-status" data-task-status={status.kind}
        data-text-status={Boolean(statusText[status.kind]) || undefined} role="img" aria-label={statusLabel} title={statusLabel}>
        {unread ? <i className="work-sidebar__completion-dot" aria-hidden="true" />
          : status.kind === 'running' ? <span className="work-sidebar__running-dots" aria-hidden="true"><i /><i /><i /></span>
          : status.active ? <Spinner size={14} variant="pulse" /> : statusText[status.kind]}
      </span> : null}
    </button>
    <div className="work-sidebar__task-actions" aria-label={t('sessions.sidebar.taskActionsAria', { title: task.title })}>
      <button type="button" className={task.pinned ? 'work-sidebar__pin' : undefined}
        title={task.pinned ? t('sessions.sidebar.unpin') : t('sessions.sidebar.pin')} aria-label={task.pinned ? t('sessions.sidebar.unpin') : t('sessions.sidebar.pin')}
        aria-pressed={Boolean(task.pinned)} onClick={() => controller.setTaskPinned(task.id, !task.pinned)}>
        <Icon name={task.pinned ? 'pin' : 'pin-outline'} size={15} className="work-sidebar__pin-icon" />
      </button>
    </div>
    {menuPosition ? <ContextMenu key={menuPosition.id} x={menuPosition.x} y={menuPosition.y} anchor={triggerProps.ref.current} closeOnAnchorPointerDown
      items={[...items, ...pluginItems.map((item, index) => ({ ...item, separatorBefore: index === 0, icon: item.icon ? <Icon name={extensionIcon(item.icon)} size={14} /> : undefined }))]} onClose={() => setMenuPosition(current => current?.id === menuPosition.id ? null : current)} /> : null}
    {tooltip}
    {dialogs}
  </div>
})
