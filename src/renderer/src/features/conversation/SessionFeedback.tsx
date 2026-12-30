import type { JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { useSecondClock } from '@renderer/core/shared-second-clock'
import { useSessionRunFeedback } from './SessionRunFeedback'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { useMotionPresence, useMotionValue } from '@renderer/ui/MotionPresence'
import { MOTION_ENTER_MS } from '@renderer/ui/motion'
import { formatSessionElapsed } from './elapsed'
import { type SessionController, reportError } from '../sessions/session-presentation'
import { isSessionRunTerminal } from './shared/root-followup'

function canShowRootStop(controller: SessionController): boolean {
  const terminal = isSessionRunTerminal(controller)
  return Boolean(controller.pendingInitialStart || controller.launching || !terminal &&
    (controller.streaming || controller.stopping || controller.pending.length > 0 || ['running', 'waiting'].includes(controller.activeTask?.status ?? '')))
}

/** Root cancellation stays discoverable when the conversation pane is hidden. */
export function SessionRootStop({ controller, compact = false }: { controller: SessionController; compact?: boolean }): JSX.Element | null {
  const t = useT()
  const stopping = controller.stopping
  if (!canShowRootStop(controller)) return null
  return <button className={compact ? 'work-run-stop' : 'btn btn--sm'} type="button"
    aria-label={stopping ? t('conversation.core.sessionFeedback.stoppingTask') : t('conversation.core.sessionFeedback.stopTask')} aria-busy={stopping} title={stopping ? t('conversation.core.sessionFeedback.stoppingTask') : t('conversation.core.sessionFeedback.stopTask')}
    disabled={!controller.ready || stopping} onClick={() => {
    if (stopping) return
    void controller.stop().catch(reportError)
  }}>
    {stopping ? <Spinner size={13} /> : compact ? (
      <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="currentColor">
        <circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
        <rect x="8" y="8" width="8" height="8" rx="1.6" />
      </svg>
    ) : <Icon name="stop" size={13} />}
    {!compact && (stopping ? t('conversation.core.sessionFeedback.stoppingEllipsis') : t('conversation.core.sessionFeedback.stopTask'))}
  </button>
}

/** Keep the docked card mounted briefly on close/collapse so accepting a permission
 * tucks away smoothly instead of snapping out of the composer tray in one frame. */
export function DockedPendingPanel({
  show,
  panel,
  appear = true
}: {
  show: boolean
  panel?: JSX.Element | null
  appear?: boolean
}): JSX.Element | null {
  const presence = useMotionPresence(show, { exitMs: MOTION_ENTER_MS, appear })
  const retained = useMotionValue(show ? panel : null)
  const content = show ? panel : retained
  if (!presence.present || !content) return null
  return (
    <div {...presence.motionProps} className="work-pending-dock">
      <div className="work-pending-dock__inner">
        {content}
      </div>
    </div>
  )
}

/** Single unified run status bar, docked seamlessly to the top of the composer
 * (or standalone above archived notices) so scroll content never shifts height. */
export function SessionRunStatus({
  controller,
  docked = false,
  simple = false,
  visible = true,
  pendingPanel,
  pendingControls,
  cancellation = true,
  hasPending = false,
  pendingCollapsed = false
}: {
  controller: SessionController
  docked?: boolean
  simple?: boolean
  visible?: boolean
  pendingPanel?: JSX.Element | null
  pendingControls?: JSX.Element | null
  cancellation?: boolean
  hasPending?: boolean
  pendingCollapsed?: boolean
}): JSX.Element | null {
  const t = useT()
  const live = useSessionRunFeedback()
  const dockedPending = docked && hasPending
  const showTray = (live.active && visible) || dockedPending
  const now = useSecondClock(!simple && live.active && showTray)
  const presence = useMotionPresence(showTray)
  const feedback = useMotionValue(showTray ? live : null)
  if (!presence.present || !feedback) return null

  const { waiting, waitingIcon, isSourceWaitOnly, startedAt, stage } = feedback
  const { phase, label } = stage
  const showTaskLabel = simple && (phase === 'tool' || phase === 'waiting_children' || phase === 'processing')
  const seconds = Math.max(0, Math.floor((now - (startedAt ?? now)) / 1000))
  const elapsed = formatSessionElapsed(seconds * 1000)
  const runningTool = stage.phase === 'tool' ? stage : undefined
  const dependency = stage.phase === 'waiting_children' ? stage : undefined
  const namePrefix = !simple && !runningTool?.subagent && controller.agentId && controller.agentIdentity.name
  const sweep = !simple && feedback.active && !waiting && phase !== 'stopping'
    ? (runningTool || dependency ? 'activity' : 'status') : undefined
  const detail = phase === 'stopping'
    ? t('conversation.core.sessionFeedback.detail.stopping')
    : phase === 'preparing'
      ? t('conversation.core.sessionFeedback.detail.preparing')
      : phase === 'waiting'
        ? isSourceWaitOnly
          ? t('conversation.core.sessionFeedback.detail.sourceWait')
          : docked
            ? pendingCollapsed
              ? t('conversation.core.sessionFeedback.detail.dockedCollapsed')
              : t('conversation.core.sessionFeedback.detail.dockedExpanded')
            : t('conversation.core.sessionFeedback.detail.waitingAbove')
        : phase === 'compacting'
          ? t('conversation.core.sessionFeedback.detail.compacting')
          : phase === 'retrying'
            ? t('conversation.core.sessionFeedback.detail.retrying')
          : dependency
            ? dependency.detail
            : phase === 'thinking'
              ? t('conversation.core.sessionFeedback.detail.thinking')
              : phase === 'generating'
                ? t('conversation.core.sessionFeedback.detail.generating')
                : phase === 'tool'
                  ? stage.detail
                  : seconds >= 15
                    ? t('conversation.core.sessionFeedback.detail.slowResponse')
                    : t('conversation.core.sessionFeedback.detail.sentWaiting')

  const controls = (
    <>
      {dockedPending ? pendingControls : null}
      {live.active && !simple ? (
        <span className="work-run-status__elapsed" title={t('conversation.core.sessionFeedback.elapsedTitle')}>
          {elapsed}
        </span>
      ) : null}
      {cancellation ? <SessionRootStop controller={controller} compact /> : null}
    </>
  )
  const stageTitle = showTaskLabel ? undefined : dependency?.detail ?? (!runningTool ? detail : undefined)
  const stageAriaLabel = !showTaskLabel && dependency ? dependency.accessibleLabel : t('conversation.core.sessionFeedback.stageAria')
  const showPendingPanel = dockedPending && !pendingCollapsed && Boolean(pendingPanel)

  const tray = (
    <div
      className={`work-run-status${docked ? ' work-run-status--docked' : ''}`}
      data-current-run-feedback={live.active ? 'true' : undefined}
      data-state={waiting || dockedPending ? 'waiting' : 'running'}
      data-phase={phase}
      aria-label={t('conversation.core.sessionFeedback.trayAria')}
      title={stageTitle}
    >
      <span className="work-run-status__indicator" aria-hidden="true">
        {waiting || dockedPending ? <Icon name={waitingIcon} size={14} /> : <Spinner size={13} variant="bars" />}
      </span>
      <div className="work-run-status__body" data-feedback-sweep={sweep}>
        {namePrefix ? <strong className="work-run-status__name" title={namePrefix}>{namePrefix}</strong> : null}
        <span
          className="work-run-status__stage"
          role="status"
          aria-live={live.active ? 'polite' : 'off'}
          aria-atomic="true"
          aria-label={stageAriaLabel}
          title={stageTitle}
        >
          {showTaskLabel ? t('conversation.core.todo.working') : label}
        </span>
        {!showTaskLabel && (runningTool || dependency) ? (
          <>
            <span className="work-run-status__sep" aria-hidden="true">·</span>
            <span className="work-run-status__detail" title={runningTool ? runningTool.fullTarget : dependency!.detail}>{detail}</span>
          </>
        ) : null}
      </div>
      <div className="work-run-status__controls">
        {controls}
      </div>
    </div>
  )

  return (
    <>
      <div
        {...presence.motionProps}
        className={`work-run-status-tray${docked ? ' work-run-status-tray--docked' : ''}${dockedPending ? ' work-run-status-tray--pending' : ''}${dockedPending && pendingCollapsed ? ' is-collapsed' : ''}`}
      >
        <div className="work-run-status-tray__inner">
          {/* The request card leads and the status row closes the tray: the decision
              buttons stay directly under the content they belong to, while the pager
              and run controls move with the status row instead of crowding the card. */}
          {docked ? (
            <DockedPendingPanel
              key={controller.activeTask?.id ?? ''}
              show={showPendingPanel}
              panel={pendingPanel}
              appear={presence.state !== 'entering'}
            />
          ) : null}
          {tray}
        </div>
      </div>
    </>
  )
}
