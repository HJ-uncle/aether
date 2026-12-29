import { useEffect, useRef, type HTMLAttributes, type JSX, type KeyboardEvent } from 'react'
import { useT } from '@renderer/core/i18n'
import {
  resolveConversationSearchCaseSensitive,
  type ConversationSearchCaseMode,
  type ConversationSearchMatchMode
} from '@renderer/core/engine/conversation-search-contract'
import { Icon } from '@renderer/ui/icons'
import './conversation-find.css'

export interface ConversationFindBarProps extends Omit<HTMLAttributes<HTMLDivElement>, 'onChange'> {
  query: string
  matchMode: ConversationSearchMatchMode
  caseMode: ConversationSearchCaseMode
  currentIndex: number
  totalCount: number
  truncated?: boolean
  scanningRemote?: boolean
  error?: string | null
  focusRevision: number
  onQueryChange: (value: string) => void
  onCompositionChange: (composing: boolean) => void
  onToggleCaseSensitive: () => void
  onToggleRegex: () => void
  onPrev: () => void
  onNext: () => void
  onClose: () => void
}

export function ConversationFindBar({
  query,
  matchMode,
  caseMode,
  currentIndex,
  totalCount,
  truncated = false,
  scanningRemote = false,
  error = null,
  focusRevision,
  onQueryChange,
  onCompositionChange,
  onToggleCaseSensitive,
  onToggleRegex,
  onPrev,
  onNext,
  onClose,
  className,
  ...rest
}: ConversationFindBarProps): JSX.Element {
  const t = useT()
  const inputRef = useRef<HTMLInputElement>(null)
  const composingRef = useRef(false)

  useEffect(() => {
    const input = inputRef.current
    if (!input) return
    input.focus({ preventScroll: true })
    input.select()
  }, [focusRevision])

  const trimmed = query.trim()
  const caseSensitive = caseMode === 'sensitive'
  const regexEnabled = matchMode === 'regex'
  const effectiveCaseSensitive = resolveConversationSearchCaseSensitive(trimmed, matchMode, caseMode)
  const caseTitle = caseSensitive
    ? t('conversation.core.findBar.caseOnTitle')
    : effectiveCaseSensitive
      ? t('conversation.core.findBar.caseSmartOnTitle')
      : t('conversation.core.findBar.caseSmartOffTitle')

  const hasMatches = totalCount > 0 && !error
  const countLabel = !trimmed
    ? ''
    : error
      ? t('conversation.core.findBar.invalid')
      : totalCount > 0
        ? `${currentIndex + 1}/${totalCount}${truncated ? '+' : ''}${scanningRemote ? '…' : ''}`
        : scanningRemote
          ? t('conversation.core.findBar.scanning')
          : '0/0'

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (composingRef.current || event.nativeEvent.isComposing) return
    if (event.key === 'Enter' || event.key === 'F3') {
      event.preventDefault()
      event.stopPropagation()
      if (!hasMatches) return
      if (event.shiftKey) onPrev()
      else onNext()
    }
  }

  return (
    <div
      {...rest}
      className={['work-conversation-find', className].filter(Boolean).join(' ')}
      role="search"
      aria-label={t('conversation.core.findBar.searchAria')}
      data-find-ignore="true"
    >
      <div className={`work-conversation-find__bar${error ? ' is-invalid' : ''}`}>
        <Icon name="search" size={14} className="work-conversation-find__icon" />
        <input
          ref={inputRef}
          type="search"
          className="work-conversation-find__input"
          value={query}
          placeholder={t('conversation.core.findBar.placeholder')}
          aria-label={t('conversation.core.findBar.inputAria')}
          aria-invalid={Boolean(error)}
          spellCheck={false}
          onChange={event => onQueryChange(event.target.value)}
          onCompositionStart={() => {
            composingRef.current = true
            onCompositionChange(true)
          }}
          onCompositionEnd={() => {
            composingRef.current = false
            onCompositionChange(false)
          }}
          onKeyDown={handleKeyDown}
        />
        <div className="work-conversation-find__toggles" role="group" aria-label={t('conversation.core.findBar.matchOptionsAria')}>
          <button
            type="button"
            className="work-conversation-find__toggle"
            aria-label={t('conversation.core.findBar.caseSensitive')}
            aria-pressed={caseSensitive}
            title={caseTitle}
            onClick={onToggleCaseSensitive}
          >
            Aa
          </button>
          <button
            type="button"
            className="work-conversation-find__toggle"
            aria-label={t('conversation.core.findBar.regex')}
            aria-pressed={regexEnabled}
            title={regexEnabled ? t('conversation.core.findBar.regexOnTitle') : t('conversation.core.findBar.regex')}
            onClick={onToggleRegex}
          >
            .*
          </button>
        </div>
        {countLabel ? (
          <span
            className={`work-conversation-find__count${!hasMatches && !scanningRemote ? ' is-empty' : ''}`}
            role="status"
            aria-live="polite"
          >
            {countLabel}
          </span>
        ) : null}
        <span className="work-conversation-find__sep" aria-hidden="true" />
        <button
          type="button"
          className="work-conversation-find__nav"
          aria-label={t('conversation.core.findBar.prevMatchAria')}
          title={t('conversation.core.findBar.prevMatchTitle')}
          disabled={!hasMatches}
          onClick={onPrev}
        >
          <Icon name="chevron-up" size={14} />
        </button>
        <button
          type="button"
          className="work-conversation-find__nav"
          aria-label={t('conversation.core.findBar.nextMatchAria')}
          title={t('conversation.core.findBar.nextMatchTitle')}
          disabled={!hasMatches}
          onClick={onNext}
        >
          <Icon name="chevron-down" size={14} />
        </button>
        <button
          type="button"
          className="work-conversation-find__close"
          aria-label={t('conversation.core.findBar.closeAria')}
          title={t('conversation.core.findBar.closeTitle')}
          onClick={onClose}
        >
          <Icon name="close" size={14} />
        </button>
      </div>
      {error ? (
        <div className="work-conversation-find__error" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  )
}
