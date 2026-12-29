import { GoalRecords, type ActivityScope } from './GoalRecords'
import { memo, useState, useMemo, type JSX } from 'react'
import { t, useT } from '@renderer/core/i18n'
import type { EngineTodo } from '@shared/ipc'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '../../ui/ui-primitives'
import './progress-panel.css'

const LABEL_KEYS = {
  pending: 'conversation.core.todo.status.pending',
  in_progress: 'conversation.core.todo.status.inProgress',
  done: 'conversation.core.todo.status.done',
  cancelled: 'conversation.core.todo.status.cancelled',
  unconfirmed: 'conversation.core.todo.status.unconfirmed'
} as const

function groupPlan(todos: EngineTodo[]) {
  // Resolve against this turn only. Missing parents stay visible as flat entries.
  const children = new Map<string, EngineTodo[]>()
  for (const todo of todos) if (todo.kind === 'goal') children.set(todo.id, [])
  const roots: EngineTodo[] = []
  for (const todo of todos) {
    const steps = todo.kind === 'step' && todo.parentId ? children.get(todo.parentId) : undefined
    if (steps) steps.push(todo)
    else roots.push(todo)
  }
  return { roots, children }
}

export function todoSummary(todos: EngineTodo[]): string {
  const goals = todos.filter(todo => todo.kind === 'goal')
  const items = goals.length ? goals : todos
  const done = items.filter(item => item.status === 'done').length
  const cancelled = items.filter(item => item.status === 'cancelled').length
  if (goals.length) {
    return cancelled
      ? t('conversation.core.todo.goalSummaryCancelled', { done, total: items.length, cancelled })
      : t('conversation.core.todo.goalSummary', { done, total: items.length })
  }
  return cancelled
    ? t('conversation.core.todo.summaryCancelled', { done, total: items.length, cancelled })
    : t('conversation.core.todo.summary', { done, total: items.length })
}

function displayStatus({ status }: EngineTodo, running: boolean) {
  return !running && (status === 'pending' || status === 'in_progress') ? 'unconfirmed' : status
}

function StatusIcon({ status }: { status: keyof typeof LABEL_KEYS }) {
  const icon = status === 'done' ? 'check' : status === 'cancelled' ? 'close' : 'circle'
  return <span className="work-plan__icon" aria-hidden="true">
    {status === 'in_progress' ? <Spinner size={15} variant="pulse" /> : <Icon name={icon} size={16} />}
  </span>
}

const PRIORITY_KEYS = {
  low: 'conversation.core.todo.priority.low',
  medium: 'conversation.core.todo.priority.medium',
  high: 'conversation.core.todo.priority.high'
} as const

function Notes({ todo }: { todo: EngineTodo }) {
  const translate = useT()
  const description = todo.description?.trim()
  const priorityKey = PRIORITY_KEYS[todo.priority]
  return <>
    {description && description !== todo.title ? <div>{description}</div> : null}
    {priorityKey && <div>{translate('conversation.core.todo.priorityLabel', { priority: translate(priorityKey) })}</div>}
    {todo.progressText?.trim() && <div>{translate('conversation.core.todo.progressLabel', { text: todo.progressText })}</div>}
    {todo.resultText?.trim() && <div>{translate('conversation.core.todo.resultLabel', { text: todo.resultText })}</div>}
  </>
}

const PlanRow = memo(function PlanRow({ todo, steps, running, scope }: { scope?: ActivityScope; todo: EngineTodo; steps?: EngineTodo[]; running: boolean }) {
  const translate = useT()
  const [open, setOpen] = useState(false)
  const status = displayStatus(todo, running)
  const goalIds = useMemo(() => new Set([todo.id, ...(steps ?? []).map(step => step.id)]), [todo.id, steps])
  const preview = (status === 'done' ? todo.resultText : todo.progressText)?.trim() || todo.description?.trim()
  return <li data-todo-id={todo.id} data-status={status}>
    <details onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>
        <StatusIcon status={status} />
        <span className="work-plan__copy">
          <span>{todo.title}</span>
          {preview && preview !== todo.title ? <small className="work-plan__preview">{preview}</small> : null}
        </span>
        <span className="work-plan__state">{translate(LABEL_KEYS[status])}</span>
        <Icon name="chevron-right" size={13} className="work-plan__arrow" />
      </summary>
      <div className="work-plan__detail">
        <Notes todo={todo} />
        {steps?.length ? <ol className="work-plan__steps" aria-label={translate('conversation.core.todo.stepsAria', { title: todo.title })}>
          {steps.map(step => {
            const state = displayStatus(step, running)
            return <li key={step.id} data-status={state} data-todo-id={step.id}>
              <StatusIcon status={state} />
              <div><div className="work-plan__step-title">{step.title}</div><Notes todo={step} /></div>
              <span className="work-plan__state">{translate(LABEL_KEYS[state])}</span>
            </li>
          })}
        </ol> : null}
        {open && scope && <GoalRecords key={scope.sessionId + ':' + scope.runId} running={running} scope={scope} ids={goalIds} />}
      </div>
    </details>
  </li>
})

export const TodoProgress = memo(function TodoProgress({ todos, running, scope }: {
  scope?: ActivityScope
  todos: EngineTodo[]
  running: boolean
}): JSX.Element | null {
  const translate = useT()
  const { roots, children } = useMemo(() => groupPlan(todos), [todos])
  if (!roots.length) return null
  return <section className="work-progress-panel" aria-label={translate('conversation.core.todo.taskList')}>
    <ol className="work-progress-panel__todos">
      {roots.map(todo => <PlanRow scope={scope} key={todo.id} todo={todo} steps={children.get(todo.id)} running={running} />)}
    </ol>
  </section>
})
