import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import type { FsEntry } from '@shared/ipc'
import { useT } from '@renderer/core/i18n'
import { compareLocaleText } from '@renderer/core/i18n/formatters'
import { assertSessionFileTarget, captureSessionFileTarget, copy, createFile, createFolder, invalidateSessionFileTarget, isOutsideWorkspaceError, paths, readDir, rename, stat, trash, type SessionFileTarget } from '@renderer/core/workspace/fs-client'
import { captureSessionGitTarget } from '@renderer/core/git/git-target'
import { createGitClient } from '@renderer/core/git/git-client'
import { changeCode, changeCodeClass, changeTitle, normalizeGitPath } from '@renderer/core/git/git-format'
import { engineStorageKey, getEngineSource, getExpectedEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import { createFileTreeScope, fileTreePathKey as pathKey, isFileTreePathWithin, readFileTreeMemory, restoreFileTreeExpansion, writeFileTreeMemory, type FileTreeMemory, type FileTreeScope } from '@renderer/core/workspace/file-tree-memory'
import { resolveFileTreeReveal } from '@renderer/core/workspace/file-tree-reveal'
import { subscribeSessionPreview, sessionPreviewRevision } from '@renderer/core/workbench/preview-request'
import { Icon } from '@renderer/ui/icons'
import { DismissButton } from '@renderer/ui/InlineNotice'
import { Spinner } from '@renderer/ui/ui-primitives'
import { buildFileTreeRows, FileTreeView } from '@renderer/features/explorer/FileTreeView'
import { FILE_TREE_ROW_HEIGHT } from '@renderer/features/explorer/FileTreeRow'
import { useFileTreeMemory, useFileTreeViewport } from '@renderer/features/explorer/use-file-tree-memory'
import { ContextMenu, type ContextMenuItem } from '@renderer/ui/ContextMenu'
import { PromptDialog } from '@renderer/ui/PromptDialog'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { copyFilePaths, revealFile } from '@renderer/core/editor/file-context-actions'
import { validateSessionEntryName, sessionCopyName, sessionOperationPaths } from './workspace-actions'
import { resolveSessionWorkspaceReferences, sessionWorkspaceReferencePaths, type SessionWorkspaceReferenceEntry } from './workspace-reference'
import { syncSessionFileOperation } from './resource-store'
import { WorkspaceSearch } from './WorkspaceSearch'
import { registerWorkspaceSearchMenuTarget, revealWorkspaceForMenu } from './workspace-menu'
import { collapseSessionFilterRows, scanSessionFileDirectories, SESSION_FILTER_SKIP_DIRS, type SessionFileScan } from './file-filter'
import type { TextPreviewReveal } from '@renderer/core/editor/TextPreview'
import { useExtensionMenuItems } from '../extensions'
import { extensionIcon } from '@renderer/app/navigation'
import './workspace-panel.css'

export interface SessionFileRevealRequest {
  scope: string
  path: string
  revision: number
}

export interface WorkspacePanelProps {
  sessionId?: string | null
  workspaceRoot?: string | null
  active?: boolean
  revealRequest?: SessionFileRevealRequest | null
  onDidReveal?: (request: SessionFileRevealRequest) => void
  onOpenFile?: (path: string, target: SessionFileTarget, reveal?: TextPreviewReveal) => void
  /** Restore the remembered preview file without changing the active tab or tree state. */
  onRestoreFile?: (path: string, target: SessionFileTarget) => void
  onAddToConversation?: (entries: SessionWorkspaceReferenceEntry[]) => void
}

interface GitDecoration { code: string; className: string; title: string; additions: number; deletions: number }
type NameAction = { kind: 'file' | 'folder'; directory: string } | { kind: 'rename'; entry: FsEntry }
interface WorkspaceMenu { x: number; y: number; entry: FsEntry | null; paths: string[]; owner: string; revision: number }

function sortEntries(entries: FsEntry[]): FsEntry[] {
  return [...entries].sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
    return compareLocaleText(a.name, b.name, { numeric: true, sensitivity: 'base' })
  })
}

function sameFsEntries(left: readonly FsEntry[] | undefined, right: readonly FsEntry[] | undefined): boolean {
  if (left === right) return true
  if (!left || !right || left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) {
    const a = left[i], b = right[i]
    if (a.path !== b.path || a.name !== b.name || a.isDirectory !== b.isDirectory || a.size !== b.size) return false
  }
  return true
}

function sameEntriesByDir(previous: Record<string, FsEntry[]>, next: Record<string, FsEntry[]>): boolean {
  const previousKeys = Object.keys(previous)
  const nextKeys = Object.keys(next)
  if (previousKeys.length !== nextKeys.length) return false
  return previousKeys.every(key => Object.prototype.hasOwnProperty.call(next, key) && sameFsEntries(previous[key], next[key]))
}

function sameGitDecorations(previous: Record<string, GitDecoration>, next: Record<string, GitDecoration>): boolean {
  const previousKeys = Object.keys(previous)
  const nextKeys = Object.keys(next)
  if (previousKeys.length !== nextKeys.length) return false
  return previousKeys.every(key => {
    const a = previous[key], b = next[key]
    return Boolean(b) && a.code === b.code && a.className === b.className && a.title === b.title &&
      a.additions === b.additions && a.deletions === b.deletions
  })
}

function sameStringSet(previous: ReadonlySet<string>, next: ReadonlySet<string>): boolean {
  if (previous.size !== next.size) return false
  for (const item of previous) if (!next.has(item)) return false
  return true
}

function directoryEntries(children: Record<string, FsEntry[]>, directory: string): FsEntry[] | undefined {
  return children[directory] ?? Object.entries(children).find(([path]) => pathKey(path) === pathKey(directory))?.[1]
}

function reconcileTreeMemory(scope: FileTreeScope, saved: FileTreeMemory, restored: ReadonlySet<string>, children: Record<string, FsEntry[]>, complete: boolean): void {
  const latest = readFileTreeMemory(scope)
  const samePaths = (left: readonly string[], right: readonly string[]): boolean => left.length === right.length && left.every((path, index) => path === right[index])
  const resolve = (path: string | null): string | null => {
    if (!path) return null
    const rootKey = pathKey(scope.root), key = pathKey(path)
    if (key === rootKey) return scope.root
    const segments = key.slice(rootKey === '/' ? 1 : rootKey.length + 1).split('/')
    let directory = scope.root
    for (let index = 0; index < segments.length; index++) {
      const entries = directoryEntries(children, directory)
      // A collapsed or failed branch has no proof that the remembered file
      // disappeared. Keep its preference without authorizing another read.
      if (!entries) return path
      const candidate = `${rootKey === '/' ? '' : rootKey}/${segments.slice(0, index + 1).join('/')}`
      const entry = entries.find(item => pathKey(item.path) === candidate)
      if (!entry) return null
      if (index === segments.length - 1) return entry.path
      if (!entry.isDirectory) return null
      directory = entry.path
    }
    return path
  }
  const patch: Partial<FileTreeMemory> = {}
  if (samePaths(latest.expanded, saved.expanded)) patch.expanded = [...restored]
  // Restoration is asynchronous; newer clicks and keyboard selection own
  // their fields even when they happen before the initial tree is ready.
  if (complete) {
    if (samePaths(latest.selection, saved.selection)) patch.selection = latest.selection.flatMap(path => resolve(path) ?? [])
    if (latest.cursorPath === saved.cursorPath) patch.cursorPath = resolve(latest.cursorPath)
    if (latest.activeFilePath === saved.activeFilePath) patch.activeFilePath = resolve(latest.activeFilePath)
  }
  if (Object.keys(patch).length) writeFileTreeMemory(scope, patch)
}

/**
 * 任务文件树复用交互组件，但只通过会话工作区 API 读取，
 * 不把任务沙箱注册到全局 workspace-store。
 */
export const WorkspacePanel = memo(function WorkspacePanel({ sessionId, workspaceRoot, active = true, revealRequest, onDidReveal, onOpenFile, onRestoreFile, onAddToConversation }: WorkspacePanelProps): JSX.Element {
  const t = useT()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const mutationRevision = useSyncExternalStore(subscribeSessionPreview, () => sessionPreviewRevision(source, sessionId ?? undefined, undefined))
  const requestKey = JSON.stringify([source, sessionId, workspaceRoot ?? ''])
  const requestKeyRef = useRef(requestKey)
  requestKeyRef.current = requestKey
  const [resolved, setResolved] = useState<{ target: SessionFileTarget; requestKey: string } | null>(null)
  // Props change before effects clean up. Never render the previous session's
  // rows or accept its scroll events during that intervening commit.
  const target = resolved?.requestKey === requestKey ? resolved.target : null
  const [searchScope, setSearchScope] = useState<string | null>(null)
  const searchVisible = searchScope === requestKey
  const searchStateRef = useRef({ target, active, requestKey, searchVisible })
  searchStateRef.current = { target, active, requestKey, searchVisible }
  const [visitedSearchScope, setVisitedSearchScope] = useState<string | null>(null)
  const scope = useMemo(() => target && target.source === source
    ? createFileTreeScope('work', engineStorageKey(target.expectedEngine ?? getExpectedEngine()), target.sessionId, target.root)
    : null, [target, source])
  const { memory, updateMemory } = useFileTreeMemory(scope)
  useEffect(() => {
    if (!active) return
    const registration = registerWorkspaceSearchMenuTarget({
      available: () => Boolean(searchStateRef.current.target),
      show: replace => {
        const state = searchStateRef.current
        if (!state.target) return
        const show = (): void => {
          if (searchStateRef.current.target !== state.target) return
          setVisitedSearchScope(state.requestKey); setSearchScope(state.requestKey)
          let remaining = 30, replaceOpened = false
          const focus = (): void => {
            const section = treeRef.current?.closest('.work-workspace-panel')
            const toggle = section?.querySelector<HTMLButtonElement>('[data-search-toggle-replace]')
            if (replace && toggle && !replaceOpened) { toggle.click(); replaceOpened = true }
            const input = section?.querySelector<HTMLInputElement>('[data-search-input]')
            if (input) { input.focus(); input.select(); return }
            if (remaining-- > 0) requestAnimationFrame(focus)
          }
          requestAnimationFrame(focus)
        }
        if (state.active) show()
        else void revealWorkspaceForMenu().then(revealed => { if (revealed) show() })
      }
    })
    return registration.dispose
  }, [active])
  const expanded = useMemo(() => new Set(memory.expanded), [memory.expanded])
  const selection = useMemo(() => new Set(memory.selection), [memory.selection])
  const nameFilterRaw = memory.filter
  const activeFilePath = memory.activeFilePath
  const cursorPath = memory.cursorPath
  const setNameFilterRaw = (filter: string): void => updateMemory({ filter })
  const setExpanded = (value: ReadonlySet<string>): void => updateMemory({ expanded: [...value] })
  const setCursorPath = (path: string | null): void => updateMemory({ cursorPath: path })
  const [entriesByDir, setEntriesByDir] = useState<Record<string, FsEntry[]>>({})
  const entriesRef = useRef(entriesByDir)
  entriesRef.current = entriesByDir
  const [loadingDirs, setLoadingDirs] = useState<ReadonlySet<string>>(new Set())
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const [menu, setMenu] = useState<WorkspaceMenu | null>(null)
  const pluginMenu = useExtensionMenuItems('file.context', { sessionId, workspacePath: target?.root ?? workspaceRoot, engineReady: ready,
    filePath: menu?.owner === requestKey ? menu.entry?.path ?? target?.root : undefined })
  const menuRevision = useRef(0)
  const [nameAction, setNameAction] = useState<{ owner: string; revision: number; action: NameAction } | null>(null)
  const nameRevision = useRef(0)
  const [clipboard, setClipboard] = useState<{ owner: string; paths: string[]; mode: 'cut' | 'copy' } | null>(null)
  const [sortMode, setSortMode] = useState<'default' | 'name'>('default')
  const [busy, setBusy] = useState(false)
  const [referencing, setReferencing] = useState(false)
  const referenceRequest = useRef(0)
  const busyRef = useRef(false)
  const selectionAnchor = useRef<string | null>(null)
  const activeRef = useRef(active)
  activeRef.current = active
  const onRestoreFileRef = useRef(onRestoreFile)
  onRestoreFileRef.current = onRestoreFile
  const [gitDecorations, setGitDecorations] = useState<Record<string, GitDecoration>>({})
  const [gitDirtyDirs, setGitDirtyDirs] = useState<ReadonlySet<string>>(new Set())
  const generation = useRef(0)
  const restoration = useRef(0)
  const directoryRequests = useRef(new Map<string, number>())
  const directoryLoads = useRef(new Map<string, { generation: number; promise: Promise<FsEntry[] | null> }>())
  const treeRef = useRef<HTMLDivElement>(null)
  const [focused, setFocused] = useState(false)
  const revealRef = useRef(revealRequest)
  revealRef.current = revealRequest
  const handledReveal = useRef<SessionFileRevealRequest | null>(null)
  const pendingReveal = useRef<{ request: SessionFileRevealRequest; path: string } | null>(null)
  const [fileScan, setFileScan] = useState<{ key: string; done: boolean; progress: SessionFileScan } | null>(null)
  const completedScan = useRef<typeof fileScan>(null)
  const [filterCollapsed, setFilterCollapsed] = useState<{ key: string; paths: ReadonlySet<string> }>({ key: '', paths: new Set() })

  useLayoutEffect(() => {
    setReferencing(false)
    return () => { referenceRequest.current++ }
  }, [requestKey, active])

  const loadDirectory = useCallback(async (nextTarget: SessionFileTarget, directory: string, requestGeneration: number, force = false): Promise<FsEntry[] | null> => {
    const key = pathKey(directory)
    if (!force) {
      const cached = directoryEntries(entriesRef.current, directory)
      if (cached) return cached
      const pending = directoryLoads.current.get(key)
      if (pending?.generation === requestGeneration) return pending.promise
    }
    const request = (directoryRequests.current.get(key) ?? 0) + 1
    directoryRequests.current.set(key, request)
    const owner = requestKeyRef.current
    const current = (): boolean => owner === requestKeyRef.current && requestGeneration === generation.current && directoryRequests.current.get(key) === request
    setLoadingDirs(previous => new Set(previous).add(directory))
    const promise = (async (): Promise<FsEntry[] | null> => {
      try {
        const result = sortEntries(await readDir(directory, nextTarget))
        if (!current()) return null
        entriesRef.current = { ...entriesRef.current, [directory]: result }
        setEntriesByDir(entriesRef.current)
        return result
      } catch (reason: unknown) {
        if (!current()) return null
        setError(reason instanceof Error ? reason.message : String(reason))
        // Keep the previous rows. A failed read is not an empty directory,
        // and the shared restorer preserves its unverified expansion paths.
        return null
      } finally {
        if (current()) {
          directoryLoads.current.delete(key)
          setLoadingDirs(previous => new Set([...previous].filter(path => pathKey(path) !== key)))
        }
      }
    })()
    directoryLoads.current.set(key, { generation: requestGeneration, promise })
    return promise
  }, [])

  const loadGitStatus = useCallback(async (id: string, requestGeneration: number): Promise<void> => {
    try {
      const gitTarget = await captureSessionGitTarget(id, '')
      const result = await createGitClient(gitTarget).gitStatus()
      if (requestGeneration !== generation.current || !result.success) return
      if (!result.isRepo) {
        setGitDecorations(previous => Object.keys(previous).length ? {} : previous)
        setGitDirtyDirs(previous => previous.size ? new Set() : previous)
        return
      }
      const next: Record<string, GitDecoration> = {}
      const dirty = new Set<string>()
      // The session binding is authoritative. workspaceRoot only recovers the
      // local path hint used before the first acknowledged engine run.
      const root = gitTarget.root
      const rootKey = pathKey(root)
      for (const change of result.files ?? []) {
        const absolute = paths.join(root, normalizeGitPath(change.path))
        next[pathKey(absolute)] = {
          code: changeCode(change), className: changeCodeClass(change), title: changeTitle(change),
          additions: change.additions ?? 0, deletions: change.deletions ?? 0
        }
        let directory = paths.dirname(absolute)
        while (pathKey(directory) !== rootKey && paths.contains(root, directory)) {
          dirty.add(pathKey(directory))
          const parent = paths.dirname(directory)
          if (parent === directory) break
          directory = parent
        }
      }
      setGitDecorations(previous => sameGitDecorations(previous, next) ? previous : next)
      setGitDirtyDirs(previous => sameStringSet(previous, dirty) ? previous : dirty)
    } catch {
      // A task may not have a repository yet. The tree remains useful and
      // Git's own tab reports repository errors with the actionable details.
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    const requestGeneration = ++generation.current
    const restoreRequest = ++restoration.current
    const current = (): boolean => !cancelled && requestKeyRef.current === requestKey && requestGeneration === generation.current && restoreRequest === restoration.current
    setResolved(null)
    setReady(false)
    entriesRef.current = {}
    setEntriesByDir({})
    setLoadingDirs(new Set())
    setGitDecorations({})
    setGitDirtyDirs(new Set())
    setError('')
    setMenu(null)
    setNameAction(null)
    setClipboard(null)
    selectionAnchor.current = null
    if (!sessionId) return () => { cancelled = true }
    const resolveTarget = async (): Promise<void> => {
      const nextTarget = await captureSessionFileTarget(sessionId, workspaceRoot)
      if (!current()) return
      setResolved({ target: nextTarget, requestKey })
      const nextScope = createFileTreeScope('work', engineStorageKey(nextTarget.expectedEngine ?? getExpectedEngine()), nextTarget.sessionId, nextTarget.root)
      const saved = readFileTreeMemory(nextScope)
      const rootEntries = await loadDirectory(nextTarget, nextTarget.root, requestGeneration)
      let complete = rootEntries !== null
      const restored = await restoreFileTreeExpansion({ root: nextTarget.root, expanded: saved.expanded, rootEntries,
        keepRootExpanded: !workspaceRoot,
        current,
        readChildren: async directory => {
          const entries = await loadDirectory(nextTarget, directory, requestGeneration)
          if (!entries) complete = false
          return entries
        } })
      if (!current()) return
      if (rootEntries) {
        reconcileTreeMemory(nextScope, saved, restored, entriesRef.current, complete)
      }
      setReady(true)
      void loadGitStatus(sessionId, requestGeneration)
    }
    const timer = setTimeout(() => { void resolveTarget().catch(reason => {
      if (!current()) return
      setError(reason instanceof Error ? reason.message : String(reason))
      setReady(true)
    }) }, 0)
    return () => {
      cancelled = true
      clearTimeout(timer)
      // Only identity/unmount invalidates reads. Hiding the pane keeps its
      // loaded tree and remembered viewport intact.
      generation.current += 1
    }
  }, [sessionId, workspaceRoot, loadDirectory, loadGitStatus, source, requestKey])

  const nameFilter = nameFilterRaw.trim().toLowerCase()
  const filterKey = JSON.stringify([requestKey, nameFilter])
  const scanKey = JSON.stringify([target?.key, generation.current])
  const filterEnabled = Boolean(nameFilter && active && !searchVisible && ready && target)
  const currentScan = fileScan?.key === scanKey ? fileScan : null
  const filtering = Boolean(nameFilter && (!ready || !currentScan?.done))
  const collapsedFilterPaths = useMemo(() => filterCollapsed.key === filterKey ? filterCollapsed.paths : new Set<string>(), [filterCollapsed, filterKey])

  useEffect(() => {
    if (!filterEnabled || !target) return
    if (completedScan.current?.key === scanKey) { setFileScan(completedScan.current); return }
    let cancelled = false
    const requestGeneration = generation.current
    const current = (): boolean => !cancelled && activeRef.current && requestKeyRef.current === requestKey && generation.current === requestGeneration
    setFileScan({ key: scanKey, done: false, progress: { directories: 0, entries: 0, failed: 0, limited: false } })
    // Debounce starting I/O, not each keystroke. Once loaded, changing the
    // query filters the same metadata cache without another directory walk.
    const timer = setTimeout(() => {
      void scanSessionFileDirectories({ root: target.root, current,
        readDirectory: directory => loadDirectory(target, directory, requestGeneration),
        onProgress: progress => { if (current()) setFileScan({ key: scanKey, done: false, progress }) }
      }).then(progress => {
        if (!progress || !current()) return
        const state = { key: scanKey, done: true, progress }
        completedScan.current = state
        setFileScan(state)
      })
    }, 150)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [filterEnabled, target, requestKey, scanKey, loadDirectory])

  const snapshot = useMemo(() => ({
    root: target?.root ?? null,
    showRoot: Boolean(workspaceRoot),
    children: new Map(Object.entries(entriesByDir).map(([directory, entries]) => [directory,
      nameFilter ? entries.filter(entry => !entry.isDirectory || !SESSION_FILTER_SKIP_DIRS.has(entry.name)) : entries])),
    expanded,
    loading: loadingDirs,
    selection,
    activeFilePath
  }), [target, workspaceRoot, entriesByDir, expanded, loadingDirs, activeFilePath, selection, nameFilter])
  const decorations = useMemo(() => ({
    byPath: new Map(Object.entries(gitDecorations).map(([key, value]) => [key, { code: value.code, title: value.title, className: value.className }])),
    dirtyDirs: gitDirtyDirs
  }), [gitDecorations, gitDirtyDirs])
  const rows = useMemo(() => collapseSessionFilterRows(buildFileTreeRows({ snapshot, filter: nameFilter, decorations, sortMode,
    cutPaths: clipboard?.owner === requestKey && clipboard.mode === 'cut' ? clipboard.paths : [] }),
    nameFilter ? collapsedFilterPaths : new Set(), pathKey).map(row => {
    const status = gitDecorations[pathKey(row.entry.path)]
    return status ? { ...row, gitCode: undefined, trailing: <span className="work-workspace-row__meta">
      <span className={`work-workspace-row__status work-workspace-row__status--${status.className}`} title={status.title}>{status.code}</span>
      {status.additions > 0 ? <span className="work-workspace-row__additions">+{status.additions}</span> : null}
      {status.deletions > 0 ? <span className="work-workspace-row__deletions">-{status.deletions}</span> : null}
    </span> } : row
  }), [snapshot, nameFilter, decorations, gitDecorations, sortMode, clipboard, requestKey, collapsedFilterPaths])
  const { viewportHeight, scrollTop, onScroll } = useFileTreeViewport({
    scopeKey: scope?.key, treeRef, memory, updateMemory, ready: ready && active, rowCount: rows.length
  })
  const rowsRef = useRef(rows)
  rowsRef.current = rows

  useEffect(() => {
    if (!active || !ready || !target || !scope || !revealRequest || revealRequest.scope !== requestKey || handledReveal.current === revealRequest) return
    // Files opened from outside the bound workspace (e.g. sibling repos) cannot
    // be revealed in this tree; skip quietly instead of flashing an error banner.
    if (/^(?:[A-Za-z]:|\/)/.test(revealRequest.path) && !paths.contains(target.root, revealRequest.path)) {
      handledReveal.current = revealRequest
      onDidReveal?.(revealRequest)
      return
    }
    let cancelled = false
    const requestGeneration = generation.current
    const current = (): boolean => !cancelled && requestKeyRef.current === requestKey && generation.current === requestGeneration && revealRef.current === revealRequest
    void (async () => {
      let result = await resolveFileTreeReveal({ root: target.root, path: revealRequest.path, current,
        readChildren: directory => loadDirectory(target, directory, requestGeneration) })
      // A Git/chat opening may refer to a file created after this tree was
      // cached. Revalidate that branch once before treating it as absent.
      if (!result && current()) result = await resolveFileTreeReveal({ root: target.root, path: revealRequest.path, current,
        readChildren: directory => loadDirectory(target, directory, requestGeneration, true) })
      if (!current()) return
      // Deleted historical files are a completed request too. Reopening the
      // tab later must not replay an obsolete selection over the user's work.
      if (!result) { onDidReveal?.(revealRequest); return }
      const latest = readFileTreeMemory(scope)
      pendingReveal.current = { request: revealRequest, path: result.path }
      handledReveal.current = revealRequest
      // Merge into the latest memory: unrelated expanded branches and a
      // filter that already shows this file still belong to the user.
      updateMemory({ expanded: [...latest.expanded, ...result.ancestors], selection: [result.path],
        activeFilePath: result.path, cursorPath: result.path,
        filter: rowsRef.current.some(row => pathKey(row.entry.path) === pathKey(result.path)) ? latest.filter : '' })
    })().catch(reason => {
      if (current()) {
        const message = reason instanceof Error ? reason.message : String(reason)
        if (!isOutsideWorkspaceError(message)) setError(message)
        onDidReveal?.(revealRequest)
      }
    })
    return () => { cancelled = true }
  }, [active, ready, target, scope, requestKey, revealRequest, loadDirectory, updateMemory, onDidReveal])

  useEffect(() => {
    if (!active || !ready || !target || !scope || !onRestoreFileRef.current) return
    if (revealRef.current?.scope === requestKey) return
    const savedPath = readFileTreeMemory(scope).activeFilePath
    if (!savedPath || !isFileTreePathWithin(target.root, savedPath) || pathKey(savedPath) === pathKey(target.root)) return
    const parentEntries = directoryEntries(entriesRef.current, paths.dirname(savedPath))
    if (parentEntries) {
      const matched = parentEntries.find(entry => pathKey(entry.path) === pathKey(savedPath))
      if (matched && !matched.isDirectory) onRestoreFileRef.current(matched.path, target)
      return
    }
    let cancelled = false
    const requestGeneration = generation.current
    const current = (): boolean => !cancelled && activeRef.current && requestKeyRef.current === requestKey && generation.current === requestGeneration && revealRef.current?.scope !== requestKey
    void stat(savedPath, target).then(info => {
      if (current() && !info.isDirectory) onRestoreFileRef.current?.(savedPath, target)
    }).catch(() => {
      // Missing or inaccessible remembered files fall back to the empty preview.
    })
    return () => { cancelled = true }
  }, [active, ready, target, scope, requestKey])

  useLayoutEffect(() => {
    const pending = pendingReveal.current, element = treeRef.current
    if (!active || !ready || !pending || pending.request !== revealRequest || pending.request.scope !== requestKey || !element?.clientHeight) return
    const index = rows.findIndex(row => pathKey(row.entry.path) === pathKey(pending.path))
    if (index < 0) return
    // Virtual rows may not have DOM nodes yet. Scroll by their logical index
    // after expansion and viewport restoration, then persist the new offset.
    const top = index * FILE_TREE_ROW_HEIGHT, bottom = top + FILE_TREE_ROW_HEIGHT
    const stickyHeight = element.parentElement?.querySelector('.explorer__sticky')?.getBoundingClientRect().height ?? 0
    // Sticky ancestor rows cover the top of the viewport. Center an offscreen
    // target so upward navigation cannot leave it selected behind that layer.
    if (top < element.scrollTop + stickyHeight || bottom > element.scrollTop + element.clientHeight) {
      element.scrollTop = Math.max(0, top - (element.clientHeight - FILE_TREE_ROW_HEIGHT) / 2)
    }
    pendingReveal.current = null
    onScroll(element.scrollTop)
    onDidReveal?.(pending.request)
  }, [active, ready, requestKey, revealRequest, rows, viewportHeight, onScroll, onDidReveal])

  const toggleDirectory = (directory: string): void => {
    if (!target || !scope) return
    if (nameFilter) {
      const paths = new Set(collapsedFilterPaths), key = pathKey(directory)
      if (paths.has(key)) paths.delete(key)
      else paths.add(key)
      setFilterCollapsed({ key: filterKey, paths })
      return
    }
    const key = pathKey(directory), rootKey = pathKey(target.root)
    const latest = readFileTreeMemory(scope).expanded.map(path => pathKey(path) === rootKey ? target.root : path)
    if (latest.some(path => pathKey(path) === key)) {
      setExpanded(new Set(latest.filter(path => pathKey(path) !== key)))
      return
    }
    if (key === rootKey) {
      setExpanded(new Set(latest).add(target.root))
      void loadDirectory(target, directory, generation.current)
      return
    }
    if (!paths.contains(target.root, directory)) return
    const chain: string[] = []
    let current = directory
    // Directory entries use slash paths on Windows. Adding that root alias
    // to the chain used to replace the bound root and collapse the whole tree.
    while (pathKey(current) !== rootKey && paths.contains(target.root, current)) {
      chain.unshift(current)
      const parent = paths.dirname(current)
      if (parent === current) break
      current = parent
    }
    const next = new Set(latest)
    for (const path of chain) {
      if ([...next].some(candidate => pathKey(candidate) === pathKey(path))) continue
      next.add(path)
      void loadDirectory(target, path, generation.current)
    }
    setExpanded(next)
  }

  const revealRow = (path: string): void => {
    const index = rows.findIndex(row => row.entry.path === path)
    const element = treeRef.current
    if (!element || index < 0) return
    const top = index * FILE_TREE_ROW_HEIGHT, bottom = top + FILE_TREE_ROW_HEIGHT
    const stickyHeight = element.parentElement?.querySelector('.explorer__sticky')?.getBoundingClientRect().height ?? 0
    if (top < element.scrollTop + stickyHeight) {
      element.scrollTop = Math.max(0, top - stickyHeight)
      onScroll(element.scrollTop)
    } else if (bottom > element.scrollTop + element.clientHeight) {
      element.scrollTop = bottom - element.clientHeight
      onScroll(element.scrollTop)
    }
  }

  const activateRow = (path: string): void => {
    const row = rows.find(item => item.entry.path === path)
    if (!row) return
    updateMemory({ cursorPath: path, selection: [path] })
    treeRef.current?.focus({ preventScroll: true })
    if (row.entry.isDirectory) toggleDirectory(path)
    else if (target) {
      updateMemory({ activeFilePath: path })
      onOpenFile?.(path, target)
    }
  }

  const onTreeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const command = event.ctrlKey || event.metaKey
    const key = event.key.toLowerCase()
    if (command && ['a', 'c', 'x', 'v'].includes(key)) {
      event.preventDefault(); event.stopPropagation()
      if (key === 'a') selectPaths(rows.filter(row => pathKey(row.entry.path) !== pathKey(target?.root ?? '')).map(row => row.entry.path))
      else if (key === 'v') void pasteInto(destination(entryFor(cursorPath)))
      else copySelection(key === 'x' ? 'cut' : 'copy')
      return
    }
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault(); event.stopPropagation(); void deletePaths(memory.selection); return
    }
    if (event.key === 'F2') {
      event.preventDefault(); event.stopPropagation()
      const entry = entryFor(cursorPath)
      if (entry) beginName({ kind: 'rename', entry })
      return
    }
    if (!rows.length) return
    const index = Math.max(0, rows.findIndex(row => row.entry.path === cursorPath))
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const next = rows[Math.min(rows.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)))]
      if (event.shiftKey) {
        const anchor = selectionAnchor.current ?? cursorPath ?? next.entry.path
        selectionAnchor.current = anchor
        const from = Math.max(0, rows.findIndex(row => row.entry.path === anchor)), to = rows.indexOf(next)
        updateMemory({ cursorPath: next.entry.path, selection: rows.slice(Math.min(from, to), Math.max(from, to) + 1).map(row => row.entry.path) })
      } else { selectionAnchor.current = next.entry.path; updateMemory({ cursorPath: next.entry.path, selection: [next.entry.path] }) }
      revealRow(next.entry.path)
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault()
      const row = rows[index]
      if (row.entry.isDirectory && ((event.key === 'ArrowRight') !== row.isExpanded)) {
        toggleDirectory(row.entry.path)
      } else if (event.key === 'ArrowRight' && row.entry.isDirectory && row.isExpanded) {
        const nextRow = rows[index + 1]
        if (nextRow && nextRow.depth > row.depth) {
          selectionAnchor.current = nextRow.entry.path
          updateMemory({ cursorPath: nextRow.entry.path, selection: [nextRow.entry.path] })
          revealRow(nextRow.entry.path)
        }
      } else if (event.key === 'ArrowLeft') {
        for (let i = index - 1; i >= 0; i--) {
          if (rows[i].depth < row.depth) {
            selectionAnchor.current = rows[i].entry.path
            updateMemory({ cursorPath: rows[i].entry.path, selection: [rows[i].entry.path] })
            revealRow(rows[i].entry.path)
            break
          }
        }
      }
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      const row = rows[event.key === 'Home' ? 0 : rows.length - 1]
      updateMemory({ cursorPath: row.entry.path, selection: [row.entry.path] })
      revealRow(row.entry.path)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      activateRow(rows[index].entry.path)
    } else if (event.key === 'Escape') updateMemory({ cursorPath: null, selection: [] })
    else if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key.length === 1) {
      event.preventDefault()
      const prefix = event.key.toLowerCase()
      const match = [...rows.slice(index + 1), ...rows.slice(0, index + 1)].find(row => row.entry.name.toLowerCase().startsWith(prefix))
      if (match) { updateMemory({ cursorPath: match.entry.path, selection: [match.entry.path] }); revealRow(match.entry.path) }
    }
  }

  const refresh = async (invalidateCached = true, background = false): Promise<void> => {
    if (!sessionId || busyRef.current || requestKeyRef.current !== requestKey) return
    const requestGeneration = ++generation.current
    const restoreRequest = ++restoration.current
    const current = (): boolean => requestKeyRef.current === requestKey && requestGeneration === generation.current && restoreRequest === restoration.current
    if (!background) setError('')
    const hadLoadedTree = ready && Boolean(target)
    if (!hadLoadedTree) {
      setReady(false)
      setLoadingDirs(new Set())
    }
    try {
      // A recovered binding may differ from a previously successful target.
      // Resolve it through the read-only endpoint, never the task's saved hint.
      invalidateSessionFileTarget(sessionId)
      const nextTarget = await captureSessionFileTarget(sessionId)
      if (!current()) return
      const nextScope = createFileTreeScope('work', engineStorageKey(nextTarget.expectedEngine ?? getExpectedEngine()), nextTarget.sessionId, nextTarget.root)
      const saved = readFileTreeMemory(nextScope)
      const sameBinding = hadLoadedTree && target?.key === nextTarget.key
      if (!sameBinding) {
        // Rows and operations captured under the old binding cannot be shown
        // as if they belonged to the newly recovered directory.
        setReady(false)
        entriesRef.current = {}
        setEntriesByDir({})
        setLoadingDirs(new Set())
        setGitDecorations({})
        setGitDirtyDirs(new Set())
        setClipboard(null)
        setMenu(null)
        setNameAction(null)
        selectionAnchor.current = null
        setResolved({ target: nextTarget, requestKey })
        const rootEntries = await loadDirectory(nextTarget, nextTarget.root, requestGeneration, true)
        let complete = rootEntries !== null
        const restored = await restoreFileTreeExpansion({ root: nextTarget.root, expanded: saved.expanded, rootEntries,
          keepRootExpanded: !workspaceRoot, current,
          readChildren: async directory => {
            const entries = await loadDirectory(nextTarget, directory, requestGeneration, true)
            if (!entries) complete = false
            return entries
          } })
        if (!current()) return
        if (rootEntries) reconcileTreeMemory(nextScope, saved, restored, entriesRef.current, complete)
        void loadGitStatus(sessionId, requestGeneration)
        return
      }
      // Stage same-binding refreshes off-screen and commit once so live AI writes
      // never flash the file tree blank or step its scroll height directory by directory.
      const staged: Record<string, FsEntry[]> = invalidateCached || nameFilter ? {} : { ...entriesRef.current }
      const readStaged = async (directory: string): Promise<FsEntry[] | null> => {
        try {
          const result = sortEntries(await readDir(directory, nextTarget))
          if (!current()) return null
          staged[directory] = result
          return result
        } catch (reason: unknown) {
          if (!current()) return null
          if (!background) setError(reason instanceof Error ? reason.message : String(reason))
          const previous = directoryEntries(entriesRef.current, directory)
          if (previous) staged[directory] = previous
          return null
        }
      }
      const rootEntries = await readStaged(nextTarget.root)
      let complete = rootEntries !== null
      const restored = await restoreFileTreeExpansion({ root: nextTarget.root, expanded: saved.expanded, rootEntries,
        keepRootExpanded: !workspaceRoot, current,
        readChildren: async directory => {
          const entries = await readStaged(directory)
          if (!entries) complete = false
          return entries
        } })
      if (!current()) return
      if (rootEntries) {
        if (!sameEntriesByDir(entriesRef.current, staged)) {
          completedScan.current = null
          entriesRef.current = staged
          setEntriesByDir(staged)
        }
        reconcileTreeMemory(nextScope, saved, restored, entriesRef.current, complete)
      }
      void loadGitStatus(sessionId, requestGeneration)
    } catch (reason) {
      if (current() && !background) setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (current()) setReady(true)
    }
  }

  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  const refreshedMutation = useRef(0)
  useEffect(() => {
    if (!mutationRevision || refreshedMutation.current === mutationRevision || !ready || busy || !active) return
    const timer = setTimeout(() => {
      refreshedMutation.current = mutationRevision
      void refreshRef.current(true, true)
    }, 250)
    return () => clearTimeout(timer)
  }, [mutationRevision, ready, busy, active, requestKey])

  const entryFor = (path: string | null): FsEntry | null => path ? rows.find(row => pathKey(row.entry.path) === pathKey(path))?.entry ?? null : null
  const destination = (entry: FsEntry | null): string | null => target ? entry?.isDirectory ? entry.path : entry ? paths.dirname(entry.path) : target.root : null
  const currentOwner = (): boolean => requestKeyRef.current === requestKey && activeRef.current
  const selectPaths = (selected: string[]): void => updateMemory({ selection: selected, cursorPath: selected[0] ?? null })
  const addToConversation = async (selected: readonly string[]): Promise<void> => {
    if (!target || !onAddToConversation || !currentOwner() || busyRef.current || referencing) return
    const request = ++referenceRequest.current, capturedGeneration = generation.current
    const captured = target
    const current = (): boolean => request === referenceRequest.current && capturedGeneration === generation.current &&
      captured.source === getEngineSource() && currentOwner()
    setReferencing(true)
    setError('')
    try {
      assertSessionFileTarget(captured)
      const entries = await resolveSessionWorkspaceReferences(selected, captured.root, async path => {
        // File-info deliberately rejects the root; revalidate its directory
        // binding through the session listing instead of inventing a file path.
        if (pathKey(path) === pathKey(captured.root)) {
          await readDir(captured.root, captured)
          return { isDirectory: true }
        }
        return stat(path, captured)
      }, current)
      if (!entries?.length || !current()) return
      assertSessionFileTarget(captured)
      onAddToConversation(entries)
    } catch (reason) {
      if (current()) setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (request === referenceRequest.current) setReferencing(false)
    }
  }
  const copySelection = (mode: 'copy' | 'cut', selected = memory.selection): void => {
    if (!target || !currentOwner()) return
    const files = sessionOperationPaths(selected, target.root)
    if (files.length) setClipboard({ owner: requestKey, mode, paths: files })
  }
  const runOperation = async (operation: (captured: SessionFileTarget) => Promise<void>, propagate = false): Promise<void> => {
    if (!target || !currentOwner() || busyRef.current) return
    busyRef.current = true; setBusy(true); setError('')
    try { await operation(target) }
    catch (reason) {
      if (currentOwner()) setError(reason instanceof Error ? reason.message : String(reason))
      if (propagate) throw reason
    } finally {
      busyRef.current = false
      setBusy(false)
      if (currentOwner()) await refresh()
    }
  }
  const beginName = (action: NameAction): void => {
    if (!target || !currentOwner() || busyRef.current) return
    if (action.kind === 'rename' && pathKey(action.entry.path) === pathKey(target.root)) return
    setNameAction({ owner: requestKey, revision: ++nameRevision.current, action })
  }
  const submitName = async (name: string): Promise<void> => {
    if (!nameAction || nameAction.owner !== requestKey || !currentOwner()) return
    const action = nameAction.action
    await runOperation(async captured => {
      const directory = action.kind === 'rename' ? paths.dirname(action.entry.path) : action.directory
      const path = paths.join(directory, name)
      if (action.kind === 'rename') {
        if (action.entry.path === path) return
        await rename(action.entry.path, path, captured)
        syncSessionFileOperation(captured, action.entry.path, path)
      } else if (action.kind === 'file') await createFile(path, captured)
      else await createFolder(path, captured)
      if (!currentOwner() || !scope) return
      const latest = readFileTreeMemory(scope)
      const moved = (value: string): string => action.kind === 'rename' && paths.contains(action.entry.path, value)
        ? `${path}${value.replace(/\\/g, '/').slice(action.entry.path.replace(/\\/g, '/').length)}` : value
      updateMemory({ expanded: [...new Set([...latest.expanded.map(moved), captured.root, directory])],
        selection: [path], cursorPath: path, filter: '',
        ...(latest.activeFilePath ? { activeFilePath: moved(latest.activeFilePath) } : {}) })
      if (latest.activeFilePath && moved(latest.activeFilePath) !== latest.activeFilePath) onOpenFile?.(moved(latest.activeFilePath), captured)
      await loadDirectory(captured, directory, generation.current, true)
    }, true)
  }
  const pasteInto = async (directory: string | null): Promise<void> => {
    const clip = clipboard
    if (!directory || !clip || clip.owner !== requestKey || !target) return
    await runOperation(async captured => {
      const created: string[] = []
      let entries = await readDir(directory, captured)
      for (const path of sessionOperationPaths(clip.paths, captured.root)) {
        if (!currentOwner()) return
        const info = await stat(path, captured)
        if (info.isDirectory && paths.contains(path, directory)) throw new Error(t('workspace.panel.pasteIntoSelf'))
        if (clip.mode === 'cut' && pathKey(paths.dirname(path)) === pathKey(directory)) continue
        const name = clip.mode === 'copy' ? sessionCopyName(paths.basename(path), info.isDirectory, entries) : paths.basename(path)
        const next = paths.join(directory, name)
        if (clip.mode === 'cut' && entries.some(entry => pathKey(entry.path) === pathKey(next))) throw new Error(t('workspace.panel.targetExists', { name }))
        if (!currentOwner()) return
        if (clip.mode === 'cut') {
          await rename(path, next, captured)
          syncSessionFileOperation(captured, path, next)
          if (currentOwner() && scope) {
            const activePath = readFileTreeMemory(scope).activeFilePath
            if (activePath && paths.contains(path, activePath)) {
              const moved = `${next}${activePath.replace(/\\/g, '/').slice(path.replace(/\\/g, '/').length)}`
              updateMemory({ activeFilePath: moved })
              onOpenFile?.(moved, captured)
            }
          }
          // Consume each successful move; a later conflict must not leave
          // already moved sources on the clipboard for the next retry.
          setClipboard(previous => previous?.owner === requestKey
            ? { ...previous, paths: previous.paths.filter(source => pathKey(source) !== pathKey(path)) } : previous)
        } else await copy(path, next, captured)
        created.push(next)
        entries = [...entries, { name, path: next, isDirectory: info.isDirectory, size: info.size, mtimeMs: info.mtimeMs }]
      }
      if (!currentOwner() || !created.length || !scope) return
      if (clip.mode === 'cut') setClipboard(null)
      const latest = readFileTreeMemory(scope)
      updateMemory({ expanded: [...new Set([...latest.expanded, captured.root, directory])], selection: created, cursorPath: created[0], filter: '' })
      await loadDirectory(captured, directory, generation.current, true)
    })
  }
  const isTrashUnavailable = (cause: unknown): boolean => {
    if (!cause || typeof cause !== 'object') return false
    const record = cause as { code?: unknown; message?: unknown; data?: { errorCode?: unknown } }
    return record.data?.errorCode === 'TRASH_UNAVAILABLE'
      || record.code === 40901
      || (typeof record.message === 'string' && record.message.includes('无法移至回收站'))
  }
  const deletePaths = async (selected: string[]): Promise<void> => {
    if (!target || !currentOwner()) return
    const files = sessionOperationPaths(selected, target.root)
    if (!files.length) return
    const accepted = await confirmDialog({ title: t('workspace.panel.deleteTitle'), body: files.length === 1 ? t('workspace.panel.deleteSingleBody', { name: paths.basename(files[0]) }) : t('workspace.panel.deleteMultipleBody', { count: files.length }), confirmText: t('workspace.panel.deleteConfirm'), danger: true })
    if (!accepted || !currentOwner()) return
    await runOperation(async captured => {
      const deleted: string[] = []
      for (const path of files) {
        if (!currentOwner()) return
        try {
          await trash(path, captured)
        } catch (cause) {
          if (!isTrashUnavailable(cause)) throw cause
          const confirmPermanent = await confirmDialog({
            title: t('workspace.panel.trashUnavailableTitle'),
            body: t('workspace.panel.trashUnavailableBody', { name: paths.basename(path) }),
            confirmText: t('workspace.panel.permanentDeleteConfirm'),
            danger: true,
          })
          if (!confirmPermanent || !currentOwner()) continue
          await trash(path, captured, { permanent: true })
        }
        deleted.push(path)
        syncSessionFileOperation(captured, path)
      }
      if (!currentOwner() || !deleted.length || !scope) return
      const latest = readFileTreeMemory(scope), retained = (path: string): boolean => !deleted.some(parent => paths.contains(parent, path))
      updateMemory({ selection: latest.selection.filter(retained), expanded: latest.expanded.filter(retained),
        cursorPath: latest.cursorPath && retained(latest.cursorPath) ? latest.cursorPath : null,
        activeFilePath: latest.activeFilePath && retained(latest.activeFilePath) ? latest.activeFilePath : null })
      if (clipboard?.owner === requestKey) setClipboard(previous => previous ? { ...previous, paths: previous.paths.filter(retained) } : null)
    })
  }
  const locateActive = async (): Promise<void> => {
    if (!target || !scope || !activeFilePath) return
    const result = await resolveFileTreeReveal({ root: target.root, path: activeFilePath, current: currentOwner,
      readChildren: directory => loadDirectory(target, directory, generation.current) })
    if (!result || !currentOwner()) return
    const latest = readFileTreeMemory(scope)
    updateMemory({ expanded: [...new Set([...latest.expanded, ...result.ancestors])], selection: [result.path], cursorPath: result.path, filter: '' })
    requestAnimationFrame(() => {
      if (!currentOwner()) return
      const index = rowsRef.current.findIndex(row => pathKey(row.entry.path) === pathKey(result.path))
      if (treeRef.current && index >= 0) { treeRef.current.scrollTop = Math.max(0, index * FILE_TREE_ROW_HEIGHT - treeRef.current.clientHeight / 2); onScroll(treeRef.current.scrollTop) }
      treeRef.current?.focus({ preventScroll: true })
    })
  }
  const openContext = (event: ReactMouseEvent, entry: FsEntry | null): void => {
    event.preventDefault(); event.stopPropagation()
    if (!target || !currentOwner()) return
    const selected = entry ? selection.has(entry.path) ? memory.selection : [entry.path] : []
    if (entry) { selectPaths(selected); selectionAnchor.current = entry.path }
    setMenu({ x: event.clientX, y: event.clientY, entry, paths: selected, owner: requestKey, revision: ++menuRevision.current })
  }
  const menuItems = (): ContextMenuItem[] => {
    if (!menu || menu.owner !== requestKey || !target) return []
    const entry = menu.entry, directory = destination(entry), selected = sessionOperationPaths(menu.paths, target.root)
    const references = sessionWorkspaceReferencePaths(menu.paths, target.root)
    const items: ContextMenuItem[] = []
    if (entry && !entry.isDirectory) items.push({ id: 'open', label: t('workspace.panel.menuOpen'), onSelect: () => activateRow(entry.path) })
    if (references.length && onAddToConversation) items.push({ id: 'addToChat',
      label: references.length > 1 ? t('workspace.panel.menuAddMultipleToChat', { count: references.length }) : t('workspace.panel.menuAddToChat'),
      disabled: busy || referencing, onSelect: () => { void addToConversation(references) } })
    if (directory) items.push(
      { id: 'newFile', label: t('workspace.panel.newFile'), separatorBefore: true, disabled: busy, onSelect: () => beginName({ kind: 'file', directory }) },
      { id: 'newFolder', label: t('workspace.panel.newFolder'), disabled: busy, onSelect: () => beginName({ kind: 'folder', directory }) })
    if (entry && pathKey(entry.path) !== pathKey(target.root)) items.push({ id: 'rename', label: t('workspace.panel.rename'), hint: 'F2', disabled: busy, onSelect: () => beginName({ kind: 'rename', entry }) })
    if (menu.paths.length) items.push(
      { id: 'absolute', label: t('workspace.panel.copyAbsolutePath'), separatorBefore: true, onSelect: () => void copyFilePaths(menu.paths) },
      { id: 'relative', label: t('workspace.panel.copyRelativePath'), onSelect: () => void copyFilePaths(menu.paths, target.root) })
    if (selected.length) items.push(
      { id: 'cut', label: selected.length > 1 ? t('workspace.panel.cutMultiple', { count: selected.length }) : t('workspace.panel.cut'), separatorBefore: true, hint: 'Ctrl+X', disabled: busy, onSelect: () => copySelection('cut', selected) },
      { id: 'copy', label: selected.length > 1 ? t('workspace.panel.copyMultiple', { count: selected.length }) : t('workspace.panel.copy'), hint: 'Ctrl+C', onSelect: () => copySelection('copy', selected) })
    items.push({ id: 'paste', label: t('workspace.panel.paste'), hint: 'Ctrl+V', disabled: busy || !clipboard?.paths.length || clipboard.owner !== requestKey, onSelect: () => void pasteInto(directory) })
    if (entry) items.push({ id: 'reveal', label: t('workspace.panel.revealInExplorer'), separatorBefore: true, disabled: target.expectedEngine?.mode === 'remote',
      hint: target.expectedEngine?.mode === 'remote' ? t('workspace.panel.remoteFileHint') : undefined, onSelect: () => void revealFile(entry.path) })
    if (selected.length) items.push({ id: 'delete', label: selected.length > 1 ? t('workspace.panel.deleteMultiple', { count: selected.length }) : t('workspace.panel.deleteConfirm'), separatorBefore: true, hint: 'Delete', danger: true, disabled: busy, onSelect: () => void deletePaths(selected) })
    items.push({ id: 'refresh', label: t('workspace.panel.refresh'), separatorBefore: true, disabled: busy, onSelect: () => void refresh() })
    items.push(...pluginMenu.map((item, index) => ({ ...item, separatorBefore: index === 0, disabled: busy || item.disabled,
      icon: item.icon ? <Icon name={extensionIcon(item.icon)} size={14} /> : undefined })))
    return items
  }

  const selectRow = (event: ReactMouseEvent, entry: FsEntry): void => {
    if (event.button !== 0) return
    treeRef.current?.focus({ preventScroll: true })
    if (event.shiftKey) {
      const anchor = selectionAnchor.current ?? cursorPath ?? entry.path
      const from = rows.findIndex(row => pathKey(row.entry.path) === pathKey(anchor)), to = rows.findIndex(row => row.entry.path === entry.path)
      const selected = rows.slice(Math.min(Math.max(0, from), to), Math.max(from, to) + 1).map(row => row.entry.path)
      updateMemory({ cursorPath: entry.path, selection: selected }); return
    }
    selectionAnchor.current = entry.path
    if (event.ctrlKey || event.metaKey) {
      const next = new Set(selection); if (next.has(entry.path)) next.delete(entry.path); else next.add(entry.path)
      updateMemory({ cursorPath: entry.path, selection: [...next] }); return
    }
    activateRow(entry.path)
  }

  if (!sessionId) {
    return <div className="work-workspace-panel work-workspace-panel--empty"><Icon name="folder-outline" size={24} /><strong>{t('workspace.panel.notReadyTitle')}</strong><span>{t('workspace.panel.notReadyDesc')}</span></div>
  }

  return <section className="work-workspace-panel" aria-label={t('workspace.panel.ariaLabel')} data-session-id={sessionId} data-view={searchVisible ? 'search' : 'files'}>
    <header className="work-workspace-panel__header">
      <button type="button" className="work-quiet-button work-workspace-panel__search-toggle"
        aria-label={t('workspace.panel.searchWorkspace')} aria-pressed={searchVisible} title={searchVisible ? t('workspace.panel.backToFiles') : t('workspace.panel.searchWorkspace')} disabled={!target}
        onClick={() => {
          if (searchVisible) setSearchScope(null)
          else { setSearchScope(requestKey); setVisitedSearchScope(requestKey) }
        }}><Icon name="search" size={15} /></button>
      <div className="work-workspace-panel__actions" role="toolbar" aria-label={t('workspace.panel.toolbarAria')} hidden={searchVisible}>
        <button type="button" className="work-quiet-button" title={t('workspace.panel.newFile')} aria-label={t('workspace.panel.newFile')} onClick={() => { const directory = destination(entryFor(cursorPath)); if (directory) beginName({ kind: 'file', directory }) }} disabled={!target || busy}><Icon name="file-plus-outline" size={15} /></button>
        <button type="button" className="work-quiet-button" title={t('workspace.panel.newFolder')} aria-label={t('workspace.panel.newFolder')} onClick={() => { const directory = destination(entryFor(cursorPath)); if (directory) beginName({ kind: 'folder', directory }) }} disabled={!target || busy}><Icon name="folder-plus" size={15} /></button>
        <button type="button" className="work-quiet-button" title={sortMode === 'default' ? t('workspace.panel.sortFoldersFirst') : t('workspace.panel.sortByName')} aria-label={t('workspace.panel.toggleSortAria')} onClick={() => setSortMode(previous => previous === 'default' ? 'name' : 'default')} disabled={!target}><Icon name="sort" size={15} /></button>
        <button type="button" className="work-quiet-button" title={t('workspace.panel.locateActive')} aria-label={t('workspace.panel.locateActive')} onClick={() => void locateActive()} disabled={!target || !activeFilePath}><Icon name="locate" size={15} /></button>
        <button type="button" className="work-quiet-button" title={t('workspace.panel.collapseAll')} aria-label={t('workspace.panel.collapseAll')} onClick={() => {
          if (!target) return
          if (nameFilter) setFilterCollapsed({ key: filterKey, paths: new Set(rows.filter(row => row.entry.isDirectory && pathKey(row.entry.path) !== pathKey(target.root)).map(row => pathKey(row.entry.path))) })
          else setExpanded(new Set([target.root]))
        }} disabled={!target}><Icon name="collapse-all" size={15} /></button>
        <button type="button" className="work-quiet-button" title={t('workspace.panel.refresh')} aria-label={t('workspace.panel.refreshAria')} onClick={() => void refresh()} disabled={!target || busy || loadingDirs.size > 0}>{loadingDirs.size > 0 ? <Spinner size={14} /> : <Icon name="refresh" size={15} />}</button>
      </div>
    </header>
    {target && visitedSearchScope === requestKey ? <div className="work-workspace-panel__search" hidden={!searchVisible}>
      <WorkspaceSearch key={target.key} target={target} active={active && searchVisible} onOpenFile={(path, reveal) => {
        updateMemory({ activeFilePath: path }); onOpenFile?.(path, target, reveal)
      }} />
    </div> : null}
    <div className="work-workspace-panel__files" hidden={searchVisible}>
    <div className="work-workspace-panel__filter-wrap ui-input-shell ui-input-shell--compact">
      <Icon name="search" size={15} />
      <input className="ui-input-field" type="text" value={nameFilterRaw} onChange={event => setNameFilterRaw(event.target.value)} placeholder={t('workspace.panel.filterPlaceholder')} aria-label={t('workspace.panel.filterAria')}
        title={t('workspace.panel.filterTitle')} />
      {nameFilterRaw ? <button type="button" aria-label={t('workspace.panel.clearFilter')} onClick={() => setNameFilterRaw('')}><Icon name="close" size={13} /></button> : null}
    </div>
    {nameFilter && (filtering || currentScan?.progress.failed || currentScan?.progress.limited) ? <div className="work-workspace-panel__filter-status" role="status" aria-live="polite">
      {filtering ? <><Spinner size={12} /><span>{t('workspace.panel.scanningSubdirs')}</span></>
        : <span>{currentScan?.progress.limited ? t('workspace.panel.scanLimited') : t('workspace.panel.scanPartialFailure')}</span>}
    </div> : null}
    {error ? <div className="work-workspace-panel__error" role="alert">
      <div className="work-workspace-panel__error-summary"><Icon name="alert-circle" size={15} />
        <span>{/ENOENT|no such file|Bound workspace is no longer available/i.test(error) ? t('workspace.panel.dirUnavailable') : t('workspace.panel.operationIncomplete')}</span>
        <button type="button" onClick={() => void refresh()}>{t('workspace.panel.retry')}</button>
        <DismissButton onDismiss={() => setError('')} disabled={busy || loadingDirs.size > 0} />
      </div>
      <details key={error}><summary>{t('workspace.panel.details')}</summary><pre>{error}</pre></details>
    </div> : null}
    <FileTreeView rows={rows} motionScope={scope?.key ?? requestKey} treeRef={treeRef} focused={focused} viewportHeight={viewportHeight} scrollTop={scrollTop}
      cursorPath={cursorPath} filter={nameFilter} onScroll={onScroll} aria-busy={!ready || loadingDirs.size > 0 || filtering} multiSelect
      empty={!loadingDirs.size && !filtering && (!nameFilter || !currentScan?.progress.failed && !currentScan?.progress.limited) && rows.length === (workspaceRoot ? 1 : 0) && Boolean(target && (nameFilter || expanded.has(target.root)))}
      emptyText={nameFilter ? t('workspace.panel.emptyFilter') : t('workspace.panel.emptyDir')}
      onRowMouseDown={selectRow} onRowContextMenu={openContext}
      onContextMenu={event => { if (!(event.target as HTMLElement).closest('.tree-row')) openContext(event, null) }}
      onStickyMouseDown={(_event, entry) => { setCursorPath(entry.path); revealRow(entry.path) }}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onKeyDown={onTreeKeyDown} />
    </div>
    {active && menu?.owner === requestKey ? <ContextMenu key={`menu:${menu.owner}:${menu.revision}`} x={menu.x} y={menu.y} items={menuItems()} anchor={treeRef.current} closeOnAnchorPointerDown
      onClose={() => setMenu(previous => previous === menu ? null : previous)} /> : null}
    {active && nameAction?.owner === requestKey ? <PromptDialog key={`name:${nameAction.owner}:${nameAction.revision}`}
      title={nameAction.action.kind === 'rename' ? t('workspace.panel.rename') : nameAction.action.kind === 'file' ? t('workspace.panel.newFile') : t('workspace.panel.newFolder')}
      label={nameAction.action.kind === 'rename' ? t('workspace.panel.newNameLabel') : t('workspace.panel.nameLabel')} initialValue={nameAction.action.kind === 'rename' ? nameAction.action.entry.name : ''}
      confirmLabel={nameAction.action.kind === 'rename' ? t('workspace.panel.rename') : t('workspace.panel.create')} validate={validateSessionEntryName}
      onConfirm={submitName} onClose={() => setNameAction(previous => previous === nameAction ? null : previous)} /> : null}
  </section>
})
