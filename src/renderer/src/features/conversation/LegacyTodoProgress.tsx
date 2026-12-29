import { memo, useEffect, useId, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import type { EngineTodo } from '../../../../shared/ipc'
import { Icon } from '../../ui/icons'
import { useMotionPresence } from '../../ui/MotionPresence'
import { Spinner } from '../../ui/ui-primitives'
import './legacy-progress-panel.css'

const TODO_LABEL_KEYS: Record<EngineTodo['status'], string> = {
  pending: 'conversation.core.todo.status.pending',
  in_progress: 'conversation.core.todo.status.inProgress',
  done: 'conversation.core.todo.status.done',
  cancelled: 'conversation.core.todo.status.cancelled'
}

/** A finished root cannot keep executing a stale plan. Preserve the server's
 * counts, but distinguish unconfirmed work from a live operation. */
export const LegacyTodoProgress = memo(function LegacyTodoProgress({ todos, running }: {
  todos: EngineTodo[]
  running: boolean
}): JSX.Element | null {
  const t = useT()
  const [expanded, setExpanded] = useState(false)
  const presence = useMotionPresence(expanded, { appear: false })
  const sectionRef = useRef<HTMLElement>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const listId = useId()
  useLayoutEffect(() => {
    if (!expanded) return
    const section = sectionRef.current
    const scroller = section?.closest<HTMLElement>('.work-conversation__scroll')
    if (!section || !scroller) return
    const available = Math.floor(section.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12)
    section.style.setProperty('--legacy-todo-drawer-max-h', `${Math.max(96, Math.min(320, available))}px`)
  }, [expanded, todos.length])
  useEffect(() => {
    if (!expanded) return
    const handleOutside = (event: PointerEvent) => {
      const target = event.target
      if (target instanceof Node && sectionRef.current?.contains(target)) return
      setExpanded(false)
    }
    document.addEventListener('pointerdown', handleOutside, true)
    return () => document.removeEventListener('pointerdown', handleOutside, true)
  }, [expanded])
  const done = todos.filter(todo => todo.status === 'done').length
  const cancelled = todos.filter(todo => todo.status === 'cancelled').length
  const current = todos.find(todo => todo.status === 'in_progress')
  const label = (todo: EngineTodo): string => !running && ['pending', 'in_progress'].includes(todo.status)
    ? t('conversation.core.todo.status.unconfirmed') : t(TODO_LABEL_KEYS[todo.status])
  if (!todos.length) return null
  return <section className="work-legacy-progress" aria-label={t('conversation.core.todo.executionFeedback')}>
    <section
      ref={sectionRef}
      className="work-legacy-progress__section work-legacy-progress__section--todos"
      aria-label={t('conversation.core.todo.taskList')}
      onKeyDown={event => {
        if (event.key === 'Escape' && expanded) {
          event.preventDefault()
          event.stopPropagation()
          setExpanded(false)
          toggleRef.current?.focus()
        }
      }}
    >
      <div
        className="work-legacy-progress__drawer"
        {...presence.motionProps}
        hidden={!presence.present}
      >
        <div className="work-legacy-progress__drawer-clip">
          <ol id={listId} className="work-legacy-progress__todos">
            {todos.map(todo => <li key={todo.id} data-todo-id={todo.id} data-status={todo.status} aria-label={`${todo.title} · ${label(todo)}`}>
              <span className={`work-legacy-progress__todo-icon work-legacy-progress__todo-icon--${!running && todo.status === 'in_progress' ? 'pending' : todo.status}`} aria-hidden="true">
                {todo.status === 'in_progress' && running ? <Spinner size={15} variant="pulse" /> : <Icon name={todo.status === 'done' ? 'check' : todo.status === 'cancelled' ? 'close' : 'circle'} size={15} />}
              </span>
              <span className="work-legacy-progress__todo-text">{todo.title}</span>
              {todo.status !== 'done' ? <span className={`work-legacy-progress__todo-status work-legacy-progress__todo-status--${!running && todo.status === 'in_progress' ? 'pending' : todo.status}`}>{label(todo)}</span> : null}
            </li>)}
          </ol>
        </div>
      </div>
      <button ref={toggleRef} type="button" className="work-legacy-progress__todo-toggle" aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded(value => !value)}>
        <span className="work-legacy-progress__title"><Icon name="check-all" size={15} /><span>{t('conversation.core.todo.taskList')}</span></span>
        {!expanded && current ? <span className="work-legacy-progress__current-todo" aria-label={running ? t('conversation.core.todo.currentStep') : t('conversation.core.todo.unconfirmedStep')}>
          <span className={`work-legacy-progress__todo-icon work-legacy-progress__todo-icon--${running ? 'in_progress' : 'pending'}`} aria-hidden="true">
            {running ? <Spinner size={15} variant="pulse" /> : <Icon name="circle" size={15} />}
          </span>
          <span className="work-legacy-progress__current-todo-text" title={current.title}>{running ? current.title : t('conversation.core.todo.currentUnconfirmed', { title: current.title })}</span>
        </span> : null}
        <span className="work-legacy-progress__count" aria-live="polite">{cancelled ? t('conversation.core.todo.legacyCountCancelled', { done, total: todos.length, cancelled }) : t('conversation.core.todo.legacyCount', { done, total: todos.length })}</span>
        <Icon name="chevron-right" size={13} className="work-legacy-progress__changes-chevron" />
      </button>
    </section>
  </section>
})
