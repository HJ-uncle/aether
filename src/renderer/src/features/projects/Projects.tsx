import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { getEngineSource, getEngineStorageKey, isEngineReady, sessionStorageKey } from '@renderer/core/engine/source'
import {
  resolveConversationSearchRoles,
  resolveConversationSearchTimeBounds,
  type ConversationSearchRoleFilter,
  type ConversationSearchSort,
  type ConversationSearchTimePreset
} from '@renderer/core/engine/conversation-search-contract'
import { useConversationSearch, type ConversationSearchCacheEntry } from '@renderer/core/engine/useConversationSearch'
import { pickFolder, stat } from '@renderer/core/workspace/fs-client'
import { formatDateTime, getLocale, useT } from '@renderer/core/i18n'
import { toast } from '@renderer/core/toast'
import { Icon } from '@renderer/ui/icons'
import { Select } from '@renderer/ui/Select'
import { PreviewSplit } from '@renderer/ui/PreviewSplit'
import { ContextMenu, type ContextMenuItem } from '@renderer/ui/ContextMenu'
import { PromptDialog } from '@renderer/ui/PromptDialog'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { getTopOverlayId } from '@renderer/ui/overlay'
import { useHoverDetail } from '@renderer/ui/useHoverDetail'
import type { SessionTask } from '../sessions/state'
import { buildSessionForkIndex, getForkChildren, resolveForkParent, type MessageRevealTarget, type SessionForkIndex } from '../sessions/conversation-fork'
import { TaskStatus } from '../sessions/TaskStatus'
import { ProjectNavigator } from './ProjectNavigator'
import { ProjectContentSearchResults } from './ProjectContentSearchResults'
import { useSessionTaskActions, type SessionTaskActionController } from '../sessions/useSessionTaskActions'
import { sortSessionSidebarTasks } from '../sessions/sidebar-task'
import { SESSION_TASK_PAGE_SIZE } from '../sessions/view-performance'
import { WorkspacePathDialog } from '../workspace/WorkspacePathDialog'
import { validSessionWorkspacePath } from '../workspace/workspace-history'
import {
  buildProjectGroups, DEFAULT_PROJECT_SORT, isProjectSort, normalizeProjectPath,
  PROJECT_PREFERENCES_KEY, PROJECT_SORT_OPTIONS, readProjectPreferences, type ProjectGroup as SharedProjectGroup
} from './project-preferences'
import { useProjectPreferences } from './useProjectPreferences'
import { createDefaultProjectViewState, patchProjectViewState, readProjectViewState } from './project-view-state'
import './projects.css'

const SHORT_DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit'
}
const FULL_DATE_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  dateStyle: 'long',
  timeStyle: 'short'
}
interface ProjectGroup extends SharedProjectGroup { matches: SessionTask[] }
interface ProjectMenu { id: number; path: string; anchor: HTMLButtonElement; x: number; y: number }

export function Projects({ tasks, ready, controller, onOpenTask, onNewTask, source, remote, uploading, workspaceHistory, searchFocusRequest = 0, onSearchFocused, projectOpenRequest = 0, onProjectOpened }: {
  tasks: SessionTask[]; ready: boolean; onOpenTask: (id: string, reveal?: MessageRevealTarget) => void; onNewTask: (path: string) => Promise<void>
  source: string; remote: boolean; uploading: boolean; controller: SessionTaskActionController; workspaceHistory: readonly { path: string }[]
  searchFocusRequest?: number; onSearchFocused?: () => void; projectOpenRequest?: number; onProjectOpened?: () => void
}): JSX.Element {
  const t = useT()
  const locale = getLocale()
  const storageKey = sessionStorageKey(PROJECT_PREFERENCES_KEY, source)
  const initialViewRef = useRef(readProjectViewState(source) ?? createDefaultProjectViewState())
  const initialView = initialViewRef.current
  const forkIndex = useMemo(() => buildSessionForkIndex(tasks), [tasks])
  const [preferences, persist] = useProjectPreferences(storageKey)
  const [search, setSearch] = useState(initialView.search)
  const [searchMode, setSearchMode] = useState<'title' | 'content'>(initialView.searchMode)
  const [contentCaseSensitive, setContentCaseSensitive] = useState(initialView.contentCaseSensitive)
  const [contentRegex, setContentRegex] = useState(initialView.contentRegex)
  const [contentSessionId, setContentSessionId] = useState(initialView.contentSessionId)
  const [contentTimePreset, setContentTimePreset] = useState<ConversationSearchTimePreset>(initialView.contentTimePreset)
  const [contentTimeAnchorMs, setContentTimeAnchorMs] = useState(initialView.contentTimeAnchorMs)
  const [contentRoleFilter, setContentRoleFilter] = useState<ConversationSearchRoleFilter>(initialView.contentRoleFilter)
  const [contentSort, setContentSort] = useState<ConversationSearchSort>(initialView.contentSort)
  const [searchComposing, setSearchComposing] = useState(false)
  const [searchCollection, setSearchCollection] = useState<'projects' | 'independent' | null>(initialView.searchCollection)
  const [filter, setFilter] = useState<'all' | 'pinned' | 'archived'>(initialView.filter)
  const [independentScope, setIndependentScope] = useState<'current' | 'archived'>(initialView.independentScope)
  const [menu, setMenu] = useState<ProjectMenu | null>(null)
  const menuSequence = useRef(0)
  const [renaming, setRenaming] = useState<ProjectGroup | null>(null)
  const [addingRemote, setAddingRemote] = useState<{ id: number; epoch: number } | null>(null)
  const addWorkspaceSequence = useRef(0)
  const [addingLocal, setAddingLocal] = useState(false)
  const busy = useRef(false)
  const mounted = useRef(true)
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const [mobileDetail, setMobileDetail] = useState(initialView.mobileDetail)
  const [focusRequest, setFocusRequest] = useState(0)
  const [recoverFocus, setRecoverFocus] = useState(false)
  const contentScrollTopRef = useRef(initialView.contentScrollTop)
  const saveContentScrollTop = useCallback((scrollTop: number) => {
    contentScrollTopRef.current = scrollTop
    patchProjectViewState(source, { contentScrollTop: scrollTop })
  }, [source])
  useLayoutEffect(() => {
    if (!projectOpenRequest) return
    setSearch('')
    setSearchCollection(null)
    setFilter('all')
    setMobileDetail(true)
    contentScrollTopRef.current = 0
    patchProjectViewState(source, {
      search: '',
      searchCollection: null,
      filter: 'all',
      mobileDetail: true,
      contentScrollTop: 0,
      searchCache: null
    })
    onProjectOpened?.()
  }, [projectOpenRequest, onProjectOpened, source])
  useEffect(() => {
    patchProjectViewState(source, {
      search,
      searchMode,
      contentCaseSensitive,
      contentRegex,
      contentSessionId,
      contentTimePreset,
      contentTimeAnchorMs,
      contentRoleFilter,
      contentSort,
      searchCollection,
      filter,
      independentScope,
      mobileDetail
    })
  }, [
    source,
    search,
    searchMode,
    contentCaseSensitive,
    contentRegex,
    contentSessionId,
    contentTimePreset,
    contentTimeAnchorMs,
    contentRoleFilter,
    contentSort,
    searchCollection,
    filter,
    independentScope,
    mobileDetail
  ])
  const searchRef = useRef<HTMLInputElement>(null)
  const allProjectsRef = useRef<HTMLButtonElement>(null)
  const independentRef = useRef<HTMLButtonElement>(null)
  const groups = useMemo(() => buildProjectGroups(tasks, preferences, 'all', { includeRegistered: true, ready }), [tasks, preferences, ready])
  const currentGroups = useMemo(() => buildProjectGroups(tasks, preferences, 'current', { includeRegistered: true, ready }), [tasks, preferences, ready])
  const scopedGroups = useMemo(() => filter === 'archived' ? buildProjectGroups(tasks, preferences, 'archived', { includeRegistered: true, ready }) : currentGroups, [tasks, preferences, filter, currentGroups, ready])
  const query = search.trim().toLocaleLowerCase()
  const titleQuery = searchMode === 'title' ? query : ''
  const filtered = useMemo(() => scopedGroups.flatMap((group): ProjectGroup[] => {
    if (filter === 'pinned' && !group.pinned) return []
    if (!titleQuery || group.path.toLocaleLowerCase().includes(titleQuery) || group.name.toLocaleLowerCase().includes(titleQuery)) return [{ ...group, matches: group.tasks }]
    const matches = group.tasks.filter(task => task.title.toLocaleLowerCase().includes(titleQuery))
    return matches.length ? [{ ...group, matches }] : []
  }), [scopedGroups, titleQuery, filter])
  // A default sandbox is an execution directory, not a selected project. Keep
  // these sessions reachable without inventing a directory or changing ownership.
  const independentTasks = useMemo(() => tasks.filter(task => !task.workspacePath).sort((a, b) => {
    const priority = (task: SessionTask): number => task.status === 'waiting' ? 2 : task.status === 'running' ? 1 : 0
    return priority(b) - priority(a) || Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
      b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
  }), [tasks])
  const currentIndependent = independentTasks.filter(task => !task.archived)
  const archivedIndependent = independentTasks.length - currentIndependent.length
  const scopedIndependent = independentTasks.filter(task => Boolean(task.archived) === (independentScope === 'archived'))
  const independentMatches = scopedIndependent.filter(task => !titleQuery || task.title.toLocaleLowerCase().includes(titleQuery))
  const independentRunning = currentIndependent.filter(task => task.status === 'running').length
  const independentWaiting = currentIndependent.filter(task => task.status === 'waiting').length
  const independentActivity = !ready && independentRunning + independentWaiting
    ? t('projects.page.standalone.disconnected', { count: independentRunning + independentWaiting })
    : [
        independentRunning && t('projects.page.standalone.running', { count: independentRunning }),
        independentWaiting && t('projects.page.standalone.waiting', { count: independentWaiting })
      ].filter(Boolean).join(' · ')
  // Searching can temporarily select a match without overwriting the user's remembered project.
  const selected = filtered.find(group => group.path === preferences.selectedPath) ?? filtered[0]
  const onlyIndependent = filter !== 'archived' && !currentGroups.length && independentTasks.length > 0
  const collection = titleQuery && searchCollection ? searchCollection : preferences.selectedCollection
  // The aggregate view is explicit; title search keeps its temporary single-project selection.
  const showAllProjects = collection === 'all-projects'
  const automaticSearch = Boolean(titleQuery) && searchCollection === null
  const showIndependent = independentTasks.length > 0 && !showAllProjects && (onlyIndependent ||
    collection === 'independent' && (!automaticSearch || independentMatches.length > 0 || !selected) ||
    automaticSearch && !selected && independentMatches.length > 0)
  const tasksById = useMemo(() => new Map(tasks.map(task => [task.id, task])), [tasks])
  const contentSearchScope = useMemo(() => {
    if (showIndependent) {
      return { label: t('projects.page.standalone.title'), tasks: scopedIndependent }
    }
    if (showAllProjects) {
      // Follow the visible list so pinned/archived filters and title queries narrow content search too.
      return { label: t('projects.page.allProjects'), tasks: filtered.flatMap(group => group.matches) }
    }
    if (selected) {
      return { label: selected.name, tasks: selected.tasks }
    }
    return { label: t('projects.page.allProjects'), tasks }
  }, [showIndependent, scopedIndependent, showAllProjects, filtered, selected, tasks, t, locale])
  const effectiveContentSessionId = useMemo(
    () => (contentSessionId && contentSearchScope.tasks.some(task => task.id === contentSessionId) ? contentSessionId : ''),
    [contentSessionId, contentSearchScope.tasks]
  )
  const contentSearchSessionIds = useMemo(
    () => (effectiveContentSessionId ? [effectiveContentSessionId] : contentSearchScope.tasks.map(task => task.id)),
    [effectiveContentSessionId, contentSearchScope.tasks]
  )
  const contentTimeBounds = useMemo(
    () => resolveConversationSearchTimeBounds(contentTimePreset, contentTimeAnchorMs),
    [contentTimePreset, contentTimeAnchorMs]
  )
  const contentRoles = useMemo(
    () => resolveConversationSearchRoles(contentRoleFilter),
    [contentRoleFilter]
  )
  const changeContentTimePreset = (preset: ConversationSearchTimePreset): void => {
    setContentTimeAnchorMs(Date.now())
    setContentTimePreset(preset)
  }
  const resetContentFilters = (): void => {
    setContentSessionId('')
    setContentTimePreset('all')
    setContentRoleFilter('all')
  }
  const contentMatchMode = contentRegex ? 'regex' : 'literal'
  const contentCaseMode = contentCaseSensitive ? 'sensitive' : 'smart'
  const contentSearchCache = useMemo(() => ({
    read: () => readProjectViewState(source)?.searchCache ?? null,
    write: (entry: ConversationSearchCacheEntry | null) => {
      patchProjectViewState(source, { searchCache: entry })
    }
  }), [source])
  const contentSearch = useConversationSearch(search, {
    enabled: ready && searchMode === 'content' && Boolean(query),
    sessionIds: contentSearchSessionIds,
    // Literal searches reuse the engine's text projection, including short CJK queries.
    debounceMs: contentRegex ? undefined : 120,
    matchMode: contentMatchMode,
    caseMode: contentCaseMode,
    roles: contentRoles,
    sinceMs: contentTimeBounds.sinceMs,
    untilMs: contentTimeBounds.untilMs,
    sort: contentSort,
    isComposing: searchComposing,
    cache: contentSearchCache
  })
  const contentScrollResetKey = `${search.trim()}\0${showIndependent ? 'independent' : showAllProjects ? 'all-projects' : selected?.path ?? ''}\0${filter}\0${independentScope}\0${effectiveContentSessionId}\0${contentTimePreset}\0${contentRoleFilter}\0${contentSort}\0${contentMatchMode}\0${contentCaseMode}`
  const showContentSearchResults = searchMode === 'content' && Boolean(query)
  const contentValidationInvalid = showContentSearchResults && Boolean(contentSearch.validationError)
  const contentScanned = contentSearch.progress?.scannedSessions ?? contentSearch.progress?.scanned ?? 0
  const contentTotal = contentSearch.progress?.totalSessions ?? contentSearch.progress?.total ?? 0
  useLayoutEffect(() => {
    if (!searchFocusRequest || !searchRef.current) return
    setSearchMode('content')
    searchRef.current.focus({ preventScroll: true })
    searchRef.current.select()
    onSearchFocused?.()
  }, [searchFocusRequest, onSearchFocused, groups.length, independentTasks.length])
  useLayoutEffect(() => {
    if (onlyIndependent) setMobileDetail(true)
  }, [onlyIndependent])
  useLayoutEffect(() => {
    // Removing the final pin must not strand a narrow window in an empty detail pane.
    if (!selected && !showIndependent && !showAllProjects && mobileDetail) {
      setMobileDetail(false)
      allProjectsRef.current?.focus()
    }
  }, [selected, showIndependent, showAllProjects, mobileDetail])
  useEffect(() => {
    if (!recoverFocus || menu) return
    // Wait for menu/dialog focus restoration before handing off a removed row's focus.
    const frame = requestAnimationFrame(() => {
      setRecoverFocus(false)
      if (getTopOverlayId()) return
      if (showIndependent) independentRef.current?.focus()
      else if (selected) setFocusRequest(value => value + 1)
      else allProjectsRef.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [recoverFocus, menu, selected, showIndependent])
  const navigation = useMemo(() => filtered.map(group => ({ path: group.path, name: group.name,
    taskCount: group.matches.length, updatedAt: group.updatedAt, pinned: group.pinned })), [filtered])
  const total = groups.reduce((count, group) => count + group.tasks.length, 0)
  const clearSearch = (): void => {
    setSearch('')
    setSearchCollection(null)
    contentScrollTopRef.current = 0
    patchProjectViewState(source, { search: '', searchCollection: null, contentScrollTop: 0, searchCache: null })
    contentSearch.reset()
    searchRef.current?.focus()
  }
  const selectProject = (path: string): void => {
    setSearchCollection('projects')
    persist({ selectedPath: path, selectedCollection: 'projects' })
  }
  const selectAllProjects = (): void => {
    setSearchCollection(null)
    persist({ selectedCollection: 'all-projects' })
    setMobileDetail(true)
  }
  const togglePin = (project: SharedProjectGroup | undefined = selected): void => {
    if (!project) return
    if (filter === 'pinned' && project.pinned) { setMobileDetail(false); setRecoverFocus(true) }
    persist(current => ({ pinnedPaths: project.pinned ? current.pinnedPaths.filter(path => path !== project.path)
      : [...new Set([...current.pinnedPaths, project.path])] }))
  }
  const openMenu = (path: string, anchor: HTMLButtonElement, position: { x: number; y: number }): void => {
    // A new request must not inherit the previous menu's exit animation, even at the same coordinates.
    setMenu({ id: ++menuSequence.current, path, anchor, ...position })
  }
  const perform = (operation: (assertCurrent: () => void) => Promise<void>): void => {
    if (busy.current) return
    const epoch = getEngineSource()
    const assertCurrent = (): void => {
      if (!mounted.current || source !== getEngineStorageKey() || epoch !== getEngineSource()) throw new Error(t('projects.page.error.connectionChangedMenu'))
    }
    busy.current = true
    void (async () => { assertCurrent(); await operation(assertCurrent) })()
      .catch((error: unknown) => toast.error(error instanceof Error ? error.message : t('projects.page.error.actionFailed')))
      .finally(() => { busy.current = false })
  }
  const isCurrent = (epoch: number): boolean => mounted.current && isEngineReady() &&
    source === getEngineStorageKey() && epoch === getEngineSource()
  const registerWorkspace = (path: string, epoch: number): void => {
    if (!isCurrent(epoch)) return
    if (!validSessionWorkspacePath(path)) throw new Error(t('projects.page.error.invalidWorkspace'))
    const key = normalizeProjectPath(path)
    const archived = readProjectPreferences(storageKey).archivedPaths.includes(key)
    persist(current => ({ registeredPaths: [...current.registeredPaths, path], selectedPath: key, selectedCollection: 'projects' }))
    setSearch('')
    setSearchCollection(null)
    setFilter(archived ? 'archived' : 'all')
    setMobileDetail(true)
  }
  const addWorkspace = (): void => {
    const epoch = getEngineSource()
    if (!ready || !isCurrent(epoch) || addingLocal) return
    if (remote) { setAddingRemote({ id: ++addWorkspaceSequence.current, epoch }); return }
    setAddingLocal(true)
    void (async () => {
      const path = await pickFolder()
      if (!path || !isCurrent(epoch)) return
      if (!(await stat(path)).isDirectory) throw new Error(t('projects.page.error.notDirectory'))
      registerWorkspace(path, epoch)
    })().catch((cause: unknown) => {
      if (isCurrent(epoch)) toast.error(cause instanceof Error ? cause.message : t('projects.page.error.addWorkspaceFailed'))
    }).finally(() => { if (mounted.current) setAddingLocal(false) })
  }
  const newTaskBlocked = (group: SharedProjectGroup): string | undefined =>
    group.archived ? t('projects.page.blocked.archived') : uploading ? t('projects.page.blocked.uploading') : !ready ? t('projects.page.blocked.disconnected') : undefined
  const menuProject = menu && groups.find(project => project.path === menu.path)
  const menuItems: ContextMenuItem[] = menuProject ? [
    { id: 'view', label: t('projects.menu.view'), icon: <Icon name="folder-outline" size={16} />, onSelect: () => { selectProject(menuProject.path); setMobileDetail(true) } },
    { id: 'new', label: t('projects.menu.newTask'), icon: <Icon name="plus" size={16} />, disabled: Boolean(newTaskBlocked(menuProject)),
      hint: newTaskBlocked(menuProject), onSelect: () => perform(async () => onNewTask(menuProject.path)) },
    { id: 'pin', label: menuProject.pinned ? t('projects.menu.unpin') : t('projects.menu.pin'), icon: <Icon name="pin" size={16} />, separatorBefore: true,
      onSelect: () => togglePin(menuProject) },
    { id: 'rename', label: t('projects.menu.rename'), icon: <Icon name="pencil" size={16} />, onSelect: () => setRenaming({ ...menuProject, matches: menuProject.tasks }) },
    ...(preferences.names[menuProject.path] ? [{ id: 'reset-name', label: t('projects.menu.resetName'), icon: <Icon name="undo" size={16} />,
      onSelect: () => persist(current => { const names = { ...current.names }; delete names[menuProject.path]; return { names } }) }] : []),
    { id: 'copy-name', label: t('projects.menu.copyName'), icon: <Icon name="copy" size={16} />, separatorBefore: true,
      onSelect: () => perform(async () => { await navigator.clipboard.writeText(menuProject.name); toast.success(t('projects.toast.copiedName')) }) },
    { id: 'copy-path', label: t('projects.menu.copyPath'), icon: <Icon name="copy" size={16} />,
      onSelect: () => perform(async () => { await navigator.clipboard.writeText(menuProject.directory); toast.success(t('projects.toast.copiedPath')) }) },
    { id: 'folder', label: t('projects.menu.openFolder'), icon: <Icon name="folder-outline" size={16} />, separatorBefore: true, disabled: remote,
      hint: remote ? t('projects.menu.remoteDirectory') : undefined, title: remote ? t('projects.menu.remoteFolderUnavailable') : undefined,
      onSelect: () => perform(async () => {
        if (remote) throw new Error(t('projects.menu.remoteFolderUnavailable'))
        await window.aether.system.openWith(menuProject.directory, 'file-explorer')
      }) },
    { id: 'archive', label: menuProject.archived ? t('projects.menu.restore') : t('projects.menu.archive'), icon: <Icon name={menuProject.archived ? 'undo' : 'archive'} size={16} />, separatorBefore: true,
      onSelect: () => perform(async assertCurrent => {
        if (!menuProject.archived && !await confirmDialog({ title: t('projects.menu.archive'),
          body: t('projects.dialog.archiveBody', { name: menuProject.name }), confirmText: t('projects.dialog.archiveConfirm') })) return
        assertCurrent()
        persist(current => ({ archivedPaths: menuProject.archived ? current.archivedPaths.filter(path => path !== menuProject.path)
          : [...new Set([...current.archivedPaths, menuProject.path])] }))
        setMobileDetail(false)
        setRecoverFocus(true)
        toast.success(menuProject.archived ? t('projects.toast.restored') : t('projects.toast.archived'))
      }) }
  ] : []

  return <section className="work-projects" aria-label={t('projects.page.title')} data-detail={showContentSearchResults || (mobileDetail && (Boolean(selected) || showIndependent || showAllProjects)) || undefined} onKeyDown={event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f' && searchRef.current) {
      event.preventDefault(); event.stopPropagation(); searchRef.current.focus(); searchRef.current.select()
    }
  }}>
    <header className="work-projects__header">
      <div className="work-projects__heading">
        <h1>{t('projects.page.title')}</h1>
        <p className="work-projects__summary">{t('projects.page.summary.projects', { count: groups.length })}<span>·</span>{t('projects.page.summary.tasks', { count: total })}
          {independentTasks.length > 0 && <><span>·</span>{t('projects.page.summary.standalone', { count: currentIndependent.length })}</>}</p>
      </div>
      <div className="work-projects__header-actions">
        {(groups.length > 0 || independentTasks.length > 0) && <div className="work-projects__search-group">
          <div className="work-projects__search-modes" role="group" aria-label={t('projects.page.search.modeAria')}>
            <button type="button" aria-pressed={searchMode === 'title'} onClick={() => { setSearchMode('title'); searchRef.current?.focus() }}>{t('projects.page.search.modeTitle')}</button>
            <button type="button" aria-pressed={searchMode === 'content'} onClick={() => { setSearchMode('content'); searchRef.current?.focus() }}>{t('projects.page.search.modeContent')}</button>
          </div>
          <label className="work-projects__search ui-input-shell" data-invalid={contentValidationInvalid || undefined}>
            <Icon name="search" size={16} />
            <input ref={searchRef} className="ui-input-field" type="search" aria-label={searchMode === 'content' ? t('projects.page.search.contentAria') : t('projects.page.search.titlePlaceholder')}
              aria-invalid={contentValidationInvalid || undefined}
              placeholder={searchMode === 'content' ? t('projects.page.search.contentPlaceholder', { scope: contentSearchScope.label }) : t('projects.page.search.titlePlaceholder')} value={search}
              onCompositionStart={() => setSearchComposing(true)}
              onCompositionEnd={() => setSearchComposing(false)}
              onChange={event => { setSearch(event.target.value); setSearchCollection(null); setMobileDetail(previous => onlyIndependent && previous) }}
              onKeyDown={event => {
                if (event.key === 'Escape' && search) { event.preventDefault(); event.stopPropagation(); clearSearch() }
              }} />
            {showContentSearchResults && contentSearch.status === 'scanning' && contentTotal > 0 && (
              <span className="work-projects__search-progress" aria-live="polite">{contentScanned}/{contentTotal}</span>
            )}
            {searchMode === 'content' && <div className="work-projects__search-options" role="group" aria-label={t('projects.page.search.optionsAria')}>
              <button type="button" className="work-projects__search-option" aria-label={t('projects.page.search.caseSensitiveAria')}
                aria-pressed={contentCaseSensitive}
                title={contentCaseSensitive ? t('projects.page.search.caseSensitiveOn') : t('projects.page.search.smartCaseHint')}
                onMouseDown={event => event.preventDefault()}
                onClick={() => { setContentCaseSensitive(value => !value); searchRef.current?.focus() }}>
                Aa
              </button>
              <button type="button" className="work-projects__search-option" aria-label={t('projects.page.search.regexAria')}
                aria-pressed={contentRegex}
                title={contentRegex ? t('projects.page.search.regexOn') : t('projects.page.search.regexAria')}
                onMouseDown={event => event.preventDefault()}
                onClick={() => { setContentRegex(value => !value); searchRef.current?.focus() }}>
                .*
              </button>
            </div>}
            {search && <button type="button" className="work-projects__clear" aria-label={t('projects.page.search.clearAria')} onClick={clearSearch}>
              <Icon name="close" size={14} />
            </button>}
          </label>
        </div>}
        <button type="button" className="btn btn--primary" disabled={!ready || addingLocal} title={!ready ? t('projects.page.waitingEngine') : undefined}
          onClick={addWorkspace}>
          <Icon name="plus" size={16} aria-hidden="true" />{addingLocal ? t('projects.page.addingWorkspace') : t('projects.page.addWorkspace')}
        </button>
      </div>
    </header>
    {groups.length > 0 || independentTasks.length > 0 ? <PreviewSplit
      className="work-projects__body" storageKey="aether:projects-list" label={t('projects.nav.listAria')} defaultRatio={32}
      list={<nav className="work-projects__navigation" aria-label={t('projects.page.browseAria')}>
        <div className="work-projects__navigation-toolbar">
          <div className="work-projects__filters" role="group" aria-label={t('projects.page.filter.aria')}>
            <button ref={allProjectsRef} type="button" aria-label={t('projects.page.allProjects')} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>{t('projects.page.filter.all')}</button>
            <button type="button" aria-label={t('projects.page.filter.pinned')} title={t('projects.page.filter.pinnedTitle')} aria-pressed={filter === 'pinned'} onClick={() => setFilter('pinned')}>{t('projects.page.filter.pinned')}</button>
            <button type="button" data-projects-archived-tab="" aria-label={t('projects.page.filter.archived')} aria-pressed={filter === 'archived'} onClick={() => setFilter('archived')}>{t('projects.page.filter.archived')}</button>
          </div>
          <Select ariaLabel={t('projects.page.sortAria')} title={t('projects.page.sortAria')} value={preferences.sort}
            options={PROJECT_SORT_OPTIONS.map(option => ({ value: option.value, label: option.label }))}
            onChange={value => persist({ sort: isProjectSort(value) ? value : DEFAULT_PROJECT_SORT })} width={160}
            className="work-projects__sort" align="end" />
        </div>
        {filtered.length ? <ProjectNavigator items={navigation} selectedPath={showIndependent || showAllProjects ? null : selected?.path ?? null}
          aggregate={{ name: t('projects.page.allProjects'), taskCount: navigation.reduce((count, item) => count + item.taskCount, 0), selected: showAllProjects,
            onSelect: () => { selectAllProjects(); setMobileDetail(false) } }}
          onSelect={selectProject} onOpen={path => { selectProject(path); setMobileDetail(true) }} onMenu={openMenu} focusRequest={focusRequest} />
          : <div className="work-projects__navigation-empty" role="status">
            <Icon name={titleQuery ? 'search' : 'pin'} size={24} />
            <strong>{titleQuery ? t('projects.page.empty.searchTitle') : filter === 'archived' ? t('projects.page.empty.archivedTitle') : filter === 'pinned' ? t('projects.page.empty.pinnedTitle') : t('projects.page.empty.activeTitle')}</strong>
            <p>{titleQuery ? t('projects.page.empty.searchDesc') : filter === 'archived' ? t('projects.page.empty.archivedDesc')
              : filter === 'pinned' ? t('projects.page.empty.pinnedDesc') : t('projects.page.empty.activeDesc')}</p>
          </div>}
        <div className="work-projects__navigation-footer" role="status">{titleQuery ? t('projects.page.footer.found', { count: filtered.length }) : t('projects.page.summary.projects', { count: filtered.length })}</div>
        {independentTasks.length > 0 && <div className="work-projects__standalone-section">
          <button ref={independentRef} type="button" className="work-projects__standalone" aria-label={t('projects.page.standalone.title')}
            aria-pressed={showIndependent} onClick={() => { setSearchCollection('independent'); persist({ selectedCollection: 'independent' }); setMobileDetail(true) }}>
            <Icon name="chat" size={20} />
            <span className="work-projects__standalone-copy"><strong>{t('projects.page.standalone.title')}</strong>
              <span>{titleQuery ? t('projects.page.standalone.matchedSessions', { count: independentMatches.length }) : independentActivity || t('projects.page.standalone.subtitle')}</span>
            </span>
            <span className="work-projects__standalone-count">{currentIndependent.length}</span>
          </button>
        </div>}
      </nav>}>
      {showContentSearchResults ? <ProjectContentSearchResults query={search.trim()} scopeLabel={contentSearchScope.label}
        scopeTasks={contentSearchScope.tasks}
        selectedSessionId={effectiveContentSessionId} onSelectSession={setContentSessionId}
        timePreset={contentTimePreset} onTimePresetChange={changeContentTimePreset}
        sinceMs={contentTimeBounds.sinceMs} untilMs={contentTimeBounds.untilMs}
        roleFilter={contentRoleFilter} onRoleFilterChange={setContentRoleFilter}
        sort={contentSort} onSortChange={setContentSort}
        onResetFilters={resetContentFilters}
        matchMode={contentMatchMode} caseMode={contentCaseMode}
        ready={ready} state={contentSearch} tasksById={tasksById}
        initialScrollTop={contentScrollTopRef.current}
        scrollResetKey={contentScrollResetKey}
        onScrollTopChange={saveContentScrollTop}
        onOpenTask={onOpenTask} />
        : showIndependent ? <IndependentDetail tasks={independentMatches}
        total={scopedIndependent.length} archivedCount={archivedIndependent} ready={ready} query={query} scope={independentScope}
        onScope={setIndependentScope} controller={controller} forkIndex={forkIndex} onOpenTask={onOpenTask} showDetail={mobileDetail}
        onBack={() => { setMobileDetail(false); requestAnimationFrame(() => independentRef.current?.focus()) }} />
        : showAllProjects ? <AllProjectsDetail groups={filtered} ready={ready} query={query} showDetail={mobileDetail}
        controller={controller} forkIndex={forkIndex} onOpenTask={onOpenTask}
        onBack={() => { setMobileDetail(false); setFocusRequest(value => value + 1) }} />
        : selected ? <ProjectDetail key={`${selected.path}:${filter}:${query}`} group={selected} ready={ready} query={query} showDetail={mobileDetail}
        controller={controller} forkIndex={forkIndex} onOpenTask={onOpenTask} onPin={() => togglePin()}
        onNewTask={() => perform(async () => onNewTask(selected.path))} newTaskBlocked={newTaskBlocked(selected)} onMenu={anchor => {
          const rect = anchor.getBoundingClientRect(); openMenu(selected.path, anchor, { x: rect.right, y: rect.bottom + 4 })
        }} onBack={() => { setMobileDetail(false); setFocusRequest(value => value + 1) }} />
        : <div className="work-projects__detail-empty">
          <Icon name="folder-outline" size={32} /><p>{query ? t('projects.page.detailEmpty.search') : t('projects.page.detailEmpty.select')}</p>
        </div>}
    </PreviewSplit> : <div className="work-projects__empty">
      <Icon name="folder-outline" size={32} /><h2>{t('projects.page.onboarding.title')}</h2>
      <p>{t('projects.page.onboarding.desc')}</p>
    </div>}
    {remote && ready && addingRemote?.epoch === getEngineSource() && <WorkspacePathDialog
      key={addingRemote.id} action="add" history={workspaceHistory}
      onConfirm={path => registerWorkspace(path, addingRemote.epoch)}
      onClose={() => setAddingRemote(previous => previous === addingRemote ? null : previous)} />}
    {menu && menuProject && <ContextMenu key={menu.id} x={menu.x} y={menu.y} anchor={menu.anchor} items={menuItems}
      onClose={() => setMenu(current => current?.id === menu.id ? null : current)} />}
    {renaming && <PromptDialog title={t('projects.dialog.renameTitle')} label={t('projects.dialog.renameLabel')} initialValue={renaming.name} confirmLabel={t('projects.dialog.save')}
      validate={value => !value ? t('projects.dialog.renameEmpty') : value.length > 80 ? t('projects.dialog.renameTooLong') : null}
      onConfirm={value => {
        if (!mounted.current || source !== getEngineStorageKey()) throw new Error(t('projects.page.error.connectionChangedAction'))
        persist(current => ({ names: { ...current.names, [renaming.path]: value } }))
      }} onClose={() => setRenaming(null)} />}
  </section>
}

function ProjectDetail({ group, ready, controller, forkIndex, query, showDetail, onOpenTask, onNewTask, newTaskBlocked, onPin, onMenu, onBack }: {
  group: ProjectGroup; ready: boolean; query: string; showDetail: boolean; onOpenTask: (id: string, reveal?: MessageRevealTarget) => void; onPin: () => void
  onNewTask: () => void; newTaskBlocked?: string; onMenu: (anchor: HTMLButtonElement) => void; onBack: () => void
  controller: SessionTaskActionController; forkIndex: SessionForkIndex
}): JSX.Element {
  const t = useT()
  const backRef = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    // In a narrow window the navigator becomes hidden; move keyboard focus into the visible pane.
    if (showDetail && backRef.current?.getClientRects().length) backRef.current.focus()
  }, [showDetail])
  return <section className="work-project-detail" data-project-path={group.path} aria-label={t('projects.detail.aria', { name: group.name })}>
    <header className="work-project-detail__header">
      <button ref={backRef} type="button" className="work-project-detail__back" onClick={onBack}><Icon name="chevron-left" size={16} />{t('projects.detail.back')}</button>
      <div className="work-project-detail__identity">
        <span className="work-project-detail__icon"><Icon name="folder-outline" size={24} /></span>
        <div><h2>{group.name}</h2><p title={group.directory}>{group.directory}</p></div>
        <button type="button" className="work-project-detail__pin" aria-label={group.pinned ? t('projects.menu.unpin') : t('projects.menu.pin')}
          title={group.pinned ? t('projects.menu.unpin') : t('projects.menu.pin')} aria-pressed={group.pinned} onClick={onPin}>
          <Icon name="pin" size={16} />
        </button>
        <button type="button" className="work-project-detail__pin" aria-label={t('projects.detail.actionsAria')} title={t('projects.detail.actionsAria')} aria-haspopup="menu"
          onClick={event => onMenu(event.currentTarget)}><Icon name="dots-horizontal" size={16} /></button>
      </div>
      <div className="work-project-detail__metadata">
        <span>{query ? t('projects.detail.matchedTasks', { count: group.matches.length }) : t('projects.page.summary.tasks', { count: group.tasks.length })}</span>
        {group.archived && <span>{t('projects.page.filter.archived')}</span>}
        {group.updatedAt > 0 && <span>{t('projects.detail.lastUpdated', { time: formatDateTime(group.updatedAt, SHORT_DATE_TIME_OPTIONS) })}</span>}
        <button type="button" className="btn work-project-detail__new" disabled={Boolean(newTaskBlocked)} title={newTaskBlocked} onClick={onNewTask}>
          <Icon name="plus" size={14} aria-hidden="true" />{t('projects.detail.newSession')}
        </button>
      </div>
    </header>
    <TaskCollectionRows tasks={group.matches} ready={ready} controller={controller} forkIndex={forkIndex} onOpenTask={onOpenTask} empty={t('projects.detail.emptySessions')} />
  </section>
}

/** Read-only aggregate of every visible project's tasks; project actions stay on single-project details. */
function AllProjectsDetail({ groups, ready, controller, forkIndex, query, showDetail, onOpenTask, onBack }: {
  groups: ProjectGroup[]; ready: boolean; controller: SessionTaskActionController; forkIndex: SessionForkIndex
  query: string; showDetail: boolean; onOpenTask: (id: string, reveal?: MessageRevealTarget) => void; onBack: () => void
}): JSX.Element {
  const t = useT()
  const backRef = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (showDetail && backRef.current?.getClientRects().length) backRef.current.focus()
  }, [showDetail])
  // Sidebar task ordering already prioritizes pins and recency within a project.
  const tasks = useMemo(() => sortSessionSidebarTasks(groups.flatMap(group => group.matches)), [groups])
  return <section className="work-project-detail" data-all-projects="true" aria-label={t('projects.allDetail.aria')}>
    <header className="work-project-detail__header">
      <button ref={backRef} type="button" className="work-project-detail__back" onClick={onBack}><Icon name="chevron-left" size={16} />{t('projects.detail.back')}</button>
      <div className="work-project-detail__identity">
        <span className="work-project-detail__icon"><Icon name="library" size={24} /></span>
        <div><h2>{t('projects.page.allProjects')}</h2><p>{t('projects.allDetail.subtitle')}</p></div>
      </div>
      <div className="work-project-detail__metadata">
        <span>{t('projects.page.summary.projects', { count: groups.length })}</span>
        <span>{query ? t('projects.detail.matchedTasks', { count: tasks.length }) : t('projects.page.summary.tasks', { count: tasks.length })}</span>
      </div>
    </header>
    <TaskCollectionRows key={query} tasks={tasks} ready={ready} controller={controller} forkIndex={forkIndex} onOpenTask={onOpenTask}
      empty={query ? t('projects.allDetail.emptySearch') : t('projects.allDetail.emptyFilter')} />
  </section>
}

function IndependentDetail({ tasks, total, archivedCount, ready, controller, forkIndex, query, scope, onScope, showDetail, onBack, onOpenTask }: {
  tasks: SessionTask[]; total: number; archivedCount: number; ready: boolean; controller: SessionTaskActionController; forkIndex: SessionForkIndex; query: string
  scope: 'current' | 'archived'; onScope: (scope: 'current' | 'archived') => void; showDetail: boolean
  onBack: () => void; onOpenTask: (id: string, reveal?: MessageRevealTarget) => void
}): JSX.Element {
  const t = useT()
  const backRef = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (showDetail && backRef.current?.getClientRects().length) backRef.current.focus()
  }, [showDetail])
  return <section className="work-project-detail work-independent-detail" data-independent-sessions="true" aria-label={t('projects.page.standalone.title')}>
    <header className="work-project-detail__header">
      <button ref={backRef} type="button" className="work-project-detail__back" onClick={onBack}>
        <Icon name="chevron-left" size={16} />{t('projects.detail.back')}
      </button>
      <div className="work-project-detail__identity">
        <span className="work-project-detail__icon"><Icon name="chat" size={24} /></span>
        <div><h2>{t('projects.page.standalone.title')}</h2><p>{t('projects.page.standalone.subtitle')}</p></div>
        <Select ariaLabel={t('projects.standaloneDetail.scopeAria')} value={scope} options={[{ value: 'current', label: t('projects.standaloneDetail.scopeCurrent') }, { value: 'archived', label: t('projects.standaloneDetail.scopeArchived') }]}
          onChange={value => onScope(value === 'archived' ? 'archived' : 'current')} width={160} align="end" className="work-independent-detail__scope" />
      </div>
      <div className="work-project-detail__metadata">
        <span>{query ? t('projects.page.standalone.matchedSessions', { count: tasks.length }) : t('projects.standaloneDetail.sessionCount', { count: total })}</span>
        <span>{scope === 'archived' ? t('projects.page.filter.archived') : t('projects.standaloneDetail.activeFirst')}</span>
      </div>
    </header>
    <TaskCollectionRows key={`${scope}:${query}`} tasks={tasks} ready={ready} controller={controller} forkIndex={forkIndex} onOpenTask={onOpenTask}
      empty={query ? t('projects.standaloneDetail.emptySearch') : scope === 'archived' ? t('projects.standaloneDetail.emptyArchived')
        : archivedCount ? t('projects.standaloneDetail.emptyCurrentWithArchived') : t('projects.standaloneDetail.empty')} />
  </section>
}

function TaskCollectionRows({ tasks, ready, controller, forkIndex, onOpenTask, empty }: {
  tasks: SessionTask[]; ready: boolean; controller: SessionTaskActionController; forkIndex: SessionForkIndex; onOpenTask: (id: string, reveal?: MessageRevealTarget) => void; empty?: string
}): JSX.Element {
  const t = useT()
  const [count, setCount] = useState(SESSION_TASK_PAGE_SIZE)
  const listRef = useRef<HTMLUListElement>(null)
  const pendingFocus = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (pendingFocus.current === null) return
    listRef.current?.querySelectorAll<HTMLButtonElement>('.work-project-task')[pendingFocus.current]?.focus()
    pendingFocus.current = null
  }, [count])
  return <>
    <div className="work-project-detail__columns" aria-hidden="true"><span>{t('projects.columns.session')}</span><span>{t('projects.columns.status')}</span><span>{t('projects.columns.updatedAt')}</span></div>
    <div className="work-projects__task-scroll">
      <ul ref={listRef} className="work-project-detail__tasks">
        {tasks.slice(0, count).map(task => <li key={task.id}><ProjectTask task={task} ready={ready} controller={controller} forkIndex={forkIndex} onOpen={onOpenTask} /></li>)}
      </ul>
      {!tasks.length && empty && <p className="work-independent-detail__empty" role="status">{empty}</p>}
      {tasks.length > count && <button type="button" className="work-project-detail__more"
        onClick={event => { if (event.detail === 0) pendingFocus.current = count; setCount(value => value + SESSION_TASK_PAGE_SIZE) }}>
        {t('projects.taskList.showMore', { shown: count, total: tasks.length })}<Icon name="chevron-down" size={14} />
      </button>}
    </div>
  </>
}

function ProjectTask({ task, ready, controller, forkIndex, onOpen }: {
  task: SessionTask; ready: boolean; controller: SessionTaskActionController; forkIndex: SessionForkIndex; onOpen: (id: string, reveal?: MessageRevealTarget) => void
}): JSX.Element {
  const t = useT()
  const date = new Date(task.updatedAt)
  const { items, dialogs } = useSessionTaskActions(task, controller, { forkIndex, onOpenTask: onOpen })
  const forkParent = resolveForkParent(task, forkIndex)
  const forkChildren = getForkChildren(task.id, forkIndex)
  const [menu, setMenu] = useState<{ id: number; x: number; y: number; anchor: HTMLElement; closing?: boolean; fromButton?: boolean } | null>(null)
  const menuSequence = useRef(0)
  const detail = useHoverDetail({ enabled: !menu, label: t('projects.task.detailAria'), content: <div className="work-project-task-detail">
    <strong>{task.title}</strong>
    {forkParent ? <p className="work-project-task-detail__fork">{forkParent.parentTask
      ? t('projects.task.forkedFrom', { title: forkParent.parentTitle })
      : t('projects.task.forkedFromDeleted', { title: forkParent.parentTitle })}</p> : null}
    {forkChildren.length > 0 ? <p className="work-project-task-detail__fork">{t('projects.task.forkChildren', { count: forkChildren.length })}</p> : null}
    <div><TaskStatus task={task} ready={ready} /><span>{t('projects.task.updatedAt', { time: formatDateTime(date, FULL_DATE_TIME_OPTIONS) })}</span></div>
  </div> })
  return <>
    <div className="work-project-task-row" data-menu-open={Boolean(menu) || undefined}
      data-fork-origin={task.forkedFrom?.sourceSessionId || undefined}
      data-fork-count={forkChildren.length || undefined}
      onContextMenu={event => {
        if (!event.currentTarget.contains(event.target as Node)) return
        event.preventDefault(); event.stopPropagation()
        const anchor = event.currentTarget.querySelector<HTMLButtonElement>('.work-project-task')!
        setMenu({ id: ++menuSequence.current, x: event.clientX, y: event.clientY, anchor })
      }}
      onKeyDown={event => {
        if (!event.currentTarget.contains(event.target as Node)) return
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
        event.preventDefault(); event.stopPropagation()
        const anchor = event.target instanceof HTMLButtonElement ? event.target : detail.triggerProps.ref.current
        if (!anchor) return
        const rect = anchor.getBoundingClientRect()
        setMenu({ id: ++menuSequence.current, x: rect.left, y: rect.bottom + 4, anchor })
      }}>
      <button {...detail.triggerProps} type="button" className="work-project-task" data-task-id={task.id}
        aria-label={t('projects.task.openAria', { title: task.title })} aria-haspopup="menu" aria-expanded={Boolean(menu && !menu.closing)} aria-keyshortcuts="Shift+F10"
        onClick={() => onOpen(task.id)}>
        <span className="work-project-task__title">
          {forkParent ? <Icon name="source-branch" size={13} className="work-project-task__fork-icon" aria-hidden="true" /> : null}
          <span className="work-project-task__title-text">{task.title}</span>
          {forkChildren.length > 0 ? <span className="work-project-task__fork-count" aria-hidden="true">
            <Icon name="source-branch" size={11} />
            <span>{forkChildren.length}</span>
          </span> : null}
        </span><TaskStatus task={task} ready={ready} />
        <time dateTime={date.toISOString()}>{formatDateTime(date, SHORT_DATE_TIME_OPTIONS)}</time>
      </button>
      <button type="button" className="work-project-task__menu" title={t('projects.task.menuTitle')} aria-label={t('projects.task.menuAria', { title: task.title })}
        aria-haspopup="menu" aria-expanded={Boolean(menu && !menu.closing)} onClick={event => {
          if (menu && !menu.closing && menu.fromButton) { setMenu(null); return }
          const anchor = event.currentTarget, rect = anchor.getBoundingClientRect()
          setMenu({ id: ++menuSequence.current, x: rect.right, y: rect.bottom + 4, anchor, fromButton: true })
        }}><Icon name="dots-horizontal" size={16} /></button>
    </div>
    {menu && <ContextMenu key={menu.id} x={menu.x} y={menu.y} anchor={menu.anchor} closeOnAnchorPointerDown={!menu.fromButton} items={items}
      onDismiss={() => setMenu(current => current?.id === menu.id ? { ...current, closing: true } : current)}
      onClose={() => setMenu(current => current?.id === menu.id ? null : current)} />}
    {detail.tooltip}
    {dialogs}
  </>
}
