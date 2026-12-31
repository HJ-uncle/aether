import { useId, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import type { PendingInteraction } from '@renderer/core/engine/pending'
import { useT } from '@renderer/core/i18n'
import { Icon } from '@renderer/ui/icons'
import type { ChatFileContext } from '../conversation/shared/chat-link'
import { QuestionPicture, questionOption, type QuestionOption } from './QuestionPicture'
import { usePendingCardBodySpace } from './usePendingCardBodySpace'
import './question-card.css'

interface Props {
  pending: PendingInteraction
  values: string[][]
  freeText: string[]
  blocked: boolean
  submitting: boolean
  onSelect: (index: number, value: string, checked: boolean) => void
  onText: (index: number, value: string) => void
  onDecline?: () => void
  onCancel?: () => void
  onSkip?: () => void
  allowIncomplete?: boolean
  docked?: boolean
  hideFooter?: boolean
  taskMode?: boolean
  imageContext?: ChatFileContext
}

/** The request keeps its answers in WorkPending so navigating questions never submits or loses a draft. */
export function QuestionCard({
  pending,
  values,
  freeText,
  blocked,
  submitting,
  onSelect,
  onText,
  onDecline,
  onCancel,
  onSkip,
  allowIncomplete = false,
  docked = false,
  hideFooter = false,
  taskMode = false,
  imageContext
}: Props): JSX.Element {
  const t = useT()
  const [active, setActive] = useState(0)
  const [pendingAction, setPendingAction] = useState<'submit' | 'decline' | 'skip' | 'cancel' | null>(null)
  const [wasSubmitting, setWasSubmitting] = useState(submitting)
  if (wasSubmitting !== submitting) {
    setWasSubmitting(submitting)
    if (wasSubmitting && !submitting) setPendingAction(null)
  }
  const activeAction = submitting ? (pendingAction ?? 'submit') : null
  const body = useRef<HTMLDivElement>(null)
  const question = useRef<HTMLLegendElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const focusNext = useRef(false)
  usePendingCardBodySpace(body, active)
  const freeTextValue = freeText[active] ?? ''
  useLayoutEffect(() => {
    const element = input.current
    if (!element || !docked) return
    let previousWidth = 0
    const resize = (): void => {
      element.style.height = '0px'
      const style = getComputedStyle(element)
      const border = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth)
      const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
      const minHeight = parseFloat(style.minHeight)
      const maxHeight = parseFloat(style.lineHeight) * 4 + padding + border
      // Let longer answers grow to four readable lines; keep the first line compact.
      element.style.height = `${Math.min(maxHeight, Math.max(minHeight, element.scrollHeight + border))}px`
    }
    resize()
    const observer = new ResizeObserver(([entry]) => {
      // Reflow wrapped answers when the panel width changes, without reacting to
      // the height updates made here.
      if (entry.contentRect.width === previousWidth) return
      previousWidth = entry.contentRect.width
      resize()
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [active, docked, freeTextValue])
  useLayoutEffect(() => {
    if (!focusNext.current) return
    focusNext.current = false
    question.current?.focus({ preventScroll: true })
  }, [active])
  const id = useId()
  const group = pending.groups[active]
  const options = useMemo<QuestionOption[]>(() => taskMode
    ? group?.options.map(option => questionOption(option, imageContext?.sessionId)) ?? []
    : group?.options ?? [], [taskMode, group, imageContext?.sessionId])
  const hasPictures = options.some(option => option.picture)
  const subtitleAt = taskMode ? group?.question.indexOf('\n') ?? -1 : -1
  const compactPills =
    docked && !hasPictures
    && Boolean(group?.options.length)
    && group.options.length <= 6
    && group.options.every((option) => option.label.length <= 24 && (option.description?.length ?? 0) <= 36)
  const answered = pending.groups.map((_, index) =>
    Boolean(values[index]?.length || freeText[index]?.trim())
  )
  const count = answered.filter(Boolean).length
  const selectQuestion = (index: number): void => {
    if (index === active) return
    setActive(index)
    if (body.current) body.current.scrollTop = 0
  }
  return (
    <div className={`work-question${docked ? ' work-question--docked' : ''}${taskMode ? ' work-question--task' : ''}`}>
      {!docked ? (
        <header className="work-question__header">
          <Icon name="chat-outline" size={16} />
          <h3>{t('interactions.question.header')}</h3>
        </header>
      ) : null}
      {pending.groups.length > 1 ? (
        <div className="work-question__navigation" role="group" aria-label={t('interactions.question.navAria')}>
          <div className="work-permission__segments">
            {pending.groups.map((item, index) => (
              <button
                type="button"
                key={index}
                aria-label={item.tab || t('interactions.question.tabDefault', { index: index + 1 })}
                aria-pressed={active === index}
                aria-controls={`${id}-question`}
                className={active === index ? 'is-selected' : ''}
                onClick={() => selectQuestion(index)}
              >
                {item.tab || t('interactions.question.tabDefault', { index: index + 1 })}
                {answered[index] ? <Icon name="check" size={12} /> : null}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      {group ? (
        <fieldset id={`${id}-question`} disabled={blocked} className="work-question__fieldset">
          <legend ref={question} tabIndex={-1}>
            {subtitleAt > 0 ? <>
              {group.question.slice(0, subtitleAt).trimEnd()}
              <span className="work-question__subtitle">{group.question.slice(subtitleAt + 1).trim()}</span>
            </> : group.question}
          </legend>
          {group.options.length && (!docked || group.multiSelect || hasPictures && subtitleAt < 1) ? (
            <p className="work-question__hint">
              {docked && group.multiSelect
                ? t('interactions.question.hintMulti')
                : group.multiSelect
                  ? group.allowInput
                    ? t('interactions.question.hintMultiWithInput')
                    : t('interactions.question.hintMulti')
                  : group.allowInput
                    ? t('interactions.question.hintSingleWithInput')
                    : t('interactions.question.hintSingle')}
            </p>
          ) : null}
          <div className="work-question__body" ref={body}>
            {group.options.length ? (
              <div className={`work-question__options${compactPills ? ' work-question__options--pills' : ''}${hasPictures ? ' work-question__options--pictures' : ''}`}>
                {options.map((option) => (
                  <label
                    className={`work-question__option${values[active]?.includes(option.value) ? ' is-selected' : ''}`}
                    key={option.value}
                  >
                    {option.picture ? <QuestionPicture picture={option.picture} context={imageContext} /> : null}
                    <input
                      type={group.multiSelect ? 'checkbox' : 'radio'}
                      name={`${pending.toolCallId}-${active}`}
                      checked={values[active]?.includes(option.value) ?? false}
                      onChange={(event) => onSelect(active, option.value, event.target.checked)}
                    />
                    <span className="work-question__option-copy">
                      <strong>
                        {option.label}
                        {option.picture && !group.multiSelect ? (
                          <Icon name={values[active]?.includes(option.value) ? 'check' : 'chevron-right'} size={15} />
                        ) : null}
                      </strong>
                      {option.description ? <small>{option.description}</small> : null}
                    </span>
                  </label>
                ))}
              </div>
            ) : null}
            {group.allowInput ? (
              <label className="work-question__input">
                {!docked ? (
                  <span>
                    {group.options.length ? t('interactions.question.additionalNotes') : t('interactions.question.yourAnswer')}
                    {group.options.length ? <small>{t('interactions.question.optional')}</small> : null}
                  </span>
                ) : null}
                <textarea
                  ref={input}
                  className="ui-input"
                  rows={docked ? 1 : 2}
                  aria-label={t('interactions.question.additionalAnswerAria', { question: group.question })}
                  placeholder={
                    docked
                      ? group.options.length
                        ? t('interactions.question.placeholderOptional')
                        : t('interactions.question.placeholderAnswer')
                      : t('interactions.question.placeholderThoughts')
                  }
                  value={freeTextValue}
                  onChange={(event) => onText(active, event.target.value)}
                />
              </label>
            ) : null}
          </div>
        </fieldset>
      ) : null}
      {!hideFooter ? (
      <footer className="work-question__footer">
        <span className="work-question__progress">
          {pending.groups.length > 1
            ? t('interactions.question.answeredProgress', { count, total: pending.groups.length })
            : group?.multiSelect && values[active]?.length
              ? t('interactions.question.selectedCount', { count: values[active].length })
              : ''}
        </span>
        <div className="work-permission__decisions">
          {onCancel ? (
            <button
              className="btn"
              type="button"
              data-pending-action={activeAction === 'cancel' ? 'true' : undefined}
              disabled={submitting}
              onClick={() => {
                setPendingAction('cancel')
                onCancel()
              }}
            >
              {t('interactions.question.cancel')}
            </button>
          ) : null}
          {onDecline ? (
            <button
              className="btn"
              type="button"
              data-pending-action={activeAction === 'decline' ? 'true' : undefined}
              disabled={blocked}
              onClick={() => {
                setPendingAction('decline')
                onDecline()
              }}
            >
              {t('interactions.question.decline')}
            </button>
          ) : null}
          {onSkip ? (
            <button
              className="btn"
              type="button"
              data-pending-action={activeAction === 'skip' ? 'true' : undefined}
              disabled={blocked}
              onClick={() => {
                setPendingAction('skip')
                onSkip()
              }}
            >
              {t('interactions.question.skip')}
            </button>
          ) : null}
          {active > 0 ? (
            <button
              className="btn"
              type="button"
              disabled={submitting}
              onClick={() => {
                focusNext.current = true
                selectQuestion(active - 1)
              }}
            >
              {t('interactions.question.previous')}
            </button>
          ) : null}
          {active < pending.groups.length - 1 ? (
            <button
              className="btn work-question__next"
              type="button"
              disabled={submitting}
              onClick={() => {
                focusNext.current = true
                selectQuestion(active + 1)
              }}
            >
              {t('interactions.question.next')}
            </button>
          ) : null}
          <button
            className="btn btn--primary"
            type="submit"
            data-pending-action={activeAction === 'submit' ? 'true' : undefined}
            disabled={blocked || (!allowIncomplete && count !== pending.groups.length)}
            onClick={() => setPendingAction('submit')}
          >
            {activeAction === 'submit' ? t('interactions.question.submitting') : t('interactions.question.submit')}
          </button>
        </div>
      </footer>
      ) : null}
    </div>
  )
}
