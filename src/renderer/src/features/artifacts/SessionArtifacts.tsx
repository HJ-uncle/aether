import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX, type KeyboardEvent } from 'react'
import type { EngineFileChange } from '@shared/ipc'
import type { ChatMessage, ToolActivity } from '@renderer/core/engine/useChat'
import { getChange, requestOrThrow } from '@renderer/core/engine/client'
import { deferredChangeContentKey, hydrateDeferredChange, watchChangeContent } from './deferred-change'
import { getEngineSource, getExpectedEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import { getRevertReport, subscribeReverts } from '@renderer/core/engine/change-revert'
import { useWorkbenchVisible } from '@renderer/core/platform/workbench-visibility'
import { requestSessionPreview } from '@renderer/core/workbench/preview-request'
import { sessionWorkspaceContext } from '@renderer/core/workspace/fs-client'
import { subscribeFileMutations } from '@renderer/core/workspace/file-mutation-events'
import { Icon } from '@renderer/ui/icons'
import { DismissButton, useDismissedValue } from '@renderer/ui/InlineNotice'
import { PreviewSplit } from '@renderer/ui/PreviewSplit'
import { Spinner } from '@renderer/ui/ui-primitives'
import { Select } from '@renderer/ui/Select'
import { Popover } from '@renderer/ui/Popover'
import { FILE_TREE_ROW_HEIGHT, FileTreeRow } from '../explorer/FileTreeRow'
import {
  computeArtifactRevealScrollTop,
  computeArtifactTreeWindow,
  resolveArtifactTreeKeyAction
} from './artifact-tree-virtual'
import { FileGlyph } from '../explorer/FileGlyph'
import { SnapshotPreview } from '../editor/SnapshotPreview'
import { FileChangeCard } from '../conversation/shared/FileChangeCard'
import { diffApproximationHint } from '../conversation/shared/diff'
import { getLocale, t, useT } from '@renderer/core/i18n'
import { ChangeReviewActions } from './ChangeReviewActions'
import { ArtifactPanel, type ArtifactPanelProps } from './ArtifactPanel'
import { PreviewHeaderTargets } from '../documents/preview-controls'
import { sessionProgressRetryDelay } from '../conversation/progress-state'
import { sessionFileChangeCode, sessionFilePrefersPreview } from './file-change-presentation'
import { sessionChangePathKey } from './file-changes'
import {
  ARTIFACT_PROJECTION_NOTICES, artifactChangeStats, artifactChangeStatus, artifactDiffViewKey, artifactFileIsDeleted, artifactSelectionAvailable, artifactToolRevision,
  artifactViews,
  artifactChangeTurnScope, artifactTurnScopeKey, buildArtifactTurnOptions,
  buildSessionArtifactFiles, buildSessionArtifactTree, currentArtifactForFile, defaultArtifactView, ownedArtifactChanges, resolveArtifactChoice,
  filterSessionArtifactFiles, reconcileArtifactChanges, sameArtifactChange, scopeArtifactChanges, searchArtifactFiles,
  type SessionArtifactChoice, type SessionArtifactDetailView, type SessionArtifactSelection, type SessionArtifactTreeNode,
  type SessionArtifactTurnOption, type SessionArtifactTurnScope, type SessionArtifactView, type SessionArtifactFile
} from './session-artifacts'
import './session-artifacts.css'

export type { SessionArtifactSelection } from './session-artifacts'

export interface SessionArtifactsProps {
  sessionId: string
  workspacePath?: string | null
  ready: boolean
  streaming: boolean
  active?: boolean
  tools: ToolActivity[]
  messages: ChatMessage[]
  selection: SessionArtifactSelection | null
  onBackToResults?: () => void
  onOpenCurrentFile: (path: string) => void
  onAddToConversation?: ArtifactPanelProps['onAddToConversation']
}

/** The change ledger owns this tree. Browsing older chat pages cannot remove
 * files, and a file shared by two tasks cannot lend either task its history. */
export const SessionArtifacts = memo(function SessionArtifacts(props: SessionArtifactsProps): JSX.Element {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  return <ScopedSessionArtifacts key={JSON.stringify([source, props.sessionId, props.workspacePath])} {...props} source={source} />
})

function selectionKey(selection: SessionArtifactSelection | null): string {
  return JSON.stringify(selection ? [selection.sessionId, selection.changeId, selection.path, selection.view, selection.turnScope, selection.revision] : null)
}

function sameUserTurnMessages(previous: readonly ChatMessage[], next: readonly ChatMessage[]): boolean {
  if (previous.length !== next.length) return false
  for (let i = 0; i < previous.length; i++) {
    const a = previous[i], b = next[i]
    if (a === b) continue
    if (a.id !== b.id || a.createdAt !== b.createdAt || a.conversationId !== b.conversationId ||
      a.run?.sessionId !== b.run?.sessionId || a.run?.turnId !== b.run?.turnId ||
      a.content !== b.content || a.attachments !== b.attachments) return false
  }
  return true
}

function ChangeCount({ view }: { view: SessionArtifactView | null }): JSX.Element {
  const t = useT()
  if (!view) return <></>
  const stats = view.change.kind === 'delete' ? null : artifactChangeStats(view.change)
  const scopeLabel = view.scope === 'turn' ? t('artifacts.session.scopeLabelTurn') : view.scope === 'net' ? t('artifacts.session.scopeLabelNet') : t('artifacts.session.scopeLabelOperation')
  const code = sessionFileChangeCode(view.change)
  const statusLabel = code === 'U' ? t('artifacts.session.changeKind.added') : code === 'D' ? t('artifacts.session.changeKind.deleted') : t('artifacts.session.changeKind.modified')
  return stats && (stats.added > 0 || stats.removed > 0) ? <span className="work-session-artifacts__count" title={`${scopeLabel}${stats.approximate ? ` · ${diffApproximationHint()}` : ''}`} aria-label={t(stats.approximate ? 'artifacts.session.changeCountAriaApprox' : 'artifacts.session.changeCountAria', { scope: scopeLabel, added: stats.added, removed: stats.removed })}>
    {stats.added > 0 ? <b>{stats.approximate ? '≈' : ''}+{stats.added}</b> : null}
    {stats.removed > 0 ? <i>{stats.approximate ? '≈' : ''}-{stats.removed}</i> : null}
  </span> : <span className="work-session-artifacts__file-status" data-file-status={code} title={t('artifacts.session.changeStatusLabel', { scope: scopeLabel, status: statusLabel })} aria-label={t('artifacts.session.changeStatusLabel', { scope: scopeLabel, status: statusLabel })}>{code}</span>
}

function DeletedArtifact({ path }: { path: string }): JSX.Element {
  const t = useT()
  return <div className="work-session-artifacts__deleted" role="status">
    <FileGlyph name={path} size={24} /><strong>{t('artifacts.session.deletedTitle')}</strong><span>{t('artifacts.session.deletedDescription')}</span>
  </div>
}

function choiceFor(file: SessionArtifactFile, view = defaultArtifactView(file)): SessionArtifactChoice {
  return { kind: 'view', fileKey: file.key, scope: view.scope, changeId: view.change.id }
}

function turnOptionLabel(option: SessionArtifactTurnOption): string {
  const time = option.createdAt ? new Date(option.createdAt).toLocaleString() : ''
  if (!time) return option.summary
  return option.timeSource === 'change'
    ? t('artifacts.session.turnOptionWithFirstChange', { summary: option.summary, time })
    : t('artifacts.session.turnOptionWithTime', { summary: option.summary, time })
}

function findRenderedTreeItem(container: HTMLElement, rowKey: string): HTMLElement | null {
  for (const element of container.querySelectorAll<HTMLElement>('[role="treeitem"]')) {
    if (element.dataset.rowKey === rowKey) return element
  }
  return null
}

// Assistant tokens and refresh indicators do not change the tree. Keep its rows
// outside that render path so an open, large result list stays responsive.
const ArtifactTree = memo(function ArtifactTree({ rows, collapsed, selectedFile, selectedView, active, selectionRevision, onSelect, onToggle }: {
  rows: SessionArtifactTreeNode[]
  collapsed: ReadonlySet<string>
  selectedFile: SessionArtifactFile | undefined
  selectedView: SessionArtifactView | null
  active: boolean
  selectionRevision: number | undefined
  onSelect: (file: SessionArtifactFile) => void
  onToggle: (node: SessionArtifactTreeNode, expand?: boolean) => void
}): JSX.Element {
  const t = useT()
  const locale = getLocale()
  const treeRef = useRef<HTMLDivElement>(null)
  const lastRevealed = useRef('')
  const pendingFocusKey = useRef<string | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(0)

  const rowIndexByKey = useMemo(() => {
    const map = new Map<string, number>()
    rows.forEach((node, index) => map.set(node.key, index))
    return map
  }, [rows])

  useLayoutEffect(() => {
    const container = treeRef.current
    if (!container) return
    const syncViewport = (): void => {
      const nextHeight = container.clientHeight
      setViewportHeight(prev => prev === nextHeight ? prev : nextHeight)
      // A hidden pane reports a zero scroll offset; read the retained offset only when visible.
      if (nextHeight > 0) setScrollTop(container.scrollTop)
    }
    syncViewport()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(syncViewport)
    observer.observe(container)
    return () => observer.disconnect()
  }, [active])

  useLayoutEffect(() => {
    const container = treeRef.current
    if (!container?.clientHeight) return
    setScrollTop(container.scrollTop)
  }, [rows.length])

  const treeWindow = useMemo(
    () => computeArtifactTreeWindow(rows.length, scrollTop, viewportHeight, FILE_TREE_ROW_HEIGHT),
    [rows.length, scrollTop, viewportHeight]
  )
  const visibleRows = useMemo(
    () => treeWindow.virtual ? rows.slice(treeWindow.start, treeWindow.end) : rows,
    [rows, treeWindow.virtual, treeWindow.start, treeWindow.end]
  )

  const handleScroll = useCallback((): void => {
    const container = treeRef.current
    if (!container) return
    const nextScrollTop = container.scrollTop
    setScrollTop(prev => prev === nextScrollTop ? prev : nextScrollTop)
  }, [])

  // Toggling visibility only changes the reveal effect. Reuse the row elements
  // too, so returning to a retained tab does not render every file again.
  const content = useMemo(() => {
    const activate = (node: SessionArtifactTreeNode): void => { if (node.file) onSelect(node.file); else onToggle(node) }
    return visibleRows.map(node => <FileTreeRow key={node.key} dataRowKey={node.key} name={node.name} path={node.file?.path ?? node.name} depth={node.depth}
      isDirectory={!node.file} isExpanded={!collapsed.has(node.key)} isSelected={Boolean(node.file && selectedFile?.key === node.file.key)}
      indentGuides
      title={node.file ? t('artifacts.session.treeFileTitle', { path: node.file.displayPath, count: node.file.operations.length }) : node.name}
      onClick={() => activate(node)} onActivate={() => activate(node)}
      trailing={node.file ? <ChangeCount view={selectedFile?.key === node.file.key ? selectedView : defaultArtifactView(node.file)} /> : null} />)
  }, [visibleRows, collapsed, selectedFile, selectedView, onSelect, onToggle, locale, t])

  const treeKeys = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    const activeItem = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[role="treeitem"]')
    const activeKey = activeItem?.dataset.rowKey
    if (!activeKey) return
    const index = rowIndexByKey.get(activeKey)
    if (index === undefined) return
    event.preventDefault()

    const action = resolveArtifactTreeKeyAction(rows, collapsed, index, event.key)
    if (!action) return
    if (action.kind === 'toggle') {
      onToggle(action.node, action.expand)
      return
    }

    const container = treeRef.current
    if (!container) return
    const nextScrollTop = computeArtifactRevealScrollTop(action.index, container.scrollTop, container.clientHeight, FILE_TREE_ROW_HEIGHT)
    if (nextScrollTop !== null) {
      container.scrollTop = nextScrollTop
      setScrollTop(nextScrollTop)
    }
    const renderedTarget = findRenderedTreeItem(container, action.node.key)
    if (renderedTarget) {
      pendingFocusKey.current = null
      renderedTarget.focus({ preventScroll: true })
    } else {
      pendingFocusKey.current = action.node.key
    }
  }

  useLayoutEffect(() => {
    const targetKey = pendingFocusKey.current
    const container = treeRef.current
    if (!targetKey || !container) return
    if (!rowIndexByKey.has(targetKey)) {
      pendingFocusKey.current = null
      return
    }
    const renderedTarget = findRenderedTreeItem(container, targetKey)
    if (!renderedTarget) return
    pendingFocusKey.current = null
    renderedTarget.focus({ preventScroll: true })
  }, [visibleRows, rowIndexByKey])

  useEffect(() => {
    if (!selectedFile) { lastRevealed.current = ''; return }
    if (!active) return
    const revealKey = JSON.stringify([selectedFile.key, selectionRevision])
    if (lastRevealed.current === revealKey) return
    const container = treeRef.current
    if (!container) return
    const selectedIndex = rows.findIndex(node => node.file?.key === selectedFile.key)
    if (selectedIndex < 0) return

    // Reveal inside the list only; scrollIntoView can also move pane ancestors.
    const clientHeight = container.clientHeight
    if (clientHeight <= 0) return
    lastRevealed.current = revealKey
    const nextScrollTop = computeArtifactRevealScrollTop(selectedIndex, container.scrollTop, clientHeight, FILE_TREE_ROW_HEIGHT)
    if (nextScrollTop !== null) {
      container.scrollTop = nextScrollTop
      setScrollTop(nextScrollTop)
    }
  }, [active, rows, selectedFile?.key, selectionRevision, viewportHeight])

  return <div ref={treeRef} className="work-session-artifacts__tree" role="tree" aria-label={t('artifacts.session.fileTreeAria')}
    data-virtualized={treeWindow.virtual ? 'true' : 'false'} onScroll={handleScroll} onKeyDown={treeKeys}>
    {treeWindow.topSpacer > 0 ? <div aria-hidden="true" style={{ height: treeWindow.topSpacer }} /> : null}
    {content}
    {treeWindow.bottomSpacer > 0 ? <div aria-hidden="true" style={{ height: treeWindow.bottomSpacer }} /> : null}
  </div>
})

function ScopedSessionArtifacts({ sessionId, workspacePath: workspaceHint, ready, streaming, active = true, tools, messages, selection, onBackToResults, onOpenCurrentFile, onAddToConversation, source }: SessionArtifactsProps & { source: number }): JSX.Element {
  const t = useT()
  const locale = getLocale()
  const visible = useWorkbenchVisible()
  const enabled = Boolean(sessionId && ready && active && visible)
  const [records, setRecords] = useState<EngineFileChange[]>([])
  const [net, setNet] = useState<EngineFileChange[]>([])
  const [loaded, setLoaded] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [changeError, setError] = useState('')
  const [workspacePath, setWorkspacePath] = useState<string | null>(null)
  const [workspacePending, setWorkspacePending] = useState(true)
  const [workspaceError, setWorkspaceError] = useState('')
  const error = workspaceError || changeError
  const errorNotice = useDismissedValue(error || null, sessionId)
  const [refreshRevision, setRefreshRevision] = useState(0)
  const [choice, setChoice] = useState<SessionArtifactChoice | null>(() => selection?.sessionId === sessionId ? { kind: 'request', request: selection } : null)
  const [detailView, setDetailView] = useState<SessionArtifactDetailView | null>(selection?.sessionId === sessionId ? selection.view ?? (selection.changeId ? 'operation' : null) : null)
  const [requestWaiting, setRequestWaiting] = useState(false)
  const [turnScope, setTurnScope] = useState<SessionArtifactTurnScope>({ kind: 'session' })
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [previewToolbar, setPreviewToolbar] = useState<HTMLDivElement | null>(null)
  const [previewActions, setPreviewActions] = useState<HTMLDivElement | null>(null)
  const [previewTitle, setPreviewTitle] = useState<HTMLSpanElement | null>(null)
  const lastSelection = useRef('')
  const report = useSyncExternalStore(subscribeReverts, () => getRevertReport(sessionId))
  const revision = useMemo(() => artifactToolRevision(sessionId, tools), [sessionId, tools])
  const refresh = useCallback(() => setRefreshRevision(value => value + 1), [])
  const requested = choice?.kind === 'request' && choice.request.path ? choice.request : null
  const requestKey = selectionKey(requested)

  useEffect(() => {
    if (!enabled) return
    let alive = true
    let failures = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const current = (): boolean => alive && source === getEngineSource()
    const resolveWorkspace = async (): Promise<void> => {
      setWorkspacePending(true)
      try {
        // The same read-only resolver owns the workspace tree. A persisted
        // task hint may be absent or stale; it must never define this tree.
        const context = await sessionWorkspaceContext(sessionId, workspaceHint)
        if (!current()) return
        setWorkspacePath(context.root)
        setWorkspaceError('')
      } catch (reason) {
        if (!current()) return
        setWorkspaceError(reason instanceof Error ? reason.message : String(reason))
        timer = setTimeout(() => { void resolveWorkspace() }, sessionProgressRetryDelay(++failures))
      } finally { if (current()) setWorkspacePending(false) }
    }
    void resolveWorkspace()
    return () => { alive = false; if (timer) clearTimeout(timer) }
  }, [enabled, source, sessionId, workspaceHint, refreshRevision])

  useLayoutEffect(() => {
    const next = selectionKey(selection)
    if (lastSelection.current === next) return
    lastSelection.current = next
    if (!selection || selection.sessionId !== sessionId) return
    setChoice(selection.path ? { kind: 'request', request: selection } : null)
    setDetailView(selection.view ?? (selection.changeId ? 'operation' : null))
    setRequestWaiting(Boolean(selection.path))
    setQuery('')
    setTurnScope(selection.turnScope ?? { kind: 'session' })
    setCollapsed(new Set())
    refresh()
  }, [selection, sessionId, refresh])

  useLayoutEffect(() => {
    if (choice?.kind !== 'request' || !choice.request.changeId || choice.request.turnScope) return
    const requested = records.find(change => change.id === choice.request.changeId)
    if (!requested) return
    const owner = artifactChangeTurnScope(requested)
    setTurnScope(previous => artifactTurnScopeKey(previous) === artifactTurnScopeKey(owner) ? previous : owner)
  }, [choice, records])

  const workspacePathRef = useRef(workspacePath)
  workspacePathRef.current = workspacePath
  const userMessagesRef = useRef<ChatMessage[]>([])
  const userMessages = useMemo(() => {
    const next = messages.filter(message => message.role === 'user' && (!message.run || message.run.sessionId === sessionId))
    if (sameUserTurnMessages(userMessagesRef.current, next)) return userMessagesRef.current
    userMessagesRef.current = next
    return next
  }, [messages, sessionId])

  useEffect(() => {
    if (!enabled) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = subscribeFileMutations(event => {
      if (event.source !== source || event.sessionId !== sessionId) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => { refresh() }, 250)
    })
    return () => {
      unsubscribe()
      if (timer) clearTimeout(timer)
    }
  }, [enabled, source, sessionId, refresh])

  useEffect(() => {
    if (!enabled) return
    setRequestWaiting(Boolean(requested))
    let alive = true
    let failures = 0
    let missingAttempts = 0
    let loadSeq = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const expectedEngine = getExpectedEngine()
    const current = (seq: number): boolean => alive && seq === loadSeq && source === getEngineSource()
    const load = async (): Promise<void> => {
      const seq = ++loadSeq
      setSyncing(true)
      try {
        const [history, pending] = await Promise.all([
          requestOrThrow<unknown>({ method: 'GET', path: '/changes', query: { sessionId, initialDisplay: '1' }, expectedEngine }),
          requestOrThrow<unknown>({ method: 'GET', path: '/changes', query: { sessionId, initialDisplay: '1', status: 'pending', view: 'net' }, expectedEngine })
        ])
        if (!current(seq)) return
        if (!Array.isArray(history) || !Array.isArray(pending)) throw new Error(t('artifacts.session.invalidResponse'))
        const log = ownedArtifactChanges(sessionId, history)
        setRecords(previous => reconcileArtifactChanges(previous, log))
        const nextNet = ownedArtifactChanges(sessionId, pending).filter(change => change.status === 'pending')
        setNet(previous => reconcileArtifactChanges(previous, nextNet))
        setLoaded(true)
        setError('')
        failures = 0
        const missing = requested && !artifactSelectionAvailable(sessionId, log, requested, workspacePathRef.current)
        const waiting = Boolean(missing && ++missingAttempts < 4)
        setRequestWaiting(waiting)
        // Poll only while waiting for a just-clicked receipt or during an active
        // stream; idle sessions refresh on tab re-entry, tool/file events or manual reload.
        if (waiting || streaming) timer = setTimeout(() => { void load() }, waiting ? 1000 : 4000)
      } catch (reason) {
        if (!current(seq)) return
        if (++missingAttempts >= 4) setRequestWaiting(false)
        setError(reason instanceof Error ? reason.message : String(reason))
        timer = setTimeout(() => { void load() }, sessionProgressRetryDelay(++failures))
      } finally { if (current(seq)) setSyncing(false) }
    }
    void load()
    return () => { alive = false; if (timer) clearTimeout(timer) }
  }, [enabled, source, sessionId, streaming, revision, report, refreshRevision, requestKey])

  const turnOptions = useMemo(() => buildArtifactTurnOptions(sessionId, userMessages, records, net, workspacePath), [sessionId, userMessages, records, net, workspacePath, locale])
  const scopedChanges = useMemo(() => scopeArtifactChanges(sessionId, records, net, turnScope), [sessionId, records, net, turnScope])
  const scopedFiles = useMemo(() => {
    if (!workspacePath) return []
    const files = buildSessionArtifactFiles(sessionId, scopedChanges.records, scopedChanges.net, workspacePath, turnScope.kind === 'turn' ? turnScope.turnId : undefined)
    const preserveKey = requested?.path && (requested.changeId || requested.view === 'operation')
      ? sessionChangePathKey(requested.path, workspacePath) : undefined
    return filterSessionArtifactFiles(files, preserveKey)
  }, [sessionId, scopedChanges, workspacePath, requested, turnScope])
  const files = useMemo(() => searchArtifactFiles(scopedFiles, query), [scopedFiles, query])
  const batchRecords = useMemo(() => files.flatMap(file => file.operations), [files])
  // A whole-turn rollback must not inherit the search filter or net projections.
  const turnRecords = scopedChanges.records
  const uncombinedIds = useMemo(() => new Set(scopedChanges.uncombinedChangeIds), [scopedChanges])
  const tree = useMemo(() => buildSessionArtifactTree(files), [files])
  const selected = useMemo(() => resolveArtifactChoice(files, sessionId, choice, workspacePath), [files, sessionId, choice, workspacePath])
  const rows = useMemo(() => {
    const result: SessionArtifactTreeNode[] = []
    // A single-child folder chain adds indentation without offering a choice.
    // Compact its label so real file names retain the sidebar's reading width.
    const visit = (nodes: SessionArtifactTreeNode[], depth = 0): void => { for (const node of nodes) {
      let tail = node
      const names = [node.name]
      while (!tail.file && tail.children.length === 1 && !tail.children[0].file) {
        tail = tail.children[0]
        names.push(tail.name)
      }
      const row = { ...node, name: names.join('/'), depth, children: tail.children }
      result.push(row)
      if (!collapsed.has(row.key)) visit(row.children, depth + 1)
    } }
    visit(tree)
    return result
  }, [tree, collapsed])
  const selectedFile = selected?.file
  const currentDeleted = useMemo(() => Boolean(selectedFile && artifactFileIsDeleted(sessionId, selectedFile.path, records, workspacePath)), [sessionId, selectedFile, records, workspacePath])
  const prefersPreview = Boolean(selectedFile && sessionFilePrefersPreview(selectedFile.path))
  // Documents open in the readable current-file view, explicitly labeled as
  // such. Text still defaults to the turn's snapshot; explicit history wins.
  const displayedView = detailView ?? (prefersPreview ? 'current' : turnScope.kind === 'turn' ? 'turn'
    : !selectedFile?.net.length ? 'current' : 'net')
  const selectedView = displayedView === 'current' || requested?.changeId && !selected?.view ? null : selected?.view?.scope === displayedView ? selected.view
    : selectedFile && artifactViews(selectedFile, displayedView)[0]
      ? { scope: displayedView, change: artifactViews(selectedFile, displayedView)[0] } : null
  const actionsDisabled = !enabled || Boolean(error) || !loaded || !workspacePath || workspacePending
  const missingRequested = Boolean(requested && (!selectedFile || requested.changeId && !selected?.view))
  // Scope details to the visible selection, never to all rows in the tree. Key
  // hydration by immutable content endpoints instead of object identity so
  // background polls and unrelated file writes never unmount or jump the diff.
  // Binary records aren't deferred text. Only the selected history view may
  // request verified preview bytes; legacy records have no byte versions.
  const selectedChange = enabled && !missingRequested ? selectedView?.change : null
  const deferred = selectedChange && (prefersPreview
    ? [selectedChange.oldHash, selectedChange.newHash].some(hash => hash?.startsWith('sha256:'))
    : selectedChange.deferredContent) ? selectedChange : null
  const deferredKey = deferred ? deferredChangeContentKey(sessionId, deferred) : null
  const deferredRef = useRef(deferred)
  deferredRef.current = deferred
  const selectedDiffKey = selectedFile && selectedView
    ? artifactDiffViewKey(turnScope, selectedFile.key, selectedView)
    : null
  const [detail, setDetail] = useState<{ key: string; diffKey: string | null; value?: EngineFileChange } | null>(null)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const request = deferredRef.current
    if (!deferredKey || !request || source !== getEngineSource()) return
    const targetDiffKey = selectedDiffKey
    const ids = request.changeIds ?? [request.id]
    const read = prefersPreview ? (sessionId: string, id: string) => requestOrThrow<EngineFileChange>({
      method: 'GET', path: `/changes/${encodeURIComponent(id)}`,
      query: { sessionId, preview: ids.length === 1 ? 'both' : id === ids[0] ? 'before' : 'after' }
    }) : getChange
    return watchChangeContent(sessionId, { ...request, deferredContent: true }, read, value => {
      if (source === getEngineSource()) setDetail({ key: deferredKey, diffKey: targetDiffKey, value })
    })
  }, [deferredKey, retry, sessionId, source, selectedDiffKey, prefersPreview])
  const result = deferredKey && detail?.key === deferredKey ? detail : null
  // While the same continuous turn/net diff extends in the background, retain
  // the last hydrated snapshot so the viewport updates in place without flashing.
  const carriedDetail = !prefersPreview && !result && deferredKey && selectedDiffKey && detail?.value && detail.diffKey === selectedDiffKey ? detail : null
  const stableDisplayViewRef = useRef<SessionArtifactView | null>(null)
  const displayView = useMemo<SessionArtifactView | null>(() => {
    if (!selectedView) {
      stableDisplayViewRef.current = null
      return null
    }
    const candidateChange = result?.value
      ? hydrateDeferredChange(selectedView.change, result.value)
      : carriedDetail?.value
        ? carriedDetail.value
        : selectedView.change
    const previous = stableDisplayViewRef.current
    if (previous && previous.scope === selectedView.scope && sameArtifactChange(previous.change, candidateChange)) {
      return previous
    }
    const next: SessionArtifactView = { scope: selectedView.scope, change: candidateChange }
    stableDisplayViewRef.current = next
    return next
  }, [selectedView, result, carriedDetail])
  const retryDeferredDetail = useCallback((): void => {
    setDetail(previous => previous && previous.key === deferredKey && !previous.value ? null : previous)
    setRetry(value => value + 1)
  }, [deferredKey])
  const diffFileContext = useMemo(() => ({ sessionId, workspaceRoot: workspacePath }), [sessionId, workspacePath])
  const snapshot = displayView?.change
  // Never substitute disk bytes for a historical version. Only the selected
  // file may fall back to a separately labelled, read-only current preview.
  const missingSnapshot = snapshot && !prefersPreview && !snapshot.deferredContent && (
    snapshot.truncated || (snapshot.kind !== 'delete' && snapshot.newContent == null) ||
    (sessionFileChangeCode(snapshot) !== 'U' && snapshot.oldContent == null)
  )
  const detailFailed = Boolean(deferred && result && !result.value)
  const preview = result?.value?.snapshotPreview
  const fallback = !prefersPreview && !currentDeleted && (missingSnapshot || detailFailed)
  const requestNotice = requestWaiting || !loaded ? t('artifacts.session.syncingRequested') : t('artifacts.session.requestedNotFound')
  const batchLabel = `${turnScope.kind === 'session' ? t('artifacts.session.scopeSession') : turnScope.kind === 'turn' ? t('artifacts.session.scopeCurrentTurn') : t('artifacts.session.scopeUnassociated')}${query.trim() ? t('artifacts.session.filteredSuffix') : ''}`
  const uncombinedCount = selectedFile?.operations.filter(change => uncombinedIds.has(change.id)).length ?? 0
  const selectedTurn = turnOptions.find(option => option.key === artifactTurnScopeKey(turnScope))
  const selectedVersions = selectedFile && selectedView ? artifactViews(selectedFile, selectedView.scope) : []
  const selectedVersionIndex = selectedView ? selectedVersions.findIndex(change => change.id === selectedView.change.id) : -1
  const viewDescription = displayedView === 'current' ? t('artifacts.session.viewDescCurrent')
    : displayedView === 'turn' ? t('artifacts.session.viewDescTurn')
    : uncombinedCount ? t('artifacts.session.viewDescUncombined')
      : !selectedFile?.net.length ? t('artifacts.session.viewDescNoPendingNet')
        : displayedView === 'net' ? t('artifacts.session.viewDescNet') : t('artifacts.session.viewDescOperation')
  const currentArtifact = useMemo(() => selectedFile ? currentArtifactForFile(selectedFile) : null, [selectedFile])
  const reviewContext = JSON.stringify([selectedFile?.key, displayedView, selectedView?.scope, selectedView?.change.id, artifactTurnScopeKey(turnScope), query])
  const currentReviewContext = useRef(reviewContext)
  currentReviewContext.current = reviewContext
  const refreshSelectedFile = (): void => {
    if (source !== getEngineSource()) return
    if (selectedFile) requestSessionPreview(source, sessionId, selectedFile.path, workspacePath)
    refresh()
  }
  const refreshReview = (): void => {
    if (source !== getEngineSource()) return
    // Completion retains the reviewed version only while that same context is
    // still visible. Switching files, filters or views owns the newer choice.
    if (currentReviewContext.current === reviewContext && selectedFile && selectedView) {
      if (selectedView.scope === 'turn') {
        setDetailView('turn')
        refresh()
        return
      }
      const operation = selectedView.scope === 'operation' ? selectedView.change : selectedFile.operations.find(change =>
        change.id === selectedView.change.changeIds?.at(-1)) ?? selectedFile.operations[0]
      if (operation) {
        setChoice(choiceFor(selectedFile, { scope: 'operation', change: operation }))
        setDetailView('operation')
      }
    }
    refresh()
  }

  const changeTurnScope = (key: string): void => {
    const option = turnOptions.find(item => item.key === key)
    if (!option) return
    setTurnScope(option.scope)
    setChoice(null)
    setDetailView(null)
    setCollapsed(new Set())
  }

  const selectFile = useCallback((file: SessionArtifactFile): void => {
    if (file.key === selectedFile?.key) return
    setChoice(choiceFor(file))
    // A view belongs to the selected file. Carrying a text diff into an image
    // (or an empty net segment) otherwise hides a perfectly readable artifact.
    setDetailView(null)
  }, [selectedFile?.key])
  const toggleDirectory = useCallback((node: SessionArtifactTreeNode, expand?: boolean): void => setCollapsed(previous => {
    const next = new Set(previous)
    if (expand ?? previous.has(node.key)) next.delete(node.key)
    else next.add(node.key)
    return next
  }), [])
  const setScope = (scope: SessionArtifactDetailView): void => {
    if (!selectedFile) return
    setDetailView(scope)
    const change = scope === 'current' ? undefined : artifactViews(selectedFile, scope)[0]
    setChoice(change && scope !== 'current' ? choiceFor(selectedFile, { scope, change }) : choiceFor(selectedFile))
  }

  return <section className="work-session-artifacts" aria-label={t('artifacts.session.sectionAria')} data-session-id={sessionId} aria-busy={syncing || workspacePending}>
    <div className="work-session-artifacts__toolbar" aria-label={t('artifacts.session.toolbarAria')}>
      <div className="work-session-artifacts__controls">
        {onBackToResults ? <button type="button" className="work-session-artifacts__back" aria-label={t('artifacts.session.backToResults')} title={t('artifacts.session.backToResults')} onClick={onBackToResults}><Icon name="chevron-left" size={16} /></button> : null}
        <div className="work-session-artifacts__turn" data-turn-scope={artifactTurnScopeKey(turnScope)}>
          <Select ariaLabel={t('artifacts.session.turnSelectAria')} value={artifactTurnScopeKey(turnScope)} title={selectedTurn ? turnOptionLabel(selectedTurn) : t('artifacts.session.viewFileScopeTitle')}
            triggerLabel={selectedTurn?.summary} width={360} panelClassName="work-artifact-picker work-session-artifacts__popover"
            options={turnOptions.map(option => ({ value: option.key, label: option.summary,
              description: option.createdAt ? `${option.timeSource === 'change' ? t('artifacts.session.timeSourceChange') : t('artifacts.session.timeSourceRequest')} · ${new Date(option.createdAt).toLocaleString()}` : undefined }))}
            onChange={changeTurnScope} />
        </div>
        <header className="work-session-artifacts__header" title={`${batchLabel}${selectedTurn?.createdAt ? ` · ${turnOptionLabel(selectedTurn)}` : ''}${turnScope.kind === 'unassociated' ? ` · ${t('artifacts.session.unassociatedNote')}` : ''}`}>
          <span className="work-session-artifacts__mode">{t('artifacts.workspace.tabChanges')}</span>
          <span aria-label={t('artifacts.session.affectedFilesAria', { count: query.trim() ? `${files.length} / ${scopedFiles.length}` : files.length })}>{t('artifacts.session.fileCount', { count: query.trim() ? `${files.length} / ${scopedFiles.length}` : files.length })}</span>
          {streaming && batchRecords.length ? <span className="work-session-artifacts__activity" role="status" title={t('artifacts.review.blockedStreaming')}>{t('artifacts.session.runningBadge')}</span> : null}
        </header>
      </div>
      <div className="work-session-artifacts__batch" aria-label={t('artifacts.session.batchActionsAria', { scope: batchLabel })}>
        <ChangeReviewActions sessionId={sessionId} workspacePath={workspacePath} changes={batchRecords} streaming={streaming} disabled={actionsDisabled}
          refreshing={syncing} onChanged={refreshReview} presentation="menu" compact showBlockedHint={false} />
      </div>
      <button type="button" className="work-session-artifacts__refresh" aria-label={t('artifacts.session.refreshAria')} title={t('artifacts.session.refreshTitle')} disabled={!enabled || syncing} onClick={refreshSelectedFile}>
        {syncing ? <Spinner size={13} /> : <Icon name="refresh" size={14} />}
      </button>
      {turnScope.kind === 'turn' ? <ChangeReviewActions key={turnScope.turnId} mode="turn" sessionId={sessionId} workspacePath={workspacePath}
        changes={turnRecords} streaming={streaming} disabled={actionsDisabled} refreshing={syncing} onChanged={refreshReview} /> : null}
    </div>
    {errorNotice.visible ? <div className="work-session-artifacts__error" role="alert"><span>{t('artifacts.session.syncFailedNotice')}</span>
      <button type="button" disabled={!enabled || syncing} onClick={refreshSelectedFile}>{t('artifacts.common.retry')}</button>
      <DismissButton disabled={syncing} onDismiss={errorNotice.dismiss} />
      <details><summary>{t('artifacts.session.viewReason')}</summary>{errorNotice.value}</details>
    </div> : null}
    {scopedFiles.length ? <PreviewSplit storageKey="aether:work-artifacts-nav" label={t('artifacts.workspace.resultsListLabel')}
      dividerLabel={t('artifacts.session.dividerLabel')} defaultRatio={30} min={20} max={52} listPosition="end" className="work-session-artifacts__split"
      list={<aside className="work-session-artifacts__navigation" aria-label={t('artifacts.session.fileNavAria')}>
        <div className="work-session-artifacts__navigation-head">
          <label className="work-session-artifacts__search" title={t('artifacts.session.searchTitle')}><span className="work-session-artifacts__control-label">{t('artifacts.session.searchLabel')}</span><Icon name="search" size={14} />
            <input className="ui-input ui-input--compact" type="search" aria-label={t('artifacts.session.searchInputAria')} placeholder={t('artifacts.session.searchPlaceholder')} value={query} onChange={event => {
              const value = event.currentTarget.value
              const matching = searchArtifactFiles(scopedFiles, value)
              const next = resolveArtifactChoice(matching, sessionId, choice, workspacePath)?.file ?? matching[0]
              setQuery(value)
              // Filtering a retained file keeps its selected historical record.
              if (next?.key !== selectedFile?.key) {
                setChoice(next ? choiceFor(next) : null)
                setDetailView(null)
              }
              setCollapsed(new Set())
            }} />
          </label>
        </div>
        <ArtifactTree rows={rows} collapsed={collapsed} selectedFile={selectedFile} selectedView={displayView ?? selected?.view ?? null} active={active}
          selectionRevision={selection?.revision} onSelect={selectFile} onToggle={toggleDirectory} />
      </aside>}>
      <PreviewHeaderTargets.Provider value={{ toolbar: active ? previewToolbar : null, title: active ? previewTitle : null, actions: active ? previewActions : null }}>
      <div className="work-session-artifacts__detail">
        {selectedFile ? <div className="work-session-artifacts__file-chrome"><header className="work-session-artifacts__file-header">
          <div className="work-session-artifacts__identity">
            <FileGlyph name={selectedFile.name} size={16} />
            <strong title={selectedFile.path}>{selectedFile.name}</strong>
            <span ref={setPreviewTitle} className="file-preview-page-count" />
            <ChangeCount view={displayView ?? defaultArtifactView(selectedFile)} />
          </div>
          {!missingRequested ? <Select className="work-session-artifacts__view-select" ariaLabel={t('artifacts.session.diffScopeAria')} title={viewDescription} triggerIcon={displayedView === 'current' ? 'file' : displayedView === 'operation' ? 'clock-outline' : 'git'} value={displayedView} width={240} panelClassName="work-session-artifacts__popover"
            options={[
              ...(turnScope.kind === 'turn' ? [{ value: 'turn', label: t('artifacts.session.scopeLabelTurn'), description: t('artifacts.session.viewOptTurnDesc') }] : []),
              { value: 'current', label: t('artifacts.session.viewOptCurrent'), description: t('artifacts.session.viewOptCurrentDesc') },
              { value: 'net', label: t('artifacts.session.viewOptNet'), description: t('artifacts.session.viewOptNetDesc') },
              { value: 'operation', label: t('artifacts.session.viewOptOperation'), description: t('artifacts.session.viewOptOperationDesc') }
            ]} onChange={value => { if (value === 'current' || value === 'turn' || value === 'net' || value === 'operation') setScope(value) }} /> : null}
          <div ref={setPreviewToolbar} className="file-preview-tools" />
          <Popover key={reviewContext} label={t('artifacts.session.infoLabel')} className="work-session-artifacts__info" panelClassName="work-session-artifacts__popover work-session-artifacts__info-panel" align="end" width={320}
            trigger={({ open }) => <button type="button" className="work-session-artifacts__info-trigger" aria-label={t('artifacts.session.infoLabel')} aria-expanded={open} title={t('artifacts.session.infoTitle')}><Icon name="info" size={14} /></button>}>
            <dl>
              <div><dt>{t('artifacts.session.infoPath')}</dt><dd>{selectedFile.path}</dd></div>
              <div><dt>{t('artifacts.session.infoScope')}</dt><dd>{selectedTurn?.summary || batchLabel}</dd></div>
              {selectedTurn?.createdAt ? <div><dt>{selectedTurn.timeSource === 'change' ? t('artifacts.session.timeSourceChange') : t('artifacts.session.timeSourceRequest')}</dt><dd><time>{new Date(selectedTurn.createdAt).toLocaleString()}</time></dd></div> : null}
              {selectedView ? <div><dt>{t('artifacts.session.infoCurrentRecord')}</dt><dd>{artifactChangeStatus(selectedView.change.status)} · <time>{new Date(selectedView.change.createdAt).toLocaleString()}</time></dd></div> : null}
            </dl>
            <p>{viewDescription}</p>
            {turnScope.kind === 'unassociated' ? <p>{t('artifacts.session.unassociatedNote')}</p> : null}
            {!currentDeleted ? <button type="button" className="work-quiet-button work-session-artifacts__open-in-info" disabled={!enabled} onClick={() => onOpenCurrentFile(selectedFile.path)}><Icon name="file" size={15} />{t('artifacts.session.openCurrentInWorkspace')}</button> : null}
          </Popover>
          {!currentDeleted && displayedView !== 'current' ? <button type="button" className="work-session-artifacts__open-file" aria-label={t('artifacts.session.openCurrentFile')} title={t('artifacts.session.openCurrentFile')} disabled={!enabled} onClick={() => onOpenCurrentFile(selectedFile.path)}><Icon name="file" size={15} /></button> : null}
          <div ref={setPreviewActions} className="file-preview-actions" />
        </header>
          {!missingRequested && selectedView ? <div className="work-session-artifacts__scope">
            {selectedView && selectedVersions.length > 1 ? <Select className="work-session-artifacts__versions"
              ariaLabel={selectedView.scope !== 'operation' ? t('artifacts.session.selectNetSegmentAria') : t('artifacts.session.selectOperationAria')} value={selectedView.change.id} width={280}
              panelClassName="work-session-artifacts__popover" title={`${new Date(selectedView.change.createdAt).toLocaleString()} · ${artifactChangeStatus(selectedView.change.status)}`}
              triggerLabel={selectedView.scope !== 'operation' ? t('artifacts.session.segmentTrigger', { index: selectedVersionIndex + 1, total: selectedVersions.length }) : t('artifacts.session.recordTrigger', { index: selectedVersions.length - selectedVersionIndex, total: selectedVersions.length })}
              compactTriggerLabel={`${selectedView.scope !== 'operation' ? selectedVersionIndex + 1 : selectedVersions.length - selectedVersionIndex}/${selectedVersions.length}`}
              options={selectedVersions.map((change, index) => ({ value: change.id,
                label: selectedView.scope !== 'operation' ? t('artifacts.session.segmentOption', { index: index + 1, count: change.changeIds?.length ?? 1 }) : new Date(change.createdAt).toLocaleString(),
                description: artifactChangeStatus(change.status) }))}
              onChange={value => {
                const change = selectedVersions.find(item => item.id === value)
                if (change) setChoice(choiceFor(selectedFile, { scope: selectedView.scope, change }))
            }} /> : selectedView?.scope === 'operation' && selectedView.change.status !== 'pending' ? <span className="work-session-artifacts__version-status" title={`${new Date(selectedView.change.createdAt).toLocaleString()} · ${artifactChangeStatus(selectedView.change.status)}`}>{artifactChangeStatus(selectedView.change.status)}</span> : null}
            {selectedView ? <ChangeReviewActions sessionId={sessionId} workspacePath={workspacePath}
              changes={selectedView.scope === 'turn' ? selectedFile.operations.filter(change => selectedView.change.changeIds?.includes(change.id)) : [selectedView.change]}
              streaming={streaming} disabled={actionsDisabled}
              refreshing={syncing} onChanged={refreshReview} mode="single" compact iconOnly showBlockedHint={false} /> : null}
          </div> : null}
        </div> : null}
        {missingRequested ? <p className="work-session-artifacts__empty" role="status">{requestNotice}</p> : selectedFile ? <>
          {displayedView === 'current' || fallback ? currentDeleted ? <DeletedArtifact path={selectedFile.path} /> : <>
            {fallback ? <div className="work-session-artifacts__notice" role="status">
              {detailFailed ? t('artifacts.session.fallbackReadFailed') : t('artifacts.session.fallbackIncomplete')}
              {detailFailed && <button type="button" className="work-quiet-button" onClick={retryDeferredDetail}>{t('artifacts.common.retry')}</button>}
            </div> : null}
            <div className="work-session-artifacts__preview" data-artifact-view="current">
              <ArtifactPanel artifact={currentArtifact} sessionId={sessionId} workspaceRoot={workspacePath} active={active}
                inResourceTab onAddToConversation={onAddToConversation} openFileLabel={t('artifacts.session.openInWorkspace')} onOpenFile={item => onOpenCurrentFile(item.path)} />
            </div>
          </> : <>
          {selectedView?.change.projectionIssue ? <p className="work-session-artifacts__notice" role="note">{ARTIFACT_PROJECTION_NOTICES[selectedView.change.projectionIssue]}</p> : null}
          {prefersPreview && (preview?.before || preview?.after) ? <div className="work-session-artifacts__preview" data-artifact-view="history" data-change-id={selectedView?.change.id}>
            <SnapshotPreview key={deferredKey} path={selectedFile.path} before={preview.before} after={preview.after} active={active} />
          </div> : prefersPreview && deferred && !result ? <p className="work-session-artifacts__empty" role="status">{t('artifacts.session.loadingHistory')}</p>
          : prefersPreview ? <div className="work-session-artifacts__notice work-session-artifacts__history-preview" role="note">
            <span>{detailFailed ? t('artifacts.session.cannotReadHistory') : t('artifacts.session.noPreviewableDiff')}</span>
            {detailFailed && <button type="button" className="work-quiet-button" onClick={retryDeferredDetail}>{t('artifacts.common.retry')}</button>}
            {!currentDeleted ? <button type="button" className="work-quiet-button" disabled={!enabled} onClick={() => setScope('current')}>{t('artifacts.session.previewCurrentFile')}</button> : null}
          </div>
          : displayView?.change.deferredContent ? result ? <div className="work-session-artifacts__notice" role="alert">
            {t('artifacts.session.cannotReadHistory')}<button type="button" className="work-quiet-button" onClick={retryDeferredDetail}>{t('artifacts.common.retry')}</button>
          </div> : <p className="work-session-artifacts__empty" role="status">{t('artifacts.session.loadingHistory')}</p>
          : selectedView && displayView ? <div className="work-session-artifacts__diff" data-change-id={selectedView.change.id} data-diff-scope={selectedView.scope}>
            <FileChangeCard key={selectedDiffKey ?? `${selectedView.scope}:${selectedView.change.id}`} diffKey={selectedDiffKey ?? selectedView.change.id} change={displayView.change} state="done" defaultOpen embedded
              memoryKey={`work-artifacts:${source}:${sessionId}:${selectedView.scope}:${selectedView.change.id}`}
              fileContext={diffFileContext} onOpenFile={onOpenCurrentFile} />
          </div> : <p className="work-session-artifacts__empty" role="status">{displayedView === 'net' ? t('artifacts.session.noPendingForFile') : t('artifacts.session.noHistoryForFile')}</p>}
          </>}
        </> : <p className="work-session-artifacts__empty" role="status">{t('artifacts.session.noMatchingFiles')}</p>}
      </div>
      </PreviewHeaderTargets.Provider>
    </PreviewSplit> : <p className="work-session-artifacts__empty" role="status">{!ready ? t('artifacts.session.emptyNotReady') : workspacePending || syncing && !loaded ? t('artifacts.session.emptyLoading') : error ? t('artifacts.session.emptyError')
      : missingRequested ? requestNotice
        : query.trim() ? t('artifacts.session.noMatchingFiles') : turnScope.kind === 'session' ? records.length ? t('artifacts.session.emptyNoNetChanges') : t('artifacts.session.emptyNoChanges') : t('artifacts.session.emptyNoTurnChanges')}</p>}
  </section>
}
