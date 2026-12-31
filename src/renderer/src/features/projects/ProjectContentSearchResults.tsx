import { ErrorText } from '@renderer/ui/ErrorText'
import { useLayoutEffect, useMemo, useRef, type JSX } from 'react'
import {
  resolveConversationSearchCaseSensitive,
  sliceHighlightedText,
  type ConversationSearchCaseMode,
  type ConversationSearchHighlightTarget,
  type ConversationSearchHit,
  type ConversationSearchMatchMode,
  type ConversationSearchRoleFilter,
  type ConversationSearchSnippet,
  type ConversationSearchSort,
  type ConversationSearchTimePreset
} from '@renderer/core/engine/conversation-search-contract'
import type { ConversationSearchState } from '@renderer/core/engine/useConversationSearch'
import { formatDateTime, getLocale, useT } from '@renderer/core/i18n'
import { Icon } from '@renderer/ui/icons'
import { Select, type SelectOption } from '@renderer/ui/Select'
import type { MessageRevealTarget } from '../sessions/conversation-fork'
import type { SessionTask } from '../sessions/state'
import { matchTitleFastLane } from './title-fast-lane'

const SHORT_DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit'
}
const MAX_SESSION_FILTER_OPTIONS = 100

function isTimePreset(value: string): value is ConversationSearchTimePreset {
  return value === 'all' || value === '24h' || value === '7d' || value === '30d'
}

function isSortMode(value: string): value is ConversationSearchSort {
  return value === 'recent' || value === 'matches' || value === 'relevance'
}

function buildRevealTarget(
  hit: ConversationSearchHit,
  snippet?: ConversationSearchSnippet,
  highlight?: Omit<ConversationSearchHighlightTarget, 'snippetText'>
): MessageRevealTarget | undefined {
  const messageId = snippet?.messageId ?? hit.messageId
  const turnId = snippet?.turnId ?? hit.turnId
  const runId = snippet?.runId ?? hit.runId
  const role = snippet?.role ?? hit.role
  if (!messageId && !turnId && !runId) return undefined
  const trimmedQuery = highlight?.query.trim()
  return {
    ...(messageId ? { messageId } : {}),
    ...(role ? { role } : {}),
    ...(role === 'assistant' && messageId ? { assistantMessageId: messageId } : {}),
    ...(turnId ? { turnId } : {}),
    ...(runId ? { runId } : {}),
    ...(trimmedQuery
      ? {
          highlight: {
            query: trimmedQuery,
            matchMode: highlight!.matchMode,
            caseMode: highlight!.caseMode,
            ...(snippet?.text ? { snippetText: snippet.text } : {})
          }
        }
      : {})
  }
}

function completenessLabel(
  completeness: ConversationSearchHit['completeness'],
  t: ReturnType<typeof useT>
): string | null {
  if (completeness === 'sqlite_compacted') return t('projects.search.completeness.compacted')
  if (completeness === 'partial_read') return t('projects.search.completeness.partial')
  return null
}

function HighlightedSnippet({ snippet }: { snippet: ConversationSearchSnippet }): JSX.Element {
  const parts = sliceHighlightedText(snippet.text, snippet.matchRanges)
  return <span className="work-content-search__snippet-text">
    {parts.map((part, index) => part.highlighted
      ? <mark key={index} className="work-content-search__mark">{part.text}</mark>
      : <span key={index}>{part.text}</span>)}
  </span>
}

function HighlightedInlineText({
  text,
  ranges
}: {
  text: string
  ranges: ReadonlyArray<readonly [number, number]>
}): JSX.Element {
  const parts = sliceHighlightedText(text, ranges as Array<[number, number]>)
  return <>
    {parts.map((part, index) => part.highlighted
      ? <mark key={index} className="work-content-search__mark">{part.text}</mark>
      : <span key={index}>{part.text}</span>)}
  </>
}

export function ProjectContentSearchResults({
  query,
  scopeLabel,
  scopeTasks = [],
  selectedSessionId = '',
  onSelectSession,
  timePreset = 'all',
  onTimePresetChange,
  sinceMs,
  untilMs,
  roleFilter = 'all',
  onRoleFilterChange,
  sort = 'recent',
  onSortChange,
  onResetFilters,
  matchMode = 'literal',
  caseMode = 'smart',
  ready,
  state,
  tasksById,
  initialScrollTop = 0,
  scrollResetKey,
  onScrollTopChange,
  onOpenTask
}: {
  query: string
  scopeLabel: string
  scopeTasks?: readonly SessionTask[]
  selectedSessionId?: string
  onSelectSession?: (sessionId: string) => void
  timePreset?: ConversationSearchTimePreset
  onTimePresetChange?: (preset: ConversationSearchTimePreset) => void
  sinceMs?: number
  untilMs?: number
  roleFilter?: ConversationSearchRoleFilter
  onRoleFilterChange?: (role: ConversationSearchRoleFilter) => void
  sort?: ConversationSearchSort
  onSortChange?: (sort: ConversationSearchSort) => void
  onResetFilters?: () => void
  matchMode?: ConversationSearchMatchMode
  caseMode?: ConversationSearchCaseMode
  ready: boolean
  state: ConversationSearchState
  tasksById: ReadonlyMap<string, SessionTask>
  initialScrollTop?: number
  scrollResetKey?: string
  onScrollTopChange?: (scrollTop: number) => void
  onOpenTask: (id: string, reveal?: MessageRevealTarget) => void
}): JSX.Element {
  const t = useT()
  const locale = getLocale()
  const scrollRef = useRef<HTMLDivElement>(null)
  const initialScrollAppliedRef = useRef(false)
  const prevResetKeyRef = useRef(scrollResetKey)
  const fastLaneMatches = useMemo(() => {
    if (state.validationError) return []
    return matchTitleFastLane({
      query,
      tasks: scopeTasks,
      contentHits: state.hits,
      selectedSessionId,
      roleFilter,
      matchMode,
      caseMode,
      sinceMs,
      untilMs
    })
  }, [query, scopeTasks, state.hits, state.validationError, selectedSessionId, roleFilter, matchMode, caseMode, sinceMs, untilMs])
  const hasHits = state.hits.length > 0 || fastLaneMatches.length > 0
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (scrollResetKey !== undefined && prevResetKeyRef.current !== scrollResetKey) {
      prevResetKeyRef.current = scrollResetKey
      initialScrollAppliedRef.current = true
      if (el) el.scrollTop = 0
      onScrollTopChange?.(0)
      return
    }
    if (!el || initialScrollAppliedRef.current) return
    initialScrollAppliedRef.current = true
    if (initialScrollTop > 0) el.scrollTop = initialScrollTop
  }, [hasHits, initialScrollTop, scrollResetKey, onScrollTopChange])
  const scanned = state.progress?.scannedSessions ?? state.progress?.scanned ?? 0
  const total = state.progress?.totalSessions ?? state.progress?.total ?? 0
  const progressPercent = total > 0 ? Math.min(100, Math.round((scanned / total) * 100)) : 0
  const showScanningEmpty = state.status === 'scanning' && !hasHits
  const canContinue = state.hasMore && Boolean(state.nextCursor)
  const interrupted = state.status === 'stopped' || (state.status === 'done' && (
    state.timedOut || (!canContinue && (state.hasMore || state.truncated || scanned < total))
  ))
  const complete = state.status === 'done' && !interrupted && !canContinue && state.incompleteSessions === 0
  const showRecovery = interrupted || (state.status === 'done' && !hasHits && !complete)
  const interruption = state.status === 'stopped' ? t('projects.search.notice.stopped')
    : state.timedOut ? t('projects.search.notice.timedOut') : t('projects.search.notice.unfinished')
  const showScanningBanner = state.status === 'scanning' && state.hits.length === 0 && fastLaneMatches.length > 0
  const effectiveCaseSensitive = resolveConversationSearchCaseSensitive(query, matchMode, caseMode)
  const hasActiveFilter = Boolean(selectedSessionId) || timePreset !== 'all' || roleFilter !== 'all'
  const showControls = Boolean(onSelectSession || onTimePresetChange || onRoleFilterChange || onSortChange)

  const timePresetOptions: SelectOption[] = [
    { value: 'all', label: t('projects.search.time.all') },
    { value: '24h', label: t('projects.search.time.24h') },
    { value: '7d', label: t('projects.search.time.7d') },
    { value: '30d', label: t('projects.search.time.30d') }
  ]

  const sortOptions: SelectOption[] = [
    { value: 'recent', label: t('projects.search.sort.recent'), description: t('projects.search.sort.recentDesc') },
    { value: 'matches', label: t('projects.search.sort.matches'), description: t('projects.search.sort.matchesDesc') },
    { value: 'relevance', label: t('projects.search.sort.relevance'), description: t('projects.search.sort.relevanceDesc') }
  ]

  const roleOptions: ReadonlyArray<{ value: ConversationSearchRoleFilter; label: string }> = [
    { value: 'all', label: t('projects.search.role.all') },
    { value: 'user', label: t('projects.search.role.user') },
    { value: 'assistant', label: t('projects.search.role.assistant') }
  ]

  const sessionOptions = useMemo<SelectOption[]>(() => {
    const items: SelectOption[] = [{ value: '', label: t('projects.search.allSessionsCount', { count: scopeTasks.length }) }]
    const capped = scopeTasks.slice(0, MAX_SESSION_FILTER_OPTIONS)
    let includesSelected = !selectedSessionId
    for (const task of capped) {
      if (task.id === selectedSessionId) includesSelected = true
      items.push({
        value: task.id,
        label: task.title || task.id,
        ...(task.updatedAt ? { description: formatDateTime(task.updatedAt, SHORT_DATE_TIME_OPTIONS, locale) } : {})
      })
    }
    if (!includesSelected && selectedSessionId) {
      const selectedTask = scopeTasks.find(task => task.id === selectedSessionId) ?? tasksById.get(selectedSessionId)
      items.push({
        value: selectedSessionId,
        label: selectedTask?.title || selectedSessionId,
        ...(selectedTask?.updatedAt ? { description: formatDateTime(selectedTask.updatedAt, SHORT_DATE_TIME_OPTIONS, locale) } : {})
      })
    }
    return items
  }, [scopeTasks, selectedSessionId, tasksById, t, locale])

  const selectedSessionLabel = selectedSessionId
    ? (tasksById.get(selectedSessionId)?.title || selectedSessionId)
    : t('projects.search.allSessions')

  const modeTags = [
    matchMode === 'regex' ? t('projects.search.mode.regex') : null,
    caseMode === 'sensitive'
      ? t('projects.search.mode.caseSensitive')
      : caseMode === 'smart'
        ? (effectiveCaseSensitive ? t('projects.search.mode.smartCaseSensitive') : t('projects.search.mode.smartCase'))
        : null
  ].filter(Boolean)

  if (!ready) {
    return <section className="work-content-search" aria-label={t('projects.search.resultsAria')}>
      <div className="work-content-search__empty" role="status">
        <Icon name="search" size={28} />
        <strong>{t('projects.search.waitingEngine')}</strong>
        <p>{t('projects.search.waitingEngineDesc', { scope: scopeLabel })}</p>
      </div>
    </section>
  }

  return <section className="work-content-search" aria-label={t('projects.search.resultsAria')}>
    <header className="work-content-search__header">
      <div className="work-content-search__heading">
        <h2>{t('projects.search.heading')}</h2>
        <p className="work-content-search__meta">
          <span>{t('projects.search.meta.scope', { scope: scopeLabel })}</span>
          <span>·</span>
          <span>{t('projects.search.meta.query', { query })}</span>
          {modeTags.length > 0 && <><span>·</span><span>{modeTags.join(' / ')}</span></>}
          {state.hits.length > 0 && <><span>·</span><span>{t('projects.search.meta.hitSessions', { count: state.hits.length })}</span></>}
          {fastLaneMatches.length > 0 && <><span>·</span><span>{t('projects.search.meta.titleFastHits', { count: fastLaneMatches.length })}</span></>}
          {total > 0 && <><span>·</span><span>{t('projects.search.meta.scanned', { scanned, total })}</span></>}
        </p>
      </div>
      {state.status === 'scanning' && <button type="button" className="btn btn--ghost" onClick={state.cancel}>
        {t('projects.search.stopScanning')}
      </button>}
    </header>

    {showControls && <div className="work-content-search__toolbar" role="toolbar" aria-label={t('projects.search.toolbarAria')}>
      <div className="work-content-search__filters">
        {onSelectSession && scopeTasks.length > 0 && (
          <Select
            ariaLabel={t('projects.search.filterBySession')}
            title={t('projects.search.filterBySession')}
            value={selectedSessionId}
            triggerLabel={selectedSessionLabel}
            options={sessionOptions}
            onChange={onSelectSession}
            width={240}
            className="work-content-search__select work-content-search__select--session"
          />
        )}
        {onTimePresetChange && (
          <Select
            ariaLabel={t('projects.search.filterByTime')}
            title={t('projects.search.filterByTime')}
            value={timePreset}
            options={timePresetOptions}
            onChange={value => { if (isTimePreset(value)) onTimePresetChange(value) }}
            width={140}
            className="work-content-search__select"
          />
        )}
        {onRoleFilterChange && (
          <div className="work-content-search__role-group" role="group" aria-label={t('projects.search.filterByRole')}>
            {roleOptions.map(option => (
              <button
                key={option.value}
                type="button"
                aria-pressed={roleFilter === option.value}
                onClick={() => onRoleFilterChange(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
        )}
        {hasActiveFilter && onResetFilters && (
          <button type="button" className="work-content-search__reset" onClick={onResetFilters}>
            {t('projects.search.resetFilters')}
          </button>
        )}
      </div>
      {onSortChange && (
        <Select
          ariaLabel={t('projects.search.sortResults')}
          title={t('projects.search.sortResults')}
          value={sort}
          options={sortOptions}
          onChange={value => { if (isSortMode(value)) onSortChange(value) }}
          width={210}
          align="end"
          className="work-content-search__select work-content-search__sort"
        />
      )}
    </div>}

    {((canContinue && !showRecovery) || state.incompleteSessions > 0) && <div className="work-content-search__notice" role="status">
      <Icon name="info" size={14} />
      <span>
        {t('projects.search.notice.summary', {
          details: [
            canContinue && !showRecovery && t('projects.search.notice.truncated'),
            state.incompleteSessions > 0 && t('projects.search.notice.incomplete', { count: state.incompleteSessions })
          ].filter(Boolean).join(t('projects.search.notice.separator'))
        })}
      </span>
    </div>}

    {state.status === 'error' && state.error && <div className="work-content-search__empty" role="alert">
      <Icon name="warning" size={28} />
      <strong>{state.validationError ? t('projects.search.error.invalidRegex') : t('projects.search.error.failed')}</strong>
      <p><ErrorText message={state.error} /></p>
      {!state.validationError && <button type="button" className="btn btn--ghost" onClick={state.retry}>{t('projects.search.retry')}</button>}
    </div>}

    {showScanningEmpty && <div className="work-content-search__scanning" role="status">
      <Icon name="search" size={28} />
      <strong>{t('projects.search.scanning')}</strong>
      <p>{t('projects.search.scanningScope', { scope: scopeLabel })}</p>
      <div className="work-content-search__progress-bar" aria-hidden="true">
        <div className="work-content-search__progress-fill" style={{ width: `${progressPercent}%` }} />
      </div>
      <span className="work-content-search__progress-text">
        {total > 0 ? t('projects.search.scannedSessions', { scanned, total }) : t('projects.search.preparingSessions')}
      </span>
    </div>}

    {showRecovery && <div className={hasHits ? 'work-content-search__notice' : 'work-content-search__empty'} role="status">
      <Icon name="info" size={hasHits ? 14 : 28} />
      <strong>{interruption}</strong>
      <button type="button" className="btn btn--ghost" onClick={canContinue ? state.loadMore : state.retry}>
        {canContinue ? t('projects.search.loadMore') : t('projects.search.retry')}
      </button>
    </div>}

    {complete && !hasHits && <div className="work-content-search__empty" role="status">
      <Icon name="search" size={28} />
      <strong>{t('projects.search.emptyTitle')}</strong>
      <p>
        {hasActiveFilter
          ? t('projects.search.emptyFiltered', { scope: scopeLabel, query })
          : t('projects.search.emptyUnfiltered', { scope: scopeLabel, query })}
      </p>
      {hasActiveFilter && onResetFilters && (
        <button type="button" className="btn btn--ghost" onClick={onResetFilters}>{t('projects.search.resetFilters')}</button>
      )}
    </div>}

    {hasHits && <div ref={scrollRef} className="work-content-search__scroll"
      onScroll={onScrollTopChange ? event => onScrollTopChange(event.currentTarget.scrollTop) : undefined}>
      {showScanningBanner && <div className="work-content-search__fast-status" role="status">
        <Icon name="search" size={14} />
        <span>
          {total > 0
            ? t('projects.search.continuingScanProgress', { scanned, total })
            : t('projects.search.continuingScan')}
        </span>
      </div>}
      {fastLaneMatches.length > 0 && <div className="work-content-search__fast-lane" aria-label={t('projects.search.fastLane.aria')}>
        <div className="work-content-search__fast-lane-head">
          <span>{t('projects.search.fastLane.heading')}</span>
          <span>{t('projects.search.fastLane.sessionCount', { count: fastLaneMatches.length })}</span>
        </div>
        <ul className="work-content-search__fast-lane-list">
          {fastLaneMatches.map(item => (
            <li key={item.task.id}>
              <button
                type="button"
                className="work-content-search__fast-lane-item"
                onClick={() => onOpenTask(item.task.id)}
              >
                <Icon name="chat" size={14} />
                <span className="work-content-search__fast-lane-title">
                  {item.matchedField === 'title'
                    ? <HighlightedInlineText text={item.task.title || item.task.id} ranges={item.matchRanges} />
                    : (item.task.title || item.task.id)}
                </span>
                {item.matchedField === 'path' && item.task.workspacePath && (
                  <span className="work-content-search__fast-lane-path" title={item.task.workspacePath}>
                    <HighlightedInlineText text={item.task.workspacePath} ranges={item.matchRanges} />
                  </span>
                )}
                <span className="work-content-search__badge">
                  {item.matchedField === 'title' ? t('projects.search.fastLane.titleHit') : t('projects.search.fastLane.pathHit')}
                </span>
                {item.task.updatedAt ? <time dateTime={new Date(item.task.updatedAt).toISOString()}>{formatDateTime(item.task.updatedAt, SHORT_DATE_TIME_OPTIONS, locale)}</time> : null}
              </button>
            </li>
          ))}
        </ul>
      </div>}
      {complete && state.hits.length === 0 && fastLaneMatches.length > 0 && (
        <p className="work-content-search__fast-lane-note" role="status">
          {t('projects.search.fastLane.onlyNote', { query })}
        </p>
      )}
      {state.hits.length > 0 && <ul className="work-content-search__list">
        {state.hits.map((hit, hitIndex) => {
          const task = tasksById.get(hit.sessionId)
          const title = task?.title || hit.sessionTitle || hit.sessionId
          const matchCount = hit.totalMatches ?? hit.snippets.length
          const badge = completenessLabel(hit.completeness, t)
          const firstSnippet = hit.snippets[0]
          const matchedAt = hit.latestMatchedAt ?? firstSnippet?.createdAt ?? task?.updatedAt ?? hit.timestamp
          return <li key={`${hit.sessionId}:${hitIndex}`} className="work-content-search__group">
            <button type="button" className="work-content-search__group-header"
              onClick={() => onOpenTask(hit.sessionId, buildRevealTarget(hit, firstSnippet, { query, matchMode, caseMode }))}>
              <Icon name="chat" size={15} />
              <span className="work-content-search__group-title">{title}</span>
              {badge && <span className="work-content-search__badge">{badge}</span>}
              <span className="work-content-search__count">
                {hit.moreHitsInSession
                  ? t('projects.search.matchCountMore', { count: matchCount })
                  : t('projects.search.matchCount', { count: matchCount })}
              </span>
              {matchedAt ? <time dateTime={new Date(matchedAt).toISOString()}>{formatDateTime(matchedAt, SHORT_DATE_TIME_OPTIONS, locale)}</time> : null}
            </button>
            <ul className="work-content-search__snippets">
              {hit.snippets.map((snippet, snippetIndex) => {
                const role = snippet.role ?? hit.role ?? 'assistant'
                return <li key={`${snippet.messageId ?? snippetIndex}`}>
                  <button type="button" className="work-content-search__snippet"
                    onClick={() => onOpenTask(hit.sessionId, buildRevealTarget(hit, snippet, { query, matchMode, caseMode }))}>
                    <span className="work-content-search__role" data-role={role}>
                      {role === 'user' ? t('projects.search.role.user') : t('projects.search.role.assistant')}
                    </span>
                    <HighlightedSnippet snippet={snippet} />
                  </button>
                </li>
              })}
            </ul>
          </li>
        })}
      </ul>}
      {canContinue && !showRecovery && <button type="button" className="work-project-detail__more"
        disabled={state.status === 'scanning'} onClick={state.loadMore}>
        {state.status === 'scanning' ? t('projects.search.loadingMore') : t('projects.search.loadMore')}
      </button>}
    </div>}
  </section>
}
