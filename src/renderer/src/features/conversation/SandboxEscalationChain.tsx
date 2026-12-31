import { useId, useLayoutEffect, useRef, type JSX, type ReactNode } from 'react'
import { useT } from '@renderer/core/i18n'
import type { EngineFileChange } from '@shared/ipc'
import { Icon } from '@renderer/ui/icons'
import { MotionPresence } from '@renderer/ui/MotionPresence'
import { getEngineSource } from '@renderer/core/engine/source'
import type { ChatFileContext } from './shared/chat-link'
import { useCollapseMemory } from './shared/useCollapseMemory'
import { sessionActivityState } from './inline-activity-state'
import { ToolActivity } from './ToolActivity'
import type { SandboxEscalationChainSegment } from './sandbox-escalation-chain'
import type { ProcessItem } from './process-sections'

function retryOutcomeLabelKey(state: ReturnType<typeof sessionActivityState>): string {
  if (state === 'waiting') return 'core.commandJob.escalationStepWaiting'
  if (state === 'running') return 'core.commandJob.escalationStepRunning'
  if (state === 'done') return 'core.commandJob.escalationStepSucceeded'
  if (state === 'cancelled') return 'core.commandJob.escalationStepCancelled'
  return 'core.commandJob.escalationStepFailed'
}

export function SandboxEscalationChain({
  chain,
  fileContext,
  onOpenChange,
  revealTool,
  turnRunning,
  active = true,
  readOnly = false,
  renderBetween
}: {
  chain: SandboxEscalationChainSegment
  fileContext: ChatFileContext
  onOpenChange?: (change: EngineFileChange) => void
  revealTool?: { toolId: string; revision: number } | null
  turnRunning?: boolean
  active?: boolean
  readOnly?: boolean
  renderBetween?: (item: ProcessItem) => ReactNode
}): JSX.Element {
  const t = useT()
  const detailId = useId()
  const retryState = sessionActivityState(chain.retry)
  const defaultOpen = retryState === 'waiting' || retryState === 'running' || retryState === 'error'
  const [memoryOpen, setOpen] = useCollapseMemory(
    `work-escalation-chain:${getEngineSource()}:${fileContext.sessionId}:${chain.key}:${retryState === 'done' ? 'settled' : 'active'}`
  )
  const open = memoryOpen ?? defaultOpen
  const consumedReveal = useRef<number | undefined>(undefined)

  useLayoutEffect(() => {
    if (!revealTool || consumedReveal.current === revealTool.revision) return
    if (revealTool.toolId !== chain.blocked.id && revealTool.toolId !== chain.retry.id) return
    consumedReveal.current = revealTool.revision
    setOpen(true)
  }, [revealTool, chain.blocked.id, chain.retry.id, setOpen])

  const outcomeLabel = t(retryOutcomeLabelKey(retryState))
  const headerTone = retryState === 'done' ? 'done' : retryState === 'error' || retryState === 'interrupted' ? 'error' : 'active'

  return (
    <section
      className={`work-escalation-chain work-escalation-chain--${headerTone}`}
      data-escalation-chain={chain.key}
      data-open={open ? 'true' : undefined}
    >
      <button
        type="button"
        className="work-escalation-chain__header"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen(!open)}
      >
        <Icon
          name={retryState === 'done' ? 'check' : retryState === 'error' || retryState === 'interrupted' ? 'alert-circle' : 'circle-dot'}
          size={14}
          className="work-escalation-chain__status-icon"
        />
        <span className="work-escalation-chain__flow">
          <span className="work-escalation-chain__chip work-escalation-chain__chip--blocked">
            {t('core.commandJob.statusSandboxBlocked')}
          </span>
          <span className="work-escalation-chain__arrow" aria-hidden="true">→</span>
          <span className={`work-escalation-chain__chip work-escalation-chain__chip--${headerTone}`}>
            {outcomeLabel}
          </span>
        </span>
        <span className="work-escalation-chain__command" title={chain.commandSummary}>
          {chain.commandSummary}
        </span>
        <Icon name="chevron-right" size={12} className="work-escalation-chain__chevron" />
      </button>

      <MotionPresence className="work-escalation-chain__presence" show={open}>
        <div id={detailId} className="work-escalation-chain__body" role="region" aria-label={t('core.commandJob.escalationChainAria')}>
          <div className="work-escalation-chain__step">
            <div className="work-escalation-chain__step-head">
              <span className="work-escalation-chain__step-index">1</span>
              <span>
                {chain.blockedCategory
                  ? t('core.commandJob.escalationStepBlockedWithCategory', { category: chain.blockedCategory })
                  : t('core.commandJob.escalationStepBlocked')}
              </span>
            </div>
            <ToolActivity
              tool={chain.blocked}
              fileContext={fileContext}
              onOpenChange={onOpenChange}
              revealRevision={revealTool?.toolId === chain.blocked.id ? revealTool.revision : undefined}
              turnRunning={turnRunning}
              active={active && open}
              readOnly={readOnly}
            />
          </div>

          {(chain.escalationReason || (renderBetween && chain.between.length > 0)) ? (
            <div className="work-escalation-chain__bridge">
              {chain.escalationReason ? (
                <div className="work-escalation-chain__reason">
                  {t('core.commandJob.escalationReasonLabel', { reason: chain.escalationReason })}
                </div>
              ) : null}
              {renderBetween && chain.between.map(item => renderBetween(item))}
            </div>
          ) : null}

          <div className="work-escalation-chain__step">
            <div className="work-escalation-chain__step-head">
              <span className="work-escalation-chain__step-index">2</span>
              <span>{outcomeLabel}</span>
            </div>
            <ToolActivity
              tool={chain.retry}
              fileContext={fileContext}
              onOpenChange={onOpenChange}
              revealRevision={revealTool?.toolId === chain.retry.id ? revealTool.revision : undefined}
              turnRunning={turnRunning}
              active={active && open}
              readOnly={readOnly}
            />
          </div>
        </div>
      </MotionPresence>
    </section>
  )
}
