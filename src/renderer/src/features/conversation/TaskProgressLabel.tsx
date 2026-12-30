import { useMemo, type JSX } from 'react'
import { t, useT } from '@renderer/core/i18n'
import type { EngineTodo } from '@shared/ipc'
import type { Stage } from './SessionRunFeedback'
import { currentPlanProgress, StatusIcon, todoSummary } from './TodoProgress'

export type TaskProgressState = 'running' | 'waiting' | 'completed' | 'settled'

function runningLabel(stage: Stage | undefined, current?: string): string {
  switch (stage?.phase) {
    case 'retrying':
    case 'stopping':
    case 'compacting':
    case 'waiting_children':
      return stage.label
    case 'generating':
    case 'preparing':
      return current || stage.label
    default:
      return current || t('conversation.core.todo.working')
  }
}

/** One disclosure per turn. A finished run isn't evidence that every goal succeeded. */
export function TaskProgressLabel({ state, plan, stage, open, steps, collaboration, showPlanSummary }: {
  state: TaskProgressState
  plan?: EngineTodo[]
  stage?: Stage
  open: boolean
  steps: number
  collaboration?: string
  showPlanSummary: boolean
}): JSX.Element {
  const translate = useT()
  const current = useMemo(() => state === 'running' && plan ? currentPlanProgress(plan) : undefined,
    [state, plan, translate])
  const completed = state === 'completed'
  const waiting = state === 'waiting'
  const running = state === 'running'
  const label = running ? runningLabel(stage, current)
    : waiting ? stage?.phase === 'waiting' ? stage.label : translate('conversation.core.todo.waiting')
    : completed ? translate('conversation.core.todo.finishedRecords')
    : plan && showPlanSummary ? todoSummary(plan) : translate('conversation.core.todo.records')
  const detail = open && plan && completed
    ? plan.some(item => item.kind === 'step') ? todoSummary(plan) : translate('conversation.core.todo.finishedGroup', { count: plan.length })
    : open && !plan && steps > 0 ? translate('conversation.core.message.stepsCount', { count: steps }) : undefined
  return <>
    {state !== 'settled' && <StatusIcon status={running ? 'in_progress' : waiting ? 'waiting' : 'done'} />}
    <span className="work-plan__headline" aria-live={running || waiting ? 'polite' : undefined} title={label}>{label}</span>
    {(running || waiting) && <small>{translate(open ? 'conversation.core.todo.hideDetails' : 'conversation.core.todo.viewProgress')}</small>}
    {detail && <small>{detail}</small>}
    {open && !plan && collaboration && <small className="work-plan__collaboration">{collaboration}</small>}
  </>
}
