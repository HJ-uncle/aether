import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent
} from 'react'
import { createPortal } from 'react-dom'
import type { SearchHit } from '@shared/ipc'
import { Icon } from '@renderer/ui/icons'
import { ErrorText } from '@renderer/ui/ErrorText'
import { FileGlyph } from '@renderer/features/explorer/FileGlyph'
import { MotionPresence, useMotionPresence } from '@renderer/ui/MotionPresence'
import { OverlayScope, useOverlay } from '@renderer/ui/overlay'
import { openAppSettings } from '@renderer/features/settings/app-settings-navigation'
import { useT } from '@renderer/core/i18n'
import {
  clearSearch,
  closeReplacePreview,
  confirmReplacePreview,
  moveSelection,
  navigateHistory,
  openReplacePreview,
  patchSearch,
  runSearch,
  scheduleSearch,
  selectHit,
  setAllCollapsed,
  toggleCollapse,
  type SearchState
} from './search-store'
import {
  compileHighlightRegExp,
  computeSearchResultWindow,
  computeSearchRowRevealDelta,
  flattenSearchResults,
  SEARCH_RESULT_DEFAULT_VIEWPORT,
  SEARCH_RESULT_ROW_HEIGHT,
  splitHighlightSegments,
  type SearchFileGroup
} from './search-result-virtual'

// 两种搜索宿主都可能将成功计数与后续错误合并。计数不是诊断，不能被当成 HTTP 状态码。
function ReplaceResult({ message }: { message: string }): JSX.Element {
  const t = useT()
  const esc = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const body = esc(t('search.replace.summary', { count: '__N__', files: '__N__' })).replace(/__N__/g, '\\d+')
  const sep = t('search.replace.summarySeparator')
  const summary = new RegExp(`^${body}(?=${esc(sep)}|$)`).exec(message)?.[0]
  const error = summary ? message.slice(summary.length).replace(new RegExp(`^${esc(sep)}`), '') : message
  return <>
    {summary && <span className="search-view__replace-note">{summary}</span>}
    {error && <div className="search-view__error"><ErrorText message={error} fallback={t('search.replace.incompleteFallback')} /></div>}
  </>
}

function findScrollParent(element: HTMLElement): HTMLElement | null {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(parent).overflowY)) return parent
  }
  return element.parentElement
}

export type SearchPanelSnapshot = SearchState & { optionsKey: string }

/** A host owns scope, state and navigation; the shared panel owns only the UI. */
export interface SearchPanelActions {
  cancelSearch?: () => void
  clearSearch: typeof clearSearch
  closeReplacePreview: typeof closeReplacePreview
  confirmReplacePreview: typeof confirmReplacePreview
  moveSelection: typeof moveSelection
  navigateHistory: typeof navigateHistory
  openReplacePreview: typeof openReplacePreview
  patchSearch: typeof patchSearch
  runSearch: typeof runSearch
  scheduleSearch: typeof scheduleSearch
  selectHit: typeof selectHit
  setAllCollapsed: typeof setAllCollapsed
  toggleCollapse: typeof toggleCollapse
}

export interface SearchPanelProps {
  root: string | null
  search: SearchPanelSnapshot
  actions: SearchPanelActions
  active?: boolean
  embedded?: boolean
}

export function SearchPanel({ root, search, actions, active = true, embedded = false }: SearchPanelProps): JSX.Element {
  const t = useT()
  const {
    clearSearch, closeReplacePreview, confirmReplacePreview, moveSelection, navigateHistory,
    openReplacePreview, patchSearch, runSearch, scheduleSearch, selectHit, setAllCollapsed, toggleCollapse
  } = actions

  const inputRef = useRef<HTMLInputElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const previewMotion = useMotionPresence(search.previewVisible)
  const previewOverlay = useOverlay({ open: search.previewVisible, present: previewMotion.present, modal: true,
    panelRef: previewRef, onClose: closeReplacePreview, initialFocus: false })
  const lastFocusSeq = useRef(0)

  useEffect(() => {
    if (!search.previewVisible) return
    cancelRef.current?.focus()
  }, [search.previewVisible])

  // 打开视图即聚焦输入框；Ctrl+Shift+F 重复触发时夺回焦点
  useEffect(() => {
    if (!active) return
    if (search.focusSeq !== lastFocusSeq.current) {
      lastFocusSeq.current = search.focusSeq
    }
    const timer = setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 0)
    return () => clearTimeout(timer)
  }, [active, search.focusSeq])

  // 输入或任一选项变化 → 防抖重搜
  useEffect(() => {
    if (active) scheduleSearch(root)
  }, [active, root, search.optionsKey, scheduleSearch])

  const groups = useMemo<SearchFileGroup[]>(() => {
    // Results from a previous query must not be selectable while their new
    // scope/options are being searched.
    if (search.searching) return []
    const byPath = new Map<string, SearchHit[]>()
    for (const hit of search.hits) {
      const list = byPath.get(hit.path)
      if (list) list.push(hit)
      else byPath.set(hit.path, [hit])
    }
    return [...byPath.entries()].map(([path, hits]) => ({ path, hits }))
  }, [search.hits, search.searching])

  const allPaths = useMemo(() => groups.map((group) => group.path), [groups])
  const allCollapsed = allPaths.length > 0 && allPaths.every((path) => search.collapsed[path])

  const flatRows = useMemo(
    () => flattenSearchResults(groups, search.collapsed),
    [groups, search.collapsed]
  )

  const trimmedQuery = search.query.trim()
  const highlightRegex = useMemo(
    () =>
      compileHighlightRegExp(trimmedQuery, {
        caseSensitive: search.caseSensitive,
        wholeWord: search.wholeWord,
        useRegex: search.useRegex
      }),
    [trimmedQuery, search.caseSensitive, search.wholeWord, search.useRegex]
  )

  const resultsRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [viewport, setViewport] = useState({ top: 0, height: SEARCH_RESULT_DEFAULT_VIEWPORT })

  const rowWindow = useMemo(
    () => computeSearchResultWindow(flatRows.length, viewport.top, viewport.height, SEARCH_RESULT_ROW_HEIGHT),
    [flatRows.length, viewport.top, viewport.height]
  )
  const visibleRows = useMemo(
    () => (rowWindow.virtual ? flatRows.slice(rowWindow.start, rowWindow.end) : flatRows),
    [flatRows, rowWindow.virtual, rowWindow.start, rowWindow.end]
  )

  // 超过阈值启用虚拟窗口：按最近可滚动祖先同步视口（兼容独立面板与嵌入工作区滚动）
  useLayoutEffect(() => {
    const listEl = listRef.current
    if (!active || !listEl || !rowWindow.virtual) return
    const scrollParent = findScrollParent(listEl)
    if (!scrollParent) return
    let frame = 0
    const measure = (): void => {
      frame = 0
      const listBounds = listEl.getBoundingClientRect()
      const parentBounds = scrollParent.getBoundingClientRect()
      const top = parentBounds.top + scrollParent.clientTop - listBounds.top
      const height = scrollParent.clientHeight
      setViewport((previous) =>
        previous.top === top && previous.height === height ? previous : { top, height }
      )
    }
    const schedule = (): void => {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    measure()
    scrollParent.addEventListener('scroll', schedule, { passive: true })
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null
    observer?.observe(scrollParent)
    observer?.observe(listEl)
    // 展开诊断会改变虚拟列表的起点，但不会改变列表本身的高度。
    const summary = resultsRef.current?.querySelector('.search-view__summary')
    if (summary) observer?.observe(summary)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      scrollParent.removeEventListener('scroll', schedule)
      observer?.disconnect()
    }
  }, [active, rowWindow.virtual, flatRows.length])

  const latestListStateRef = useRef({ flatRows, virtual: rowWindow.virtual })
  useLayoutEffect(() => {
    latestListStateRef.current = { flatRows, virtual: rowWindow.virtual }
  }, [flatRows, rowWindow.virtual])

  // 键盘选中项跟随滚动：仅在选中项变化或视图激活时触发，避免折叠其他文件把视口拉回旧选中项
  useEffect(() => {
    if (!active || !search.selectedKey) return
    const { flatRows: currentRows, virtual } = latestListStateRef.current
    if (!virtual) {
      resultsRef.current?.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' })
      return
    }
    const listEl = listRef.current
    if (!listEl) return
    const rowIndex = currentRows.findIndex(
      (row) => row.kind === 'hit' && row.hitKey === search.selectedKey
    )
    if (rowIndex < 0) return
    const scrollParent = findScrollParent(listEl)
    if (!scrollParent) return
    const listBounds = listEl.getBoundingClientRect()
    const parentBounds = scrollParent.getBoundingClientRect()
    const currentTop = parentBounds.top + scrollParent.clientTop - listBounds.top
    const currentHeight = scrollParent.clientHeight
    const delta = computeSearchRowRevealDelta(rowIndex, currentTop, currentHeight, SEARCH_RESULT_ROW_HEIGHT)
    if (delta !== null && delta !== 0) {
      scrollParent.scrollTop = Math.max(0, scrollParent.scrollTop + delta)
      const nextTop = currentTop + delta
      setViewport((previous) =>
        previous.top === nextTop && previous.height === currentHeight
          ? previous
          : { top: nextTop, height: currentHeight }
      )
    }
  }, [active, search.selectedKey])

  /** 结果区键盘导航：↑↓ 移动选中，Enter 打开（焦点保持在结果区） */
  const onResultsKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (!active || search.searching || (event.target instanceof Element && event.target.closest('.search-view__summary'))) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveSelection(groups, event.key === 'ArrowDown' ? 1 : -1)
    } else if (event.key === 'Enter' && root) {
      event.preventDefault()
      const hit = search.hits.find((item) => `${item.path}:${item.line}` === search.selectedKey)
      if (hit) selectHit(root, hit)
    }
  }

  return (
    <div className={`search-view${embedded ? ' search-view--embedded' : ''}`} aria-label={t('search.view.ariaLabel')}>
      <div className="search-view__widget">
        {/* ── 搜索行 ── */}
        <div className="search-view__row">
          <button
            type="button"
            className={`search-view__reveal${search.replaceVisible ? ' is-open' : ''}`}
            data-search-toggle-replace=""
            aria-label={search.replaceVisible ? t('search.view.hideReplace') : t('search.view.showReplace')}
            title={search.replaceVisible ? t('search.view.hideReplace') : t('search.view.showReplace')}
            onClick={() => patchSearch({ replaceVisible: !search.replaceVisible })}
          >
            <Icon name="chevron-right" size={16} />
          </button>
          <div className="search-view__field search-view__field--query ui-input-shell ui-input-shell--compact">
            <input
              ref={inputRef}
              className="search-view__input ui-input-field"
              type="text"
              placeholder={t('search.view.placeholder')}
              aria-label={t('search.view.queryAriaLabel')}
              data-search-input=""
              spellCheck={false}
              value={search.query}
              onChange={(event) => patchSearch({ query: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                  const value = navigateHistory(event.key === 'ArrowUp' ? -1 : 1)
                  if (value !== null) {
                    event.preventDefault()
                    patchSearch({ query: value })
                  }
                } else if (event.key === 'Enter' && root) {
                  void runSearch(root)
                }
              }}
            />
            {search.query ? (
              <button
                type="button"
                className="search-view__btn"
                aria-label={t('search.view.clearSearchAriaLabel')}
                title={t('search.view.clearTitle')}
                onClick={() => clearSearch()}
              >
                <Icon name="close" size={16} />
              </button>
            ) : null}
            <button
              type="button"
              className={`search-view__toggle${search.caseSensitive ? ' is-on' : ''}`}
              aria-label={t('search.view.caseSensitive')}
              aria-pressed={search.caseSensitive}
              title={t('search.view.caseSensitive')}
              onClick={() => patchSearch({ caseSensitive: !search.caseSensitive })}
            >
              Aa
            </button>
            <button
              type="button"
              className={`search-view__toggle${search.wholeWord ? ' is-on' : ''}`}
              aria-label={t('search.view.wholeWord')}
              aria-pressed={search.wholeWord}
              title={t('search.view.wholeWord')}
              onClick={() => patchSearch({ wholeWord: !search.wholeWord })}
            >
              ab
            </button>
            <button
              type="button"
              className={`search-view__toggle${search.useRegex ? ' is-on' : ''}`}
              aria-label={t('search.view.useRegex')}
              aria-pressed={search.useRegex}
              title={t('search.view.useRegex')}
              onClick={() => patchSearch({ useRegex: !search.useRegex })}
            >
              .*
            </button>
          </div>
        </div>

        {/* ── 替换行 ── */}
        <MotionPresence show={search.replaceVisible}>
          <div className="search-view__row">
            <span className="search-view__row-spacer" />
            <div className="search-view__field ui-input-shell ui-input-shell--compact">
              <input
                className="search-view__input ui-input-field"
                type="text"
                placeholder={t('search.view.replaceWith')}
                aria-label={t('search.view.replaceWith')}
                spellCheck={false}
                value={search.replaceQuery}
                onChange={(event) => patchSearch({ replaceQuery: event.target.value })}
              />
              <button
                type="button"
                className="search-view__btn search-view__replace-all"
                aria-label={t('search.view.replaceAll')}
                title={t('search.view.replaceAllTitle')}
                disabled={search.replaceBusy || !root || !search.query.trim()}
                onClick={() => root && void openReplacePreview(root)}
              >
                {t('search.view.replaceAll')}
              </button>
            </div>
          </div>
        </MotionPresence>

        {/* ── 工具行：过滤开关 + 刷新 / 折叠 / 清空 ── */}
        <div className="search-view__row search-view__tools">
          <button
            type="button"
            className={`search-view__btn${search.filtersVisible ? ' is-on' : ''}`}
            aria-label={t('search.view.toggleFiltersAriaLabel')}
            title={t('search.view.toggleFiltersTitle')}
            onClick={() => patchSearch({ filtersVisible: !search.filtersVisible })}
          >
            ⋯
          </button>
          <label className="search-view__check" title={t('search.view.useExcludeSettingsTitle')}>
            <input
              type="checkbox"
              checked={search.useExcludeSettings}
              onChange={(event) => patchSearch({ useExcludeSettings: event.target.checked })}
            />
            {t('search.view.useExcludeSettings')}
          </label>
          <span className="search-view__tools-spacer" />
          <button
            type="button"
            className="search-view__btn"
            aria-label={search.searching && actions.cancelSearch ? t('search.view.stopSearch') : t('search.view.refreshSearchAriaLabel')}
            title={search.searching && actions.cancelSearch ? t('search.view.stopSearch') : t('search.view.refreshTitle')}
            disabled={!root || !search.query.trim()}
            onClick={() => search.searching && actions.cancelSearch ? actions.cancelSearch() : root && void runSearch(root)}
          >
            <Icon name={search.searching && actions.cancelSearch ? 'stop' : 'restart'} size={16} />
          </button>
          <button
            type="button"
            className="search-view__btn"
            aria-label={allCollapsed ? t('search.view.expandAll') : t('search.view.collapseAll')}
            title={allCollapsed ? t('search.view.expandAll') : t('search.view.collapseAll')}
            disabled={allPaths.length === 0}
            onClick={() => setAllCollapsed(allPaths, !allCollapsed)}
          >
            <Icon name="collapse-all" size={16} />
          </button>
          <button
            type="button"
            className="search-view__btn"
            aria-label={t('search.view.clearResultsAriaLabel')}
            title={t('search.view.clearTitle')}
            disabled={!search.query.trim()}
            onClick={() => clearSearch()}
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        {/* ── 包含 / 排除过滤 ── */}
        <MotionPresence show={search.filtersVisible}>
          <div className="search-view__filters">
            <label className="search-view__filter">
              <span>{t('search.view.includeLabel')}</span>
              <input
                className="search-view__filter-input ui-input ui-input--compact"
                type="text"
                placeholder={embedded ? t('search.view.includePlaceholderEmbedded') : t('search.view.includePlaceholder')}
                spellCheck={false}
                value={search.include}
                onChange={(event) => patchSearch({ include: event.target.value })}
              />
            </label>
            <label className="search-view__filter">
              <span>{t('search.view.excludeLabel')}</span>
              <input
                className="search-view__filter-input ui-input ui-input--compact"
                type="text"
                placeholder={t('search.view.excludePlaceholder')}
                spellCheck={false}
                value={search.exclude}
                onChange={(event) => patchSearch({ exclude: event.target.value })}
              />
            </label>
            <button
              type="button"
              className="search-view__filter-link"
              title={t('search.view.editExcludeSettingsTitle')}
              onClick={() => openAppSettings('search')}
            >
              {t('search.view.editExcludeSettings')}
            </button>
          </div>
        </MotionPresence>
      </div>

      {/* ── 结果区 ── */}
      {!root ? (
        <div className="notice">{embedded ? t('search.view.workspaceNotReady') : t('search.view.noFolderOpen')}</div>
      ) : !search.query.trim() ? (
        <div className="search-view__hint">{t('search.view.emptyQueryHint')}</div>
      ) : (
        <div
          className="search-view__results"
          ref={resultsRef}
          tabIndex={0}
          aria-label={t('search.view.resultsAriaLabel')}
          onKeyDown={onResultsKeyDown}
        >
          <div className="search-view__summary" style={{ overflowWrap: 'anywhere' }}>
            {search.errorMessage ? (
              <>
                {groups.length ? t('search.view.summaryPrefixWithError', { files: groups.length, hits: search.hits.length }) : ''}
                <span className="search-view__error">
                  <ErrorText message={search.errorMessage} fallback={groups.length ? t('search.view.resultsIncompleteFallback') : t('search.view.searchFailedFallback')} />
                </span>
              </>
            ) : search.searching ? (
              t('search.view.searching')
            ) : (
              <>
                {t('search.view.summaryCount', { files: groups.length, hits: search.hits.length })}
                {!embedded && search.strategy === 'scan' ? t('search.view.strategyScan') : ''}
                {search.truncated ? t('search.view.resultsTruncated') : ''}
              </>
            )}
            {!search.searching && search.replaceMessage ? <ReplaceResult message={search.replaceMessage} /> : null}
          </div>

          {!search.searching && !search.errorMessage && groups.length === 0 ? (
            <div className="search-view__hint">{t('search.view.noResults')}</div>
          ) : null}

          <div
            ref={listRef}
            className="search-view__list"
            data-virtualized={rowWindow.virtual ? 'true' : 'false'}
          >
            {rowWindow.topSpacer > 0 ? (
              <div aria-hidden="true" style={{ height: rowWindow.topSpacer }} />
            ) : null}
            {visibleRows.map((row) =>
              row.kind === 'file' ? (
                <button
                  key={row.key}
                  type="button"
                  className={`search-view__file${row.collapsed ? ' is-collapsed' : ''}`}
                  title={row.path}
                  aria-expanded={!row.collapsed}
                  onClick={() => toggleCollapse(row.path)}
                >
                  <Icon name={row.collapsed ? 'chevron-right' : 'chevron'} size={16} />
                  <FileGlyph name={row.path} />
                  <span className="search-view__file-name">{row.fileName}</span>
                  <span className="search-view__file-dir">{row.dirName}</span>
                  <span className="search-view__file-count">{row.hitCount}</span>
                </button>
              ) : (
                <button
                  key={row.key}
                  type="button"
                  className={`search-view__hit${search.selectedKey === row.hitKey ? ' is-selected' : ''}`}
                  title={t('search.view.hitLineTitle', { line: row.hit.line })}
                  onClick={() => root && selectHit(root, row.hit)}
                >
                  <span className="search-view__hit-line">{row.hit.line}</span>
                  <Highlighted text={row.hit.text} regex={highlightRegex} />
                </button>
              )
            )}
            {rowWindow.bottomSpacer > 0 ? (
              <div aria-hidden="true" style={{ height: rowWindow.bottomSpacer }} />
            ) : null}
          </div>
        </div>
      )}

      {/* ── 替换预览：确认后才真正写盘 ── */}
      {previewMotion.present && createPortal(<OverlayScope id={previewOverlay.id}>
        <div className={`replace-preview-overlay${embedded ? ' replace-preview-overlay--embedded' : ''}`} {...previewMotion.motionProps} {...previewOverlay.layerProps} style={{ position: 'fixed', zIndex: previewOverlay.zIndex }}>
          <div
            ref={previewRef}
            className="replace-preview"
            role="dialog"
            aria-modal="true"
            aria-label={t('search.preview.ariaLabel')}
            tabIndex={-1}
          >
            <div className="replace-preview__header">
              <span>
                {search.previewBusy
                  ? t('search.preview.generating')
                  : search.previewOutcome?.error
                    ? t('search.preview.incomplete')
                    : `${t('search.preview.summary', { count: search.previewOutcome?.total ?? 0, files: search.previewOutcome?.files.length ?? 0 })}${
                        search.previewOutcome?.truncated ? t('search.preview.truncatedSuffix') : ''
                      }`}
              </span>
              <span className="replace-preview__spacer" />
              <button
                type="button"
                className="replace-preview__apply"
                disabled={
                  search.previewBusy || !search.previewOutcome || search.previewOutcome.total === 0 ||
                  Boolean(search.previewOutcome.error) || (embedded && search.previewOutcome.truncated)
                }
                onClick={() => root && void confirmReplacePreview(root)}
              >
                {t('search.preview.apply')}
              </button>
              <button
                type="button"
                className="replace-preview__cancel"
                ref={cancelRef}
                onClick={closeReplacePreview}
              >
                {t('search.preview.cancel')}
              </button>
            </div>
            <div className="replace-preview__body">
              {!search.previewBusy && search.previewOutcome?.error ? (
                <div className="search-view__error" role="alert" style={{ overflowWrap: 'anywhere' }}>
                  <ErrorText message={search.previewOutcome.error} fallback={t('search.preview.failedFallback')} />
                </div>
              ) : null}
              {search.previewOutcome?.files.map((file) => (
                <div key={file.path} className="replace-preview__file">
                  <div className="replace-preview__file-name">{file.path}</div>
                  {file.lines.map((row) => (
                    <div key={`${file.path}:${row.line}`} className="replace-preview__row">
                      <span className="replace-preview__line">{row.line}</span>
                      <Highlighted text={row.before} regex={highlightRegex} />
                      <span className="replace-preview__arrow">→</span>
                      <span className="replace-preview__after">{row.after}</span>
                    </div>
                  ))}
                </div>
              ))}
              {!search.previewBusy && (search.previewOutcome?.files.length ?? 0) === 0 ? (
                <div className="replace-preview__empty">
                  {t('search.preview.empty')}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </OverlayScope>, document.body)}
    </div>
  )
}

/** 命中行内逐段着色：复用面板编译缓存的高亮正则，避免逐行重复构造 RegExp */
const Highlighted = memo(function Highlighted({
  text,
  regex
}: {
  text: string
  regex: RegExp | null
}): JSX.Element {
  const parts = useMemo(() => splitHighlightSegments(text, regex), [text, regex])

  return (
    <span className="search-view__hit-text">
      {parts.map((part, i) =>
        part.hit ? <mark key={i}>{part.text}</mark> : <span key={i}>{part.text}</span>
      )}
    </span>
  )
})
