import { GoalRecords, type ActivityScope } from './GoalRecords'
import { memo, useState, useMemo, type JSX } from 'react'
import { t, useT } from '@renderer/core/i18n'
import { useMotionPresence } from '@renderer/ui/MotionPresence'
import { MOTION_COLLAPSE_EXIT_MS } from '@renderer/ui/motion'
import type { EngineTodo } from '@shared/ipc'
import './progress-panel.css'

const LABEL_KEYS = {
  pending: 'conversation.core.todo.status.pending',
  in_progress: 'conversation.core.todo.status.inProgress',
  waiting: 'conversation.core.todo.status.waiting',
  done: 'conversation.core.todo.status.done',
  cancelled: 'conversation.core.todo.status.cancelled',
  unconfirmed: 'conversation.core.todo.status.unconfirmed'
} as const

function groupPlan(todos: EngineTodo[]): { roots: EngineTodo[]; children: Map<string, EngineTodo[]> } {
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

function displayStatus({ status }: EngineTodo, running: boolean, paused = false): Status {
  if (!running && (status === 'pending' || status === 'in_progress')) return 'unconfirmed'
  if (paused && status === 'in_progress') return 'waiting'
  return status
}

type Status = keyof typeof LABEL_KEYS

export function StatusIcon({ status }: { status: Status }): JSX.Element {
  return <span className="work-plan__icon" aria-hidden="true" data-kind={status}>
    <svg viewBox="0 0 24 24" className={`work-plan__glyph${status === 'in_progress' ? ' work-plan__active' : ''}`}
      fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      {status === 'done' ? <><circle cx="12" cy="12" r="9" /><path d="m8 12 3 3 5-6" /></>
        : status === 'in_progress' ? <><circle cx="12" cy="12" r="8.7" opacity=".26" /><path d="M12 3.3a8.7 8.7 0 0 1 8.1 11.8" strokeWidth="2.4" /></>
        : status === 'waiting' ? <><circle cx="12" cy="12" r="8.7" /><path d="M9.5 9.2v5.6M14.5 9.2v5.6" strokeWidth="2" /></>
        : status === 'cancelled' ? <path d="M6 6l12 12m0-12L6 18" />
        : <circle cx="12" cy="12" r="8.9" strokeWidth="1.6" opacity=".83" />}
    </svg>
  </span>
}

function Arrow({ size }: { size: number }): JSX.Element {
  return <svg className="work-plan__arrow" aria-hidden="true" viewBox="0 0 24 24" width={size} height={size}
    fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="m9 5 7 7-7 7" /></svg>
}

// Prefer the author's human-readable update. Don't turn a raw tool invocation,
// a request to wait or a noun into a made-up progress report.
function rowText(todo: EngineTodo, status: Status): string {
  const title = todo.title.trim()
  const note = (status === 'done' ? todo.resultText : status === 'in_progress' ? todo.progressText : '')?.trim()
  const technical = /\b(?:wait_commands?|command_output|execute_cmd|read_file|write_file|plan_update|subagent_\w+)\b/i
  if (note && !technical.test(note) && note.length <= 90 && !note.includes('\n')) return note
  if (status !== 'in_progress') return technical.test(title) ? t(LABEL_KEYS[status]) : title
  if (technical.test(title)) return t('conversation.core.todo.working')
  if (/^(?:制作|生成|整理|挑选|检查|核对|处理|准备|汇总|分析|查找|调整|设计|绘制|编写|保存|导出|给.+配|为.+制作)/u.test(title)) {
    return t('conversation.core.todo.doing', { title })
  }
  return title
}

// Count an active goal and its steps once. A step can start before its parent updates.
export function currentPlanProgress(todos: EngineTodo[]): string | undefined {
  const { roots, children } = groupPlan(todos)
  let first: EngineTodo | undefined
  let count = 0
  for (const root of roots) {
    const step = children.get(root.id)?.find(item => item.status === 'in_progress')
    if (!step && root.status !== 'in_progress') continue
    first ??= root.status === 'in_progress' && root.progressText?.trim() ? root : step ?? root
    count++
  }
  if (!first) return undefined
  const title = rowText(first, 'in_progress')
  return count > 1 ? t('conversation.core.todo.parallel', { count, title }) : title
}

function Notes({ todo }: { todo: EngineTodo }): JSX.Element {
  const translate = useT()
  const description = todo.description?.trim()
  return <>
    {description && description !== todo.title ? <div>{description}</div> : null}
    {todo.progressText?.trim() && <div>{translate('conversation.core.todo.progressLabel', { text: todo.progressText })}</div>}
    {todo.resultText?.trim() && <div>{translate('conversation.core.todo.resultLabel', { text: todo.resultText })}</div>}
  </>
}

const PlanRow = memo(function PlanRow({ todo, layout, paused, steps, running, scope }: {
  scope?: ActivityScope
  todo: EngineTodo
  layout: 'single' | 'track' | 'collect'
  paused: boolean
  steps?: EngineTodo[]
  running: boolean
}) {
  const translate = useT()
  const [open, setOpen] = useState(false)
  // Stop reads on close, but keep the measured record rows until the drawer has folded.
  const { present } = useMotionPresence(open, { exitMs: MOTION_COLLAPSE_EXIT_MS })
  const animate = running && !paused
  const status = displayStatus(todo, running, paused)
  const goalIds = useMemo(() => new Set([todo.id, ...(steps ?? []).map(step => step.id)]), [todo.id, steps])
  const title = rowText(todo, status)
  const state = translate(LABEL_KEYS[status])
  const Row = layout === 'single' ? 'div' : 'li'
  const next = layout === 'track' && status === 'pending'
  const singleAction = layout === 'single' ? translate(open ? 'conversation.core.todo.hideDetails' : 'conversation.core.todo.showDetails') : undefined
  return <Row className="work-plan__row" data-todo-id={todo.id} data-status={status} data-spin={animate && status === 'in_progress' || undefined}>
    <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary aria-label={[title !== todo.title && todo.title, title, state, singleAction].filter(Boolean).join(' · ')}
        onClick={event => {
          event.preventDefault()
          setOpen(value => !value)
        }}>
        <StatusIcon status={status} />
        {next && <span className="work-plan__next">{translate('conversation.core.todo.upNext')}</span>}
        <span className={title !== todo.title ? 'work-plan__copy work-plan__preview' : 'work-plan__copy'}>{title}</span>
        {(status === 'unconfirmed' || status === 'cancelled' || status === 'waiting') && <span className="work-plan__state">{state}</span>}
        {singleAction ? <span className="work-plan__more">{singleAction}<Arrow size={14} /></span>
          : <Arrow size={layout === 'collect' || status === 'done' ? 13 : 14} />}
      </summary>
      <div className="work-plan__detail" inert={!open || undefined} aria-hidden={!open || undefined}>
        {title !== todo.title && <div>{todo.title}</div>}
        <Notes todo={todo} />
        {steps?.length ? <ol className="work-plan__steps" aria-label={translate('conversation.core.todo.stepsAria', { title: todo.title })}>
          {steps.map(step => {
            const state = displayStatus(step, running, paused)
            return <li key={step.id} data-status={state} data-todo-id={step.id} data-spin={animate && open && state === 'in_progress' || undefined}>
              <StatusIcon status={state} />
              <div><div className="work-plan__step-title">{step.title}</div><Notes todo={step} /></div>
              <span className="work-plan__state">{translate(LABEL_KEYS[state])}</span>
            </li>
          })}
        </ol> : null}
        {present && scope && <GoalRecords key={scope.sessionId + ':' + scope.runId} open={open} running={running} scope={scope} ids={goalIds} />}
        <div className="work-plan__empty">{state}</div>
      </div>
    </details>
  </Row>
})

export const TodoProgress = memo(function TodoProgress({ todos, running, scope, paused = false }: {
  paused?: boolean
  scope?: ActivityScope
  todos: EngineTodo[]
  running: boolean
}): JSX.Element | null {
  const translate = useT()
  const { roots, children } = useMemo(() => groupPlan(todos), [todos])
  const [showDone, setShowDone] = useState(false)
  const [showNext, setShowNext] = useState(false)
  if (!roots.length) return null

  const layout = roots.length === 1 ? 'single' : running && roots.length >= 5 ? 'collect' : 'track'
  const row = (todo: EngineTodo): JSX.Element => <PlanRow key={todo.id} todo={todo} layout={layout} paused={paused}
    steps={children.get(todo.id)} running={running} scope={scope} />
  let content: JSX.Element
  if (layout === 'single') {
    content = row(roots[0])
  } else if (layout === 'track') {
    content = <ol className="work-progress-panel__todos">{roots.map(row)}</ol>
  } else {
    // Keep simultaneous tasks visible. Never bury a cancelled item or active
    // child in a collapsed group, even during a partial plan update.
    const done: EngineTodo[] = [], current: EngineTodo[] = [], next: EngineTodo[] = []
    for (const todo of roots) {
      const activeChild = children.get(todo.id)?.some(step => step.status === 'in_progress')
      if (!activeChild && todo.status === 'done') done.push(todo)
      else if (!activeChild && todo.status === 'pending') next.push(todo)
      else current.push(todo)
    }
    const group = (status: 'done' | 'pending', items: EngineTodo[], expanded: boolean, toggle: () => void): JSX.Element => (
      <div className="work-plan__group" data-group={status}>
        <button type="button" aria-expanded={expanded} onClick={toggle}>
          <StatusIcon status={status} />
          {translate(status === 'done' ? 'conversation.core.todo.finishedGroup' : 'conversation.core.todo.nextGroup', { count: items.length })}
          <Arrow size={13} />
        </button>
        {expanded && <ol className="work-progress-panel__todos">{items.map(row)}</ol>}
      </div>
    )
    content = <>
      {done.length > 0 && group('done', done, showDone, () => setShowDone(value => !value))}
      {current.length > 0 && <ul className="work-progress-panel__todos work-plan__bundle">{current.map(row)}</ul>}
      {next.length > 0 && group('pending', next, showNext, () => setShowNext(value => !value))}
    </>
  }
  return <section className={`work-progress-panel work-plan--${layout}`} aria-label={translate('conversation.core.todo.taskList')}>
    {content}
  </section>
})
