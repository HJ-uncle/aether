/**
 * Git 变更面板主容器
 *
 * 为什么存在：Agent 会在用户工作区直接改文件，用户需要一个不依赖 Agent 自述的
 * 核对手段 —— 「它到底动了哪些文件 / 现在能提交什么 / 历史上做过什么」在这里一眼可见。
 *
 * 面板结构自上而下：
 *   1. 顶部工具条：变更计数 + 视图/排序菜单 + pull/push/fetch/refresh + 更多操作二级菜单
 *   2. 分支条（GitBranchBar）+ 提交条（GitCommitBar）——同步/拉取/推送已归入提交条，
 *   3. 多选批量操作条（选中 ≥2 时出现）
 *   4. 内容区：合并冲突横幅 → 合并更改组 → 暂存的更改组 → 更改组 → 提交历史 → 存储
 *   5. 底部汇总（+增/-删行数）
 *   6. 非仓库态 / 克隆流程中的空态
 *
 * 文件行打开现有编辑区中的 Monaco 差异视图；双击仍可直接打开源码。
 * 与源组件的关键偏差：
  *   - 冲突文件在源码中按块解决；面板的批量入口仍打开文件供用户逐块核对。
 *   - 弹窗体系：Element Plus 的 ElMessageBox 换成 aether 的 Dialog/PromptDialog/ContextMenu。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX
} from 'react'
import type {
  GitCommitInfo,
  GitCommitRef,
  GitFileChange,
  GitLogEntry,
  GitStashEntry
} from '@shared/git-types'
import { classifyGitError } from '@shared/git-error-state'
import { ErrorText } from '@renderer/ui/ErrorText'
import { documentKey, openFile } from '@renderer/core/editor/editor-store'
import { FileGlyph } from '@renderer/features/explorer/FileGlyph'
import { FILE_TREE_ROW_HEIGHT } from '@renderer/features/explorer/FileTreeRow'
import { openGitDiff } from './git-diff-navigation'
import { startCloneFlow, useGitCloneFlow } from '@renderer/core/git/git-clone-flow'
import {
  changeCountOf,
  conflictFilesOf,
  stagedFilesOf,
  totalAdditionsOf,
  totalDeletionsOf,
  unstagedFilesOf,
  busyOperationOf
} from '@renderer/core/git/git-store'
import { useGitActions, useGitStore, useGitHost } from '@renderer/core/git/git-context'
import { assertGitTarget } from '@renderer/core/git/git-target'
import { getEngineSource } from '@renderer/core/engine/source'
import { executeCommand } from '@renderer/core/platform/commands'
import { setLayout } from '@renderer/core/platform/layout-state'
import { paths } from '@renderer/core/workspace/fs-client'
import {
  forgetRecentFolder,
  getRecentFolders,
  onRecentFoldersChanged
} from '@renderer/core/workspace/recent-folders'
import { openFolderAt, useWorkspace } from '@renderer/core/workspace/workspace-store'
import { ContextMenu, type ContextMenuItem } from '@renderer/ui/ContextMenu'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { Dialog } from '@renderer/ui/Dialog'
import { PromptDialog } from '@renderer/ui/PromptDialog'
import { MotionPresence, useMotionPresence, useMotionValue } from '@renderer/ui/MotionPresence'
import { Select } from '@renderer/ui/Select'
import { Icon, type IconName } from '@renderer/ui/icons'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { Spinner } from '@renderer/ui/ui-primitives'
import { GitBranchBar } from './GitBranchBar'
import { GitChangeRow } from './GitChangeRow'
import { GitVirtualList } from './GitVirtualList'
import { GitChangeTreeRow } from './GitChangeTreeNode'
import {
  buildGitChangeTree,
  collectGitChangeTreeDirKeys,
  collectGitChangeTreeFiles,
  flattenGitChangeTree,
  type GitChangeTreeFlatRow,
  type GitChangeTreeNodeData
} from '@renderer/core/git/git-change-tree'
import { GitCommitBar } from './GitCommitBar'
import { type GitCommitMenuAvailability, type GitCommitMenuActions } from './GitCommitBar'

import { GitRepositoryNotice } from './GitRepositoryNotice'
import { GitOutputDialog } from './GitOutputDialog'
import { GitAskpassDialog } from './GitAskpassDialog'
import { GitCommitDetailDialog } from './GitCommitDetailDialog'
import { GitCommitHoverCard } from './GitCommitHoverCard'
import {
  GitHistoryGraph,
  GitHistoryGraphContinuation,
  gitHistoryGraphWidth,
  GIT_HISTORY_ROW_HEIGHT
} from './GitHistoryGraph'
import { GitCommitFiles } from './GitCommitFiles'
import { buildHistoryViewModels } from '@renderer/core/git/git-history-graph'
import { GitCloneOverlay } from './GitCloneOverlay'
import { configureGitCloneFlow } from './clone-hooks'
import { GitPickDialog } from './GitPickDialog'
import { GitMultiPickDialog } from './GitMultiPickDialog'
import { branchPickOptions, commitPickOptions, remoteBranchPickOptions, remotePickOptions, stashPickOptions, tagPickOptions, type GitPickOption } from './git-pick-options'
import { GitStashHoverCard } from './GitStashHoverCard'
import { setGitMenuTarget } from './git-menu'
import { compareLocaleText, t, useI18n } from '@renderer/core/i18n'


/** 历史每页大小，对齐源组件 LOG_PAGE_SIZE */
const LOG_PAGE_SIZE = 50

type ChangeGroup = 'staged' | 'unstaged' | 'conflict'
type ViewMode = 'list' | 'tree'
type SortBy = 'path' | 'status'

/** 状态排序权重：新增 > 修改 > 删除 > 重命名 > 复制 > 未跟踪（对齐源组件 STATUS_ORDER） */
const STATUS_ORDER: Record<string, number> = {
  added: 0,
  modified: 1,
  deleted: 2,
  renamed: 3,
  copied: 4,
  untracked: 5
}

function sortFiles(files: GitFileChange[], sortBy: SortBy): GitFileChange[] {
  const arr = [...files]
  if (sortBy === 'path') {
    arr.sort((a, b) => compareLocaleText(a.path, b.path))
  } else {
    arr.sort((a, b) => {
      const diff = (STATUS_ORDER[a.changeType] ?? 9) - (STATUS_ORDER[b.changeType] ?? 9)
      return diff !== 0 ? diff : compareLocaleText(a.path, b.path)
    })
  }
  return arr
}

/** ref 展示排序：head > remote > tag > 其他（对齐源 compareRefs） */
function compareRefs(a: GitCommitRef, b: GitCommitRef): number {
  const rank = (r: GitCommitRef): number =>
    r.type === 'head' ? 0 : r.type === 'remote' ? 1 : r.type === 'tag' ? 2 : 3
  return rank(a) - rank(b)
}

/** 行内 refs 徽章：最多 2 个，按 head/remote/tag 排序 */
function commitRefs(commit: GitLogEntry): GitCommitRef[] {
  return (commit.refs ?? []).slice().sort(compareRefs).slice(0, 2)
}

function refBadgeClass(ref: GitCommitRef): string {
  return `git-panel__ref-badge git-panel__ref-badge--${ref.type}`
}

function refBadgeText(ref: GitCommitRef): string {
  if (ref.type === 'head') return `● ${ref.name}`
  if (ref.type === 'tag') return `⚑ ${ref.name}`
  return ref.name
}

/** 提交时间显示：短格式 MM-dd HH:mm（对齐源 formatCommitDate） */
function formatCommitDate(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function isWorkspaceUnavailableError(errorCode: string | undefined, message: string): boolean {
  return classifyGitError(errorCode, message) === 'workspace-unavailable'
}

function isGitNotInstalledError(errorCode: string | undefined, message: string): boolean {
  return classifyGitError(errorCode, message) === 'git-not-installed'
}

/** stash 时间：ISO → 中文相对时间，超过一周显示具体日期 */
function formatStashDate(iso?: string): string {
  if (!iso) return ''
  const ts = new Date(iso).getTime()
  if (Number.isNaN(ts)) return iso
  const diff = Date.now() - ts
  if (diff < 60_000) return t('git.time.justNow')
  if (diff < 3600_000) return t('git.time.minutesAgo', { count: Math.floor(diff / 60_000) })
  if (diff < 86400_000) return t('git.time.hoursAgo', { count: Math.floor(diff / 3600_000) })
  if (diff < 604800_000) return t('git.time.daysAgo', { count: Math.floor(diff / 86400_000) })
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** stash 默认消息前缀「On <branch>:」——拆出分支单独展示 */
const STASH_DEFAULT_RE = /^On ([^:]+):\s*/
function stashDisplayMessage(message: string): string {
  const m = STASH_DEFAULT_RE.exec(message)
  const rest = m ? message.slice(m[0].length).trim() : message.trim()
  return rest || t('git.stash.noMessage')
}
function stashBranchLabel(message: string): string {
  return STASH_DEFAULT_RE.exec(message)?.[1] ?? ''
}

/** 历史视图模型：泳道几何由 core/git/git-history-graph 的 buildHistoryViewModels 预计算 */
interface HistoryVM {
  hash: string
  commit: GitLogEntry
  isIncoming: boolean
  graph: import('@renderer/core/git/git-history-graph').HistoryItemViewModel
}

/**
 * 面板内确认弹窗的统一入口（原内联 confirmState 的薄封装）。
 * 参数顺序沿用旧签名 (message, title, confirmLabel, danger)，内部转给全局 confirmDialog。
 */
function confirmAction(
  message: string,
  title: string,
  confirmLabel = t('git.common.confirm'),
  danger = false
): Promise<boolean> {
  return confirmDialog({ title, body: message, confirmText: confirmLabel, danger, className: 'git-dialog' })
}

interface PromptState {
  id: number
  title: string
  label: string
  initialValue?: string
  allowEmpty?: boolean
  resolve: (value: string | null) => void
}

interface PickState {
  id: number
  title: string
  description: string
  options: GitPickOption[]
  resolve: (value: string | null) => void
}

interface MultiPickState extends Omit<PickState, 'resolve'> {
  resolve: (values: string[] | null) => void
}

interface StashDetailState {
  index: number
  branch: string
  message: string
  date: string
  hash: string
  /** 本次存储涉及的文件（stash show --name-only）；null = 加载中 */
  files: string[] | null
}

interface HoverCardState {
  visible: boolean
  commit: GitLogEntry | null
  anchor: DOMRect | null
}
interface StashHoverState {
  visible: boolean
  stash: GitStashEntry | null
  anchor: DOMRect | null
}

interface CommitDetailState {
  loading: boolean
  info?: GitCommitInfo
  error?: string
}

export function GitChangesPanel({ onOpenGit }: { onOpenGit?: () => void }): JSX.Element {
  const { locale, t } = useI18n()
  const quick = Boolean(onOpenGit)
  const {
    createBranch,
    createTag,
    deleteTag,
    deleteRemoteTag,
    deleteRemoteBranch,
    deleteBranch,
    discardWorktree,
    discardWorktreeFiles,
    fetchRemote,
    gitInitRepo,
    loadCurrentUser,
    loadHistoryAuthors,
    loadLog,
    ensureLog,
    loadStashes,
    loadTags,
    loadRemotes,
    loadRemoteBranches,
    loadBranches,
    sync,
    merge,
    mergeAbort,
    publishBranch,
    pull,
    pullRebase,
    push,
    pushForce,
    pushTag,
    pushTags,
    pullFrom,
    pushTo,
    pushToBranch,
    pushToMany,
    rebase,
    rebaseAbort,
    refreshGit,
    selectGitFile,
    reloadLog,
    renameBranch,
    revertCommit,
    addRemote,
    removeRemote,
    cherryPick,
    cherryPickAbort,
    commitAmend,
    undoCommit,
    commitEmpty,
    setHistoryFilter,
    stageFiles,
    stashApply,
    stashDrop,
    stashDropBatch,
    stashPop,
    stashPush,
    stashPushStaged,
    stashClear,
    unstage,
    stage,
    unstageFiles
  } = useGitActions()
  const store = useGitActions()
  const host = useGitHost()
  const git = useGitStore()
  useEffect(() => {
    if (!quick) return
    const frame = requestAnimationFrame(() => panelRootRef.current?.querySelector('textarea')?.focus())
    return () => cancelAnimationFrame(frame)
  }, [quick])
  const [slowInitialRead, setSlowInitialRead] = useState(false)
  useEffect(() => {
    setSlowInitialRead(false)
    if (!git.loading || git.loaded || host.unavailableReason) return
    const timer = window.setTimeout(() => setSlowInitialRead(true), 5000)
    return () => window.clearTimeout(timer)
  }, [git.loading, git.loaded, host.unavailableReason])
  const cloneFlow = useGitCloneFlow()
  const connectionWorkspace = useWorkspace(!host.task)
  const workspace = { root: host.task ? (host.cwd ?? git.cwd) : connectionWorkspace.root }
  const workspaceUnavailable = isWorkspaceUnavailableError(git.errorCode, git.errorMessage)
  const gitNotInstalled = isGitNotInstalledError(git.errorCode, git.errorMessage)
  const gitRepoAvailable = git.isRepo && !workspaceUnavailable && !gitNotInstalled
  const recentFolders = useSyncExternalStore(onRecentFoldersChanged, getRecentFolders)

  // 克隆流程的宿主回调（目录选择/确认/打开工作区）幂等注入一次。
  useEffect(() => {
    if (!host.task) configureGitCloneFlow()
  }, [host.task])

  // ---------- 展开态 ----------
  const [stagedExpanded, setStagedExpanded] = useState(true)
  const [unstagedExpanded, setUnstagedExpanded] = useState(true)
  const [conflictExpanded, setConflictExpanded] = useState(true)
  const [stashExpanded, setStashExpanded] = useState(false)
  const [historyExpanded, setHistoryExpanded] = useState(false)
  const [fullHistoryGraph, setFullHistoryGraph] = useState(false)
  const [viewMode, setViewMode] = useState<ViewMode>('tree')
  const [sortBy, setSortBy] = useState<SortBy>('path')
  const [collapsedConflictDirs, setCollapsedConflictDirs] = useState<ReadonlySet<string>>(() => new Set())
  const [collapsedStagedDirs, setCollapsedStagedDirs] = useState<ReadonlySet<string>>(() => new Set())
  const [collapsedUnstagedDirs, setCollapsedUnstagedDirs] = useState<ReadonlySet<string>>(() => new Set())
  const [initializing, setInitializing] = useState(false)
  const [notice, setNotice] = useState('')
  const [outputOpen, setOutputOpen] = useState(false)

  // ---------- 菜单 ----------
  const [viewMenuOpen, setViewMenuOpen] = useState(false)
  const [viewMenuPos, setViewMenuPos] = useState({ x: 0, y: 0 })
  const viewMenuTriggerRef = useRef<HTMLButtonElement>(null)
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const [moreMenuPos, setMoreMenuPos] = useState({ x: 0, y: 0 })
  const moreMenuTriggerRef = useRef<HTMLButtonElement>(null)
  const [contextMenu, setContextMenu] = useState<{
    x: number
    y: number
    file: GitFileChange
  } | null>(null)
  const [dirContextMenu, setDirContextMenu] = useState<{
    x: number
    y: number
    group: ChangeGroup
    node: GitChangeTreeNodeData
  } | null>(null)
  const [commitMenu, setCommitMenu] = useState<{
    x: number
    y: number
    commit: GitLogEntry
  } | null>(null)

  // ---------- 对话框 ----------
  const [promptState, setPromptState] = useState<PromptState | null>(null)
  const promptSequence = useRef(0)
  const [pickState, setPickState] = useState<PickState | null>(null)
  const [multiPickState, setMultiPickState] = useState<MultiPickState | null>(null)
  const [pushResult, setPushResult] = useState<{ title: string; detail: string; success: boolean } | null>(null)
  const [commitDetailHash, setCommitDetailHash] = useState('')
  const [stashDetail, setStashDetail] = useState<StashDetailState | null>(null)
  // Resolve Git decisions immediately; retain only their presentation through
  // exit so a fast follow-up request cannot be closed by an older dialog.
  const pickMotion = useMotionPresence(Boolean(pickState))
  const shownPick = useMotionValue(pickState)
  const multiPickMotion = useMotionPresence(Boolean(multiPickState))
  const shownMultiPick = useMotionValue(multiPickState)
  const pushResultMotion = useMotionPresence(Boolean(pushResult))
  const shownPushResult = useMotionValue(pushResult)
  const stashDetailMotion = useMotionPresence(Boolean(stashDetail))
  const shownStashDetail = useMotionValue(stashDetail)
  const [stashMenu, setStashMenu] = useState<{ x: number; y: number; stash: GitStashEntry } | null>(
    null
  )

  // ---------- 多选 ----------
  const [selection, setSelection] = useState<Map<string, GitFileChange>>(new Map())
  const selectionAnchorRef = useRef('')
  const [batchBusy, setBatchBusy] = useState(false)
  const [expandedHunks, setExpandedHunks] = useState<Set<string>>(() => new Set())
  const panelRootRef = useRef<HTMLDivElement>(null)
  const [panelVisible, setPanelVisible] = useState(false)
  const [commitAvailability, setCommitAvailability] = useState<GitCommitMenuAvailability | null>(null)
  const [commitActions, setCommitActions] = useState<GitCommitMenuActions | null>(null)


  // ---------- 历史 ----------
  const [expandedCommitHash, setExpandedCommitHash] = useState('')
  const retainedCommitKeys = useMemo<ReadonlySet<string>>(
    () => (expandedCommitHash ? new Set([expandedCommitHash]) : new Set()),
    [expandedCommitHash]
  )
  const [commitDetails, setCommitDetails] = useState<ReadonlyMap<string, CommitDetailState>>(
    () => new Map()
  )
  const commitDetailsRef = useRef(new Map<string, CommitDetailState>())
  const commitDetailGeneration = useRef(0)
  const engineSource = getEngineSource()
  useLayoutEffect(() => {
    commitDetailGeneration.current += 1
    commitDetailsRef.current = new Map()
    setCommitDetails(commitDetailsRef.current)
    setExpandedCommitHash('')
    setCollapsedConflictDirs(new Set())
    setCollapsedStagedDirs(new Set())
    setCollapsedUnstagedDirs(new Set())
    return () => {
      commitDetailGeneration.current += 1
    }
  }, [store, git.cwd, engineSource])
  const [commitHover, setCommitHover] = useState<HoverCardState>({
    visible: false,
    commit: null,
    anchor: null
  })
  const commitHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const historyDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sentinelRef = useRef<HTMLDivElement | null>(null)

  // ---------- stash ----------
  const [stashHover, setStashHover] = useState<StashHoverState>({
    visible: false,
    stash: null,
    anchor: null
  })
  const stashHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [stashSelectionMode, setStashSelectionMode] = useState(false)
  const [stashSelected, setStashSelected] = useState<Set<number>>(new Set())
  const [stashBatchDropping, setStashBatchDropping] = useState(false)

  useEffect(() => {
    return () => {
      // A hidden task must not launch delayed reads or revive an old hover card.
      for (const timer of [historyDebounceRef, commitHoverTimerRef, stashHoverTimerRef]) {
        if (timer.current) clearTimeout(timer.current)
        timer.current = null
      }
    }
  }, [store, git.cwd, engineSource])

  // ---------- 派生数据（useMemo 隔离，store 无 selector 会整体重渲染） ----------
  const staged = useMemo(() => sortFiles(stagedFilesOf(git), sortBy), [git.files, sortBy])
  const unstaged = useMemo(() => sortFiles(unstagedFilesOf(git), sortBy), [git.files, sortBy])
  const conflicts = useMemo(() => sortFiles(conflictFilesOf(git), sortBy), [git.files, sortBy])
  const conflictTree = useMemo(() => buildGitChangeTree(quick ? [] : conflicts), [quick, conflicts])
  const stagedTree = useMemo(() => buildGitChangeTree(quick ? [] : staged), [quick, staged])
  const unstagedTree = useMemo(() => buildGitChangeTree(quick ? [] : unstaged), [quick, unstaged])
  const conflictTreeRows = useMemo(
    () => flattenGitChangeTree(conflictTree, collapsedConflictDirs),
    [conflictTree, collapsedConflictDirs]
  )
  const stagedTreeRows = useMemo(
    () => flattenGitChangeTree(stagedTree, collapsedStagedDirs),
    [stagedTree, collapsedStagedDirs]
  )
  const unstagedTreeRows = useMemo(
    () => flattenGitChangeTree(unstagedTree, collapsedUnstagedDirs),
    [unstagedTree, collapsedUnstagedDirs]
  )
  const toggleTreeDir = useCallback((group: ChangeGroup, dirKey: string): void => {
    const setCollapsed =
      group === 'staged'
        ? setCollapsedStagedDirs
        : group === 'unstaged'
          ? setCollapsedUnstagedDirs
          : setCollapsedConflictDirs
    setCollapsed((previous) => {
      const next = new Set(previous)
      if (next.has(dirKey)) next.delete(dirKey)
      else next.add(dirKey)
      return next
    })
  }, [])
  const changeCount = useMemo(() => changeCountOf(git), [git.files])
  const totalAdditions = useMemo(() => totalAdditionsOf(git), [git.files])
  const totalDeletions = useMemo(() => totalDeletionsOf(git), [git.files])
  const busyOperation = busyOperationOf(git)
  const gitBusy = git.committing || busyOperation !== ''
  const stashWriteBusy = gitBusy || batchBusy || stashBatchDropping
  const historyWriteBusy = gitBusy || batchBusy || stashBatchDropping
  const canWriteHistory = useCallback((): boolean => {
    // New commits can appear before the originating mutation finishes its
    // refresh. Read the current store again after a menu click or confirmation.
    const latest = store.getGitState()
    return !latest.committing && !busyOperationOf(latest) && !batchBusy && !stashBatchDropping
  }, [store, batchBusy, stashBatchDropping])
  const canWriteStash = useCallback((): boolean => {
    // Refresh can publish the new stash before the mutation's finally releases it.
    // Recheck at invocation as well as disabling controls in the rendered snapshot.
    const latest = store.getGitState()
    return !latest.committing && !busyOperationOf(latest) && !batchBusy && !stashBatchDropping
  }, [store, batchBusy, stashBatchDropping])

  const historyFilterActive =
    git.historySearch.trim() !== '' ||
    git.historyAuthor.trim() !== '' ||
    git.historyRef.trim() !== ''

  const historyVMs = useMemo<HistoryVM[]>(() => {
    if (quick) return []
    // 无过滤时把远端领先提交拼在本地历史之上；过滤态不拼（与 incoming 重叠会撞 key）
    const showIncoming =
      !historyFilterActive && git.commits.length > 0 && git.incomingCommits.length > 0
    const merged = showIncoming ? [...git.incomingCommits, ...git.commits] : git.commits
    const incomingHashes = new Set(git.incomingCommits.map((c) => c.hash))
    const graphs = buildHistoryViewModels(merged, git.commits[0]?.hash ?? '')
    return merged.map((commit, i) => {
      const info = commitDetails.get(commit.hash)?.info
      return {
        hash: commit.hash,
        commit: info ? { ...commit, body: info.body, fileChanges: info.fileChanges } : commit,
        isIncoming: showIncoming && incomingHashes.has(commit.hash),
        graph: graphs[i]
      }
    })
  }, [quick, git.commits, git.incomingCommits, historyFilterActive, commitDetails])
  // Only the horizontal scroll range uses the widest row. Each commit keeps
  // its own graph width so early, narrow rows don't inherit empty lane space.
  const fullHistoryGraphWidth = useMemo(() => historyVMs.reduce(
    (width, vm) => Math.max(width, gitHistoryGraphWidth(vm.graph, true)), 22
  ), [historyVMs])

  // ---------- 通用弹窗辅助 ----------
  const promptInput = useCallback(
    (
      title: string,
      label: string,
      options: { initialValue?: string; allowEmpty?: boolean } = {}
    ): Promise<string | null> =>
      new Promise((resolve) => {
        setPromptState({
          id: ++promptSequence.current,
          title,
          label,
          initialValue: options.initialValue,
          allowEmpty: options.allowEmpty,
          resolve
        })
      }),
    []
  )

  const pickOption = useCallback(
    (title: string, description: string, options: PickState['options']): Promise<string | null> =>
      new Promise((resolve) => {
        setPickState({ id: ++promptSequence.current, title, description, options, resolve })
      }),
    []
  )

  // ---------- 文件打开 ----------
  const toAbsolute = useCallback(
    (path: string): string => {
      if (/^[a-zA-Z]:[\\/]/.test(path) || path.startsWith('/')) return path
      return paths.join(git.cwd, path)
    },
    [git.cwd]
  )

  const openSourceFile = useCallback(
    (path: string): void => {
      if (host.onOpenFile) {
        void host.onOpenFile(path)
        return
      }
      if (host.task) return
      const abs = toAbsolute(path)
      void openFile(abs)
      setLayout({ activeEditorView: documentKey(abs) })
    },
    [toAbsolute, host]
  )

  /** 比较独立的 Git 基线与工作区实时文档，暂存区比较保持只读。 */
  const handleSelectFile = useCallback(
    async (file: GitFileChange): Promise<void> => {
      selectGitFile(file.path)
      if (host.onOpenDiff) await host.onOpenDiff(file.path, file.staged)
      else if (!host.task) await openGitDiff(git.cwd, file.path, file.staged)
    },
    [git.cwd, host, selectGitFile]
  )

  // ---------- 多选逻辑 ----------
  const rowKey = (group: ChangeGroup, path: string): string => `${group}:${path}`
  const groupList = useCallback(
    (group: ChangeGroup): GitFileChange[] =>
      group === 'staged' ? staged : group === 'unstaged' ? unstaged : conflicts,
    [staged, unstaged, conflicts]
  )

  const handleRowSelect = useCallback(
    (group: ChangeGroup, file: GitFileChange, event: React.MouseEvent): void => {
      if (event.ctrlKey || event.metaKey) {
        const key = rowKey(group, file.path)
        setSelection((prev) => {
          const next = new Map(prev)
          if (next.has(key)) next.delete(key)
          else next.set(key, file)
          return next
        })
        selectionAnchorRef.current = key
        return
      }
      if (event.shiftKey) {
        const treeRows =
          group === 'staged'
            ? stagedTreeRows
            : group === 'unstaged'
              ? unstagedTreeRows
              : conflictTreeRows
        const list =
          viewMode === 'tree'
            ? treeRows.flatMap((row) => (row.node.file ? [row.node.file] : []))
            : groupList(group)
        const targetIdx = list.findIndex((f) => f.path === file.path)
        if (targetIdx < 0) return
        const anchorIdx = selectionAnchorRef.current
          ? list.findIndex((f) => rowKey(group, f.path) === selectionAnchorRef.current)
          : -1
        const from = anchorIdx >= 0 ? Math.min(anchorIdx, targetIdx) : targetIdx
        const to = anchorIdx >= 0 ? Math.max(anchorIdx, targetIdx) : targetIdx
        setSelection(() => {
          const next = new Map<string, GitFileChange>()
          for (let i = from; i <= to; i++) next.set(rowKey(group, list[i].path), list[i])
          return next
        })
        return
      }
      selectionAnchorRef.current = rowKey(group, file.path)
      setSelection(new Map([[rowKey(group, file.path), file]]))
      void handleSelectFile(file)
    },
    [viewMode, conflictTreeRows, stagedTreeRows, unstagedTreeRows, groupList, handleSelectFile]
  )

  const clearSelection = useCallback((): void => setSelection(new Map()), [])

  /** 把相对路径追加到 .gitignore（经 IPC，主进程幂等写入）；成功后刷新状态 */
  const handleAppendGitignore = useCallback(
    async (file: GitFileChange): Promise<void> => {
      const res = await store.appendGitignore(file.path)
      if (!res.success) setNotice(res.error ?? t('git.changes.appendGitignoreFailed'))
    },
    [store]
  )

  const pathsOfGroup = useCallback(
    (group: ChangeGroup): string[] => {
      const prefix = `${group}:`
      return [...selection.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length))
    },
    [selection]
  )
  const selectedWorktreePaths = useMemo(
    () => [...new Set([...pathsOfGroup('unstaged'), ...pathsOfGroup('conflict')])],
    [pathsOfGroup]
  )
  const selectedStagedPaths = useMemo(() => pathsOfGroup('staged'), [pathsOfGroup])
  const selectedUnstagedPaths = useMemo(() => pathsOfGroup('unstaged'), [pathsOfGroup])
  const selectedDiscardablePaths = useMemo(
    () => [...new Set([...pathsOfGroup('unstaged'), ...pathsOfGroup('staged')])],
    [pathsOfGroup]
  )

  // 列表刷新后剔除已消失的行。刻意放在渲染期做（React 认可的 derived-state 调整
  // 模式），而非 effect 里 setState —— 后者会触发级联渲染并被
  // react-hooks/set-state-in-effect 拦截。
  const [prevGroups, setPrevGroups] = useState({ staged, unstaged, conflicts })
  const groupsChanged =
    staged !== prevGroups.staged ||
    unstaged !== prevGroups.unstaged ||
    conflicts !== prevGroups.conflicts
  if (groupsChanged) {
    setPrevGroups({ staged, unstaged, conflicts })
    if (selection.size > 0) {
      const alive = new Set<string>()
      for (const f of staged) alive.add(rowKey('staged', f.path))
      for (const f of unstaged) alive.add(rowKey('unstaged', f.path))
      for (const f of conflicts) alive.add(rowKey('conflict', f.path))
      let changed = false
      const next = new Map(selection)
      for (const key of [...next.keys()]) {
        if (!alive.has(key)) {
          next.delete(key)
          changed = true
        }
      }
      if (changed) setSelection(next)
    }
    if (collapsedConflictDirs.size > 0) {
      const aliveDirs = collectGitChangeTreeDirKeys(conflictTree)
      const next = new Set([...collapsedConflictDirs].filter((key) => aliveDirs.has(key)))
      if (next.size !== collapsedConflictDirs.size) setCollapsedConflictDirs(next)
    }
    if (collapsedStagedDirs.size > 0) {
      const aliveDirs = collectGitChangeTreeDirKeys(stagedTree)
      const next = new Set([...collapsedStagedDirs].filter((key) => aliveDirs.has(key)))
      if (next.size !== collapsedStagedDirs.size) setCollapsedStagedDirs(next)
    }
    if (collapsedUnstagedDirs.size > 0) {
      const aliveDirs = collectGitChangeTreeDirKeys(unstagedTree)
      const next = new Set([...collapsedUnstagedDirs].filter((key) => aliveDirs.has(key)))
      if (next.size !== collapsedUnstagedDirs.size) setCollapsedUnstagedDirs(next)
    }
  }

  // 多选锚点（Shift 范围选的起点）也是易失状态：其指向的行被刷掉后清空。
  // ref 只能在 effect/事件里读写，不能放进上面的渲染期分支。
  useEffect(() => {
    if (!groupsChanged) return
    const anchor = selectionAnchorRef.current
    if (!anchor) return
    const alive = new Set<string>()
    for (const f of staged) alive.add(rowKey('staged', f.path))
    for (const f of unstaged) alive.add(rowKey('unstaged', f.path))
    for (const f of conflicts) alive.add(rowKey('conflict', f.path))
    if (!alive.has(anchor)) selectionAnchorRef.current = ''
  }, [groupsChanged, staged, unstaged, conflicts])

  // Ctrl+A 全选 / Esc 取消选择（限定焦点在面板内）
  useEffect(() => {
    if (quick) return
    const onKey = (event: KeyboardEvent): void => {
      const root = panelRootRef.current
      if (!root || !root.contains(event.target as Node)) return
      if ((event.ctrlKey || event.metaKey) && (event.key === 'a' || event.key === 'A')) {
        const el = event.target as HTMLElement
        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable) return
        event.preventDefault()
        const next = new Map<string, GitFileChange>()
        for (const group of ['conflict', 'staged', 'unstaged'] as ChangeGroup[]) {
          for (const f of groupList(group)) next.set(rowKey(group, f.path), f)
        }
        setSelection(next)
        return
      }
      if (event.key === 'Escape' && selection.size > 0) {
        event.preventDefault()
        clearSelection()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [quick, groupList, selection.size, clearSelection])

  // ---------- 行操作 ----------
  const handleToggleStage = useCallback(async (file: GitFileChange): Promise<void> => {
    // 合并冲突文件处于 unmerged 状态，点“标记为已解决”始终执行 stage（git add），不能按 staged 反向 unstage。
    const res = file.conflict
      ? await stage(file.path)
      : file.staged
        ? await unstage(file.path)
        : await stage(file.path)
    if (!res.success) setNotice(res.error ?? t('git.common.operationFailed'))
  }, [])

  const handleDiscard = useCallback(
    async (file: GitFileChange): Promise<void> => {
      const ok = await confirmAction(
        file.staged
          ? t('git.changes.confirmUnstageFile', { path: file.path })
          : t('git.changes.confirmDiscardFile', { path: file.path }),
        t('git.changes.discardTitle'),
        t('git.changes.discardConfirm'),
        true
      )
      if (!ok) return
      const res = file.staged ? await unstage(file.path) : await discardWorktree(file.path)
      if (!res.success) setNotice(res.error ?? t('git.common.operationFailed'))
    },
    [confirmAction]
  )

  const handleBatchStage = useCallback(async (): Promise<void> => {
    if (selectedWorktreePaths.length === 0 || batchBusy) return
    setBatchBusy(true)
    try {
      const res = await stageFiles(selectedWorktreePaths)
      if (res.success) clearSelection()
      else setNotice(res.error ?? t('git.changes.stageFailed'))
    } finally {
      setBatchBusy(false)
    }
  }, [selectedWorktreePaths, batchBusy, clearSelection])

  const handleBatchUnstage = useCallback(async (): Promise<void> => {
    if (selectedStagedPaths.length === 0 || batchBusy) return
    setBatchBusy(true)
    try {
      const res = await unstageFiles(selectedStagedPaths)
      if (res.success) clearSelection()
      else setNotice(res.error ?? t('git.changes.unstageFailed'))
    } finally {
      setBatchBusy(false)
    }
  }, [selectedStagedPaths, batchBusy, clearSelection])

  const handleBatchDiscard = useCallback(async (): Promise<void> => {
    if (selectedDiscardablePaths.length === 0 || batchBusy) return
    const ok = await confirmAction(
      t('git.changes.confirmBatchDiscard', { count: selectedDiscardablePaths.length }),
      t('git.changes.batchDiscardTitle'),
      t('git.changes.discardConfirm'),
      true
    )
    if (!ok) return
    setBatchBusy(true)
    try {
      // Restore against the captured index before unstaging: the same MM path
      // may be selected in both groups, and its staged content must survive.
      if (selectedUnstagedPaths.length > 0) {
        const res = await discardWorktreeFiles(selectedUnstagedPaths)
        if (!res.success) {
          setNotice(res.error ?? t('git.changes.discardWorktreeFailed'))
          return
        }
      }
      if (selectedStagedPaths.length > 0) {
        const res = await unstageFiles(selectedStagedPaths)
        if (!res.success) {
          setNotice(res.error ?? t('git.changes.unstageFailed'))
          return
        }
      }
      clearSelection()
    } finally {
      setBatchBusy(false)
    }
  }, [
    selectedDiscardablePaths,
    selectedUnstagedPaths,
    selectedStagedPaths,
    batchBusy,
    confirmAction,
    clearSelection
  ])

  const handleStageAll = useCallback(async (): Promise<void> => {
    const paths = unstaged.map((f) => f.path)
    if (paths.length === 0) return
    const res = await stageFiles(paths)
    if (!res.success) setNotice(res.error ?? t('git.common.operationFailed'))
  }, [unstaged])

  const handleUnstageAll = useCallback(async (): Promise<void> => {
    const paths = staged.map((f) => f.path)
    if (paths.length === 0) return
    const res = await unstageFiles(paths)
    if (!res.success) setNotice(res.error ?? t('git.common.operationFailed'))
  }, [staged])

  const handleDiscardAll = useCallback(async (): Promise<void> => {
    const paths = [...new Set(unstaged.map((f) => f.path))]
    if (paths.length === 0) return
    const ok = await confirmAction(
      t('git.changes.confirmDiscardAll', { count: paths.length }),
      t('git.changes.discardAllTitle'),
      t('git.changes.discardConfirm'),
      true
    )
    if (!ok) return
    const res = await discardWorktreeFiles(paths)
    if (!res.success) setNotice(res.error ?? t('git.common.operationFailed'))
  }, [unstaged, confirmAction])

  const handleDirToggleStage = useCallback(
    async (group: ChangeGroup, dirNode: GitChangeTreeNodeData): Promise<void> => {
      const paths = [...new Set(collectGitChangeTreeFiles(dirNode).map((f) => f.path))]
      if (paths.length === 0 || gitBusy || batchBusy) return
      setBatchBusy(true)
      try {
        // 合并冲突目录点“标记为已解决”始终执行 stage（git add）。
        const res = group === 'staged' ? await unstageFiles(paths) : await stageFiles(paths)
        if (!res.success) setNotice(res.error ?? t('git.common.operationFailed'))
      } finally {
        setBatchBusy(false)
      }
    },
    [gitBusy, batchBusy, stageFiles, unstageFiles]
  )

  const handleDirDiscard = useCallback(
    async (group: ChangeGroup, dirNode: GitChangeTreeNodeData): Promise<void> => {
      if (group === 'conflict') return
      const paths = [...new Set(collectGitChangeTreeFiles(dirNode).map((f) => f.path))]
      if (paths.length === 0 || gitBusy || batchBusy) return
      const ok = await confirmAction(
        group === 'staged'
          ? t('git.changes.confirmUnstageDir', { path: dirNode.key, count: paths.length })
          : t('git.changes.confirmDiscardDir', { path: dirNode.key, count: paths.length }),
        t('git.changes.discardDirTitle'),
        t('git.changes.discardConfirm'),
        true
      )
      if (!ok) return
      const latest = store.getGitState()
      if (latest.committing || busyOperationOf(latest)) return
      setBatchBusy(true)
      try {
        const res = group === 'staged' ? await unstageFiles(paths) : await discardWorktreeFiles(paths)
        if (!res.success) setNotice(res.error ?? t('git.common.operationFailed'))
      } finally {
        setBatchBusy(false)
      }
    },
    [gitBusy, batchBusy, confirmAction, store, unstageFiles, discardWorktreeFiles]
  )

  // ---------- 远端操作 ----------
  const [remoteBusy, setRemoteBusy] = useState('')
  const handleRemote = useCallback(
    async (action: 'pull' | 'push' | 'fetch'): Promise<void> => {
      if (gitBusy || remoteBusy) return
      setRemoteBusy(action)
      try {
        const res =
          action === 'pull' ? await pull() : action === 'push' ? await push() : await fetchRemote()
        if (!res.success && res.errorCode !== 'merge-conflict') setNotice(res.error ?? t('git.common.operationFailed'))
      } finally {
        setRemoteBusy('')
      }
    },
    [gitBusy, remoteBusy]
  )

  // ---------- 初始化 / 克隆 ----------
  const handleInit = useCallback(async (): Promise<void> => {
    if (initializing) return
    setInitializing(true)
    try {
      const res = await gitInitRepo()
      if (!res.success) setNotice(res.error ?? t('git.changes.initFailed'))
    } finally {
      setInitializing(false)
    }
  }, [gitInitRepo, initializing])

  useEffect(() => {
    const root = panelRootRef.current
    if (quick || !root || !root.getClientRects().length || root.closest('[hidden], [inert], [aria-hidden="true"]')) return
    setPanelVisible(true)
    const targetRoot = root
    return setGitMenuTarget({ active: true, unavailable: Boolean(host.unavailableReason) || workspaceUnavailable || gitNotInstalled, initializing, batchBusy, remoteBusy: Boolean(remoteBusy), git,
      selectedWorktreePaths, selectedStagedPaths, selectedDiscardablePaths, canClone: !host.task || Boolean(host.onClone), commit: commitAvailability ?? undefined }, {
      refresh: () => refreshGit(git.cwd), init: handleInit,
      clone: () => { if (host.onClone) host.onClone(); else startCloneFlow() },
      stageSelected: handleBatchStage, stageAll: handleStageAll,
      unstageSelected: handleBatchUnstage, unstageAll: handleUnstageAll, discardSelected: handleBatchDiscard,
      history: () => setHistoryExpanded(true),
      checkout: () => { const trigger = targetRoot.querySelector<HTMLButtonElement>('.git-branchbar__trigger'); if (trigger && !trigger.disabled && targetRoot.getClientRects().length && !targetRoot.closest('[hidden], [inert], [aria-hidden="true"]')) trigger.click() },
      ...commitActions
    })
  }, [quick, panelVisible, host, git, initializing, batchBusy, remoteBusy, selectedWorktreePaths, selectedStagedPaths, selectedDiscardablePaths,
    handleInit, handleBatchStage, handleStageAll, handleBatchUnstage, handleUnstageAll, handleBatchDiscard, commitActions, commitAvailability])

  // ---------- 历史 ----------
  useEffect(() => {
    if (quick || !git.loaded || !gitRepoAvailable || git.loading || git.operation || host.unavailableReason) return
    // Warm the retained task store even while collapsed; history has its own
    // loading/error state and never holds the file list behind a spinner.
    void ensureLog(LOG_PAGE_SIZE)
  }, [quick, ensureLog, git.cwd, git.loaded, gitRepoAvailable, git.loading, git.operation, host.unavailableReason])

  useEffect(() => {
    if (!historyExpanded || !gitRepoAvailable || host.unavailableReason) return
    void ensureLog(LOG_PAGE_SIZE)
    void loadBranches()
    void loadCurrentUser()
    void loadHistoryAuthors()
  }, [historyExpanded, git.cwd, gitRepoAvailable, host.unavailableReason, ensureLog, loadBranches, loadCurrentUser, loadHistoryAuthors])

  const handleHistoryFilterInput = useCallback((value: string): void => {
    void setHistoryFilter({ search: value }, { reload: false })
    if (historyDebounceRef.current) clearTimeout(historyDebounceRef.current)
    historyDebounceRef.current = setTimeout(() => {
      historyDebounceRef.current = null
      void reloadLog(LOG_PAGE_SIZE)
    }, 300)
  }, [])

  const handleHistoryFilterChange = useCallback((): void => {
    if (historyDebounceRef.current) {
      clearTimeout(historyDebounceRef.current)
      historyDebounceRef.current = null
    }
  }, [])

  const clearAllHistoryFilter = useCallback((): void => {
    handleHistoryFilterChange()
    void setHistoryFilter({ search: '', author: '', ref: '' })
  }, [handleHistoryFilterChange, setHistoryFilter])

  // 「加载更多」哨兵：进入视口自动翻页
  useEffect(() => {
    const el = sentinelRef.current
    if (!el) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadLog(LOG_PAGE_SIZE, true)
      },
      { rootMargin: '60px' }
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [historyExpanded, historyFilterActive, git.logExhausted, git.commits.length])

  const isMyCommit = useCallback(
    (commit: GitLogEntry): boolean => !!git.currentUser && commit.author === git.currentUser,
    [git.currentUser]
  )
  const isTodayCommit = useCallback((commit: GitLogEntry): boolean => {
    const d = new Date(commit.date)
    if (Number.isNaN(d.getTime())) return false
    const now = new Date()
    return (
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    )
  }, [])

  const loadCommitDetails = useCallback(
    async (hash: string): Promise<void> => {
      const cached = commitDetailsRef.current.get(hash)
      if (cached?.loading || cached?.info) return
      const generation = commitDetailGeneration.current
      const cwd = git.cwd
      const source = getEngineSource()
      const current = (): boolean =>
        generation === commitDetailGeneration.current &&
        source === getEngineSource() &&
        store.getGitState().cwd === cwd
      const publish = (value: CommitDetailState): void => {
        if (!current()) return
        const next = new Map(commitDetailsRef.current)
        next.set(hash, value)
        commitDetailsRef.current = next
        setCommitDetails(next)
      }
      publish({ loading: true })
      try {
        const target = await store.captureTarget()
        if (!current()) return
        // History endpoints may intentionally omit per-file data; only commit-show
        // can distinguish an empty commit from an unloaded summary.
        const info = await store.loadCommitShow(cwd, hash)
        assertGitTarget(target)
        if (!info) throw new Error(t('git.changes.readCommitFilesFailed'))
        publish({ loading: false, info })
      } catch (error) {
        publish({ loading: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
    [store, git.cwd]
  )

  const toggleCommitExpand = useCallback(
    (hash: string): void => {
      setExpandedCommitHash((prev) => (prev === hash ? '' : hash))
      if (expandedCommitHash !== hash) void loadCommitDetails(hash)
    },
    [expandedCommitHash, loadCommitDetails]
  )

  // 提交 hover 卡片：400ms 延迟显示，离开 150ms 后关闭
  const handleCommitHover = useCallback(
    (vm: HistoryVM, event: React.MouseEvent<HTMLElement>): void => {
      if (commitMenu) return
      if (commitHover.commit?.hash === vm.hash && commitHover.visible) return
      if (commitHoverTimerRef.current) clearTimeout(commitHoverTimerRef.current)
      const el = event.currentTarget
      commitHoverTimerRef.current = setTimeout(() => {
        setCommitHover({ visible: true, commit: vm.commit, anchor: el.getBoundingClientRect() })
      }, 400)
    },
    [commitMenu, commitHover]
  )
  const handleCommitHoverLeave = useCallback((): void => {
    if (commitHoverTimerRef.current) clearTimeout(commitHoverTimerRef.current)
    commitHoverTimerRef.current = setTimeout(() => {
      setCommitHover((prev) => ({ ...prev, visible: false }))
    }, 150)
  }, [])
  const keepCommitHover = useCallback((): void => {
    if (commitHoverTimerRef.current) clearTimeout(commitHoverTimerRef.current)
    commitHoverTimerRef.current = null
  }, [])
  const hideCommitHover = useCallback((): void => {
    setCommitHover((prev) => ({ ...prev, visible: false }))
  }, [])

  const handleCopyHash = useCallback(async (hash: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(hash)
      setNotice(t('git.changes.copiedCommitHash'))
    } catch {
      setNotice(t('git.changes.copyFailedShort'))
    }
  }, [])

  const commitMenuAction = useCallback(
    async (action: string): Promise<void> => {
      const commit = commitMenu?.commit
      if (!commit) return
      if (['create-branch', 'cherry-pick', 'revert'].includes(action) && !canWriteHistory()) return
      setCommitMenu(null)
      switch (action) {
        case 'detail':
          setCommitDetailHash(commit.hash)
          return
        case 'create-branch': {
          const name = await promptInput(
            t('git.changes.createBranchFromCommitPrompt', { hash: commit.shortHash }),
            t('git.branch.branchNameLabel')
          )
          if (!name || !canWriteHistory()) return
          const res = await createBranch(name, commit.hash)
          if (res.success) await loadLog()
          else setNotice(res.error ?? t('git.changes.createFailedShort'))
          return
        }
        case 'copy-hash':
          await handleCopyHash(commit.hash)
          return
        case 'copy-message': {
          const full = commit.body ? `${commit.subject}\n\n${commit.body}` : commit.subject
          try {
            await navigator.clipboard.writeText(full)
            setNotice(t('git.changes.copiedCommitMessage'))
          } catch {
            setNotice(t('git.changes.copyFailedShort'))
          }
          return
        }
        case 'cherry-pick': {
          const res = await cherryPick(commit.hash)
          if (!res.success) {
            setNotice(res.error ?? t('git.changes.cherryPickFailed'))
            if (res.errorCode !== 'merge-conflict') await refreshGit(git.cwd)
          }
          return
        }
        case 'revert': {
          const ok = await confirmAction(
            t('git.changes.confirmRevertCommit', { hash: commit.shortHash, subject: commit.subject }),
            t('git.changes.revertCommitTitle'),
            t('git.changes.revertConfirm'),
            true
          )
          if (!ok || !canWriteHistory()) return
          const res = await revertCommit(commit.hash)
          if (res.success) await loadLog()
          else setNotice(res.error ?? t('git.changes.revertFailed'))
          return
        }
      }
    },
    [commitMenu, promptInput, handleCopyHash, confirmAction, canWriteHistory, createBranch, cherryPick, revertCommit, loadLog, refreshGit, git.cwd]
  )

  // ---------- stash ----------
  const handleStashApply = useCallback(async (index?: number): Promise<void> => {
    if (!canWriteStash()) return
    const res = await stashApply(index)
    if (!res.success) setNotice(res.error ?? t('git.stash.applyFailed'))
  }, [canWriteStash, stashApply])
  const handleStashPop = useCallback(async (index?: number): Promise<void> => {
    if (!canWriteStash()) return
    const res = await stashPop(index)
    if (!res.success) setNotice(res.error ?? t('git.stash.applyFailed'))
  }, [canWriteStash, stashPop])
  const handleStashDrop = useCallback(
    async (index: number): Promise<void> => {
      if (!canWriteStash()) return
      const ok = await confirmAction(
        t('git.stash.confirmDrop', { index }),
        t('git.stash.dropTitle'),
        t('git.common.delete'),
        true
      )
      if (!ok || !canWriteStash()) return
      const res = await stashDrop(index)
      if (!res.success) setNotice(res.error ?? t('git.stash.dropFailed'))
    },
    [confirmAction, canWriteStash, stashDrop]
  )
  const handleStashView = useCallback(
    (index: number): void => {
      const stash = store.getGitState().stashes.find((s) => s.index === index)
      setStashDetail({
        index,
        branch: stash ? stashBranchLabel(stash.message) : '',
        message: stash ? stashDisplayMessage(stash.message) : '',
        date: stash?.date ?? '',
        hash: stash?.hash ?? '',
        files: null
      })
      // 弹窗打开后异步补逐文件清单（stash show --name-only）；
      // 失败不清弹窗：清单区显示「加载失败」，元信息仍然可用
      if (!git.cwd) return
      void store
        .readClient((client) => client.gitStashShowFiles(index))
        .then((result) => {
          if (!result.success) throw new Error(result.error ?? t('git.stash.showFailed'))
          const files = (result.content ?? '')
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
          setStashDetail((prev) => (prev && prev.index === index ? { ...prev, files } : prev))
        })
        .catch((err: unknown) => {
          console.error('[git] Failed to read stash file list', err)
          setStashDetail((prev) => (prev && prev.index === index ? { ...prev, files: [] } : prev))
        })
    },
    [git.stashes, git.cwd, store]
  )

  /** stash 行右键菜单：查看详情 / 恢复 / 恢复并删除 / 删除（源 hover 操作 + 右键同一套动作） */
  const stashContextItems = useCallback(
    (stash: GitStashEntry): ContextMenuItem[] => [
      { id: 'stash-view', label: t('git.stash.viewDetails'), onSelect: () => handleStashView(stash.index) },
      {
        id: 'stash-apply',
        label: t('git.stash.applyKeep'),
        separatorBefore: true,
        disabled: stashWriteBusy,
        onSelect: () => void handleStashApply(stash.index)
      },
      { id: 'stash-pop', label: t('git.stash.pop'), disabled: stashWriteBusy, onSelect: () => void handleStashPop(stash.index) },
      {
        id: 'stash-drop',
        label: t('git.stash.dropTitle'),
        danger: true,
        separatorBefore: true,
        disabled: stashWriteBusy,
        onSelect: () => void handleStashDrop(stash.index)
      }
    ],
    [handleStashView, handleStashApply, handleStashPop, handleStashDrop, stashWriteBusy]
  )

  const handleStashHover = useCallback(
    (stash: GitStashEntry, event: React.MouseEvent<HTMLElement>): void => {
      if (stashHover.stash?.index === stash.index && stashHover.visible) return
      if (stashHoverTimerRef.current) clearTimeout(stashHoverTimerRef.current)
      const el = event.currentTarget
      stashHoverTimerRef.current = setTimeout(() => {
        setStashHover({ visible: true, stash, anchor: el.getBoundingClientRect() })
      }, 400)
    },
    [stashHover]
  )
  const handleStashHoverLeave = useCallback((): void => {
    if (stashHoverTimerRef.current) clearTimeout(stashHoverTimerRef.current)
    stashHoverTimerRef.current = setTimeout(() => {
      setStashHover((prev) => ({ ...prev, visible: false }))
    }, 150)
  }, [])
  const keepStashHover = useCallback((): void => {
    if (stashHoverTimerRef.current) clearTimeout(stashHoverTimerRef.current)
    stashHoverTimerRef.current = null
  }, [])
  const hideStashHover = useCallback((): void => {
    setStashHover((prev) => ({ ...prev, visible: false }))
  }, [])

  const toggleStashSelect = useCallback((index: number): void => {
    setStashSelected((prev) => {
      const next = new Set(prev)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }, [])
  const handleStashDropBatch = useCallback(async (): Promise<void> => {
    const indexes = [...stashSelected].sort((a, b) => a - b)
    if (indexes.length === 0 || !canWriteStash()) return
    const ok = await confirmAction(
      t('git.stash.confirmBatchDrop', { count: indexes.length }),
      t('git.stash.batchDropTitle'),
      t('git.common.delete'),
      true
    )
    if (!ok || !canWriteStash()) return
    setStashBatchDropping(true)
    try {
      const result = await stashDropBatch(indexes)
      if (!result.success) {
        setNotice(result.error ?? t('git.stash.batchDropFailed'))
        return
      }
      setStashSelectionMode(false)
      setStashSelected(new Set())
      await loadStashes()
    } finally {
      setStashBatchDropping(false)
    }
  }, [stashSelected, canWriteStash, confirmAction, stashDropBatch, loadStashes])

  // ---------- tag ----------
  const handleCreateTag = useCallback(async (): Promise<void> => {
    const name = await promptInput(t('git.tag.createTitle'), t('git.tag.nameLabel'))
    if (!name) return
    const message = await promptInput(t('git.tag.messagePrompt'), t('git.tag.messageLabel'), {
      allowEmpty: true
    })
    if (message === null) return
    const res = await createTag(name, message || undefined)
    if (!res.success) setNotice(res.error ?? t('git.changes.createFailedShort'))
  }, [promptInput])

  const handleDeleteTag = useCallback(async (): Promise<void> => {
    await loadTags()
    if (store.getGitState().tags.length === 0) {
      setNotice(t('git.tag.none'))
      return
    }
    const picked = await pickOption(
      t('git.tag.deletePickTitle'),
      t('git.tag.deletePickDesc'),
      tagPickOptions(store.getGitState().tags)
    )
    if (!picked) return
    const ok = await confirmAction(t('git.tag.confirmDelete', { name: picked }), t('git.tag.deleteTitle'), t('git.common.delete'), true)
    if (!ok) return
    const res = await deleteTag(picked)
    if (!res.success) setNotice(res.error ?? t('git.stash.dropFailed'))
  }, [store, pickOption, confirmAction])

  const handlePushTag = useCallback(async (): Promise<void> => {
    await loadTags()
    if (store.getGitState().tags.length === 0) {
      setNotice(t('git.tag.none'))
      return
    }
    const picked = await pickOption(
      t('git.tag.pushPickTitle'),
      t('git.tag.pushPickDesc'),
      tagPickOptions(store.getGitState().tags)
    )
    if (!picked) return
    const res = await pushTag(picked)
    if (!res.success) setNotice(res.error ?? t('git.commitBar.pushFailed'))
  }, [store, pickOption])

  // ---------- 「更多操作」二级菜单 ----------
  interface MoreMenuGroup {
    key: string
    label: string
    icon: IconName
    items: { action: string; label: string; disabled?: boolean; separatorBefore?: boolean }[]
  }
  const moreMenuGroups: MoreMenuGroup[] = useMemo(
    () => [
      {
        key: 'sync',
        label: t('git.moreMenu.groupSync'),
        icon: 'git',
        items: [
          { action: 'sync', label: t('git.moreMenu.sync') },
          { action: 'pull', label: t('git.moreMenu.pull'), separatorBefore: true },
          { action: 'pullRebase', label: t('git.moreMenu.pullRebase') },
          { action: 'pullFrom', label: t('git.moreMenu.pullFrom') },
          { action: 'push', label: t('git.moreMenu.push'), separatorBefore: true },
          { action: 'pushTo', label: t('git.moreMenu.pushTo') },
          { action: 'pushToBranch', label: t('git.moreMenu.pushToBranch') },
          { action: 'pushToMany', label: t('git.moreMenu.pushToMany') },
          { action: 'pushForce', label: t('git.moreMenu.pushForce') }
        ]
      },
      {
        key: 'commit',
        label: t('git.moreMenu.groupCommit'),
        icon: 'check',
        items: [
          { action: 'commitAmend', label: t('git.moreMenu.commitAmend') },
          { action: 'undoCommit', label: t('git.moreMenu.undoCommit') },
          { action: 'commitEmpty', label: t('git.moreMenu.commitEmpty'), separatorBefore: true }
        ]
      },
      {
        key: 'branch',
        label: t('git.moreMenu.groupBranch'),
        icon: 'git',
        items: [
          { action: 'createBranch', label: t('git.moreMenu.createBranch') },
          { action: 'createBranchFrom', label: t('git.moreMenu.createBranchFrom') },
          { action: 'merge', label: t('git.moreMenu.merge'), separatorBefore: true },
          { action: 'mergeAbort', label: t('git.moreMenu.mergeAbort'), disabled: !git.merging },
          { action: 'rebase', label: t('git.moreMenu.rebase') },
          { action: 'rebaseAbort', label: t('git.moreMenu.rebaseAbort') },
          { action: 'cherryPick', label: t('git.moreMenu.cherryPick') },
          { action: 'cherryPickAbort', label: t('git.moreMenu.cherryPickAbort') },
          { action: 'renameBranch', label: t('git.moreMenu.renameBranch'), separatorBefore: true },
          { action: 'deleteBranch', label: t('git.moreMenu.deleteBranch') },
          { action: 'deleteRemoteBranch', label: t('git.moreMenu.deleteRemoteBranch') },
          { action: 'publishBranch', label: t('git.moreMenu.publishBranch'), disabled: Boolean(git.upstream), separatorBefore: true }
        ]
      },
      {
        key: 'remote',
        label: t('git.moreMenu.groupRemote'),
        icon: 'git',
        items: [
          { action: 'addRemote', label: t('git.moreMenu.addRemote') },
          { action: 'removeRemote', label: t('git.moreMenu.removeRemote') }
        ]
      },
      {
        key: 'stash',
        label: t('git.moreMenu.groupStash'),
        icon: 'git',
        items: [
          { action: 'stashPush', label: t('git.moreMenu.stashPush') },
          { action: 'stashPushUntracked', label: t('git.moreMenu.stashPushUntracked') },
          {
            action: 'stashPushStaged',
            label: t('git.moreMenu.stashPushStaged'),
            disabled: staged.length === 0
          },
          {
            action: 'stashApply',
            label: t('git.moreMenu.stashApply'),
            disabled: git.stashes.length === 0,
            separatorBefore: true
          },
          {
            action: 'stashApplyPick',
            label: t('git.moreMenu.stashApplyPick'),
            disabled: git.stashes.length === 0
          },
          {
            action: 'stashPop',
            label: t('git.moreMenu.stashPop'),
            disabled: git.stashes.length === 0
          },
          { action: 'stashPopPick', label: t('git.moreMenu.stashPopPick'), disabled: git.stashes.length === 0 },
          {
            action: 'stashDropPick',
            label: t('git.moreMenu.stashDropPick'),
            disabled: git.stashes.length === 0,
            separatorBefore: true
          },
          { action: 'stashView', label: t('git.moreMenu.stashView'), disabled: git.stashes.length === 0 },
          { action: 'stashClear', label: t('git.moreMenu.stashClear'), disabled: git.stashes.length === 0 }
        ]
      },
      {
        key: 'tag',
        label: t('git.moreMenu.groupTag'),
        icon: 'git',
        items: [
          { action: 'createTag', label: t('git.moreMenu.createTag') },
          { action: 'deleteTag', label: t('git.moreMenu.deleteTag') },
          { action: 'pushTag', label: t('git.moreMenu.pushTag'), separatorBefore: true },
          { action: 'pushTags', label: t('git.moreMenu.pushTags') },
          { action: 'deleteRemoteTag', label: t('git.moreMenu.deleteRemoteTag') }
        ]
      }
    ],
    [git.merging, git.upstream, git.stashes.length, staged.length, locale]
  )
  const handleMenuAction = useCallback(
    async (action: string): Promise<void> => {
      setMoreMenuOpen(false)
      if (action.startsWith('stash') && action !== 'stashView' && !canWriteStash()) return
      // notice takes precedence over the store's current error, so a previous
      // failure must not survive a new command that succeeds. Failures below
      // replace it with the result of the current command.
      setNotice('')
      switch (action) {
        case 'sync': {
          const result = await sync()
          if (!result.success && result.errorCode !== 'merge-conflict') setNotice(result.error ?? t('git.moreMenu.syncFailed'))
          return
        }
        case 'pull':
          await handleRemote('pull')
          return
        case 'push':
          await handleRemote('push')
          return
        case 'pullRebase': {
          const res = await pullRebase()
          if (!res.success && res.errorCode !== 'merge-conflict') setNotice(res.error ?? t('git.moreMenu.pullRebaseFailed'))
          return
        }
        case 'pullFrom': {
          await loadRemoteBranches()
          const picked = await pickOption(
            t('git.moreMenu.pullFrom'),
            t('git.moreMenu.pullFromDesc'),
            remoteBranchPickOptions(store.getGitState().remoteBranches, store.getGitState().remoteBranchInfos)
          )
          if (!picked) return
          const sep = picked.indexOf('/')
          if (sep < 0) return
          const res = await pullFrom(picked.slice(0, sep), picked.slice(sep + 1))
          if (!res.success && res.errorCode !== 'merge-conflict') setNotice(res.error ?? t('git.moreMenu.pullFailed'))
          return
        }
        case 'pushTo': {
          await loadRemotes()
          const picked = await pickOption(
            t('git.moreMenu.pushTo'),
            t('git.moreMenu.pushToDesc'),
            remotePickOptions(store.getGitState().remotes)
          )
          if (!picked) return
          const res = await pushTo(picked)
          if (!res.success) setNotice(res.error ?? t('git.commitBar.pushFailed'))
          return
        }
        case 'pushToBranch': {
          await loadRemoteBranches()
          const branches = store.getGitState().remoteBranches
          if (branches.length === 0) {
            setNotice(t('git.moreMenu.noRemoteBranches'))
            return
          }
          const picked = await pickOption(
            t('git.moreMenu.pushToBranch'),
            t('git.moreMenu.pushToBranchDesc', { branch: git.branch }),
            remoteBranchPickOptions(branches, store.getGitState().remoteBranchInfos)
          )
          if (!picked) return
          const separator = picked.indexOf('/')
          if (separator < 1) return
          if (
            !(await confirmAction(
              t('git.moreMenu.confirmPushToBranch', { branch: git.branch, target: picked }),
              t('git.moreMenu.pushToBranchTitle'),
              t('git.moreMenu.push')
            ))
          )
            return
          const result = await pushToBranch(picked.slice(0, separator), picked.slice(separator + 1))
          if (!result.success) setNotice(result.error ?? t('git.commitBar.pushFailed'))
          return
        }
        case 'pushToMany': {
          await loadRemotes()
          const remotes = store.getGitState().remotes
          if (remotes.length === 0) {
            setNotice(t('git.moreMenu.noRemotesConfigured'))
            return
          }
          const selected = await new Promise<string[] | null>((resolve) =>
            setMultiPickState({
              id: ++promptSequence.current,
              title: t('git.moreMenu.pushToMany'),
              description: t('git.moreMenu.pushToManyDesc'),
              options: remotePickOptions(remotes),
              resolve
            })
          )
          if (!selected?.length) return
          const result = await pushToMany(selected)
          setPushResult({
            title: result.success ? t('git.moreMenu.pushManyDoneTitle') : t('git.moreMenu.pushManyResultTitle'),
            success: result.success,
            detail: result.error || (result.success ? t('git.moreMenu.pushManySuccessDetail', { remotes: selected.join(t('git.common.listSeparator')) }) : t('git.moreMenu.pushManyPartialDetail'))
          })
          return
        }
        case 'pushForce': {
          const ok = await confirmAction(
            t('git.moreMenu.confirmPushForce'),
            t('git.moreMenu.pushForceTitle'),
            t('git.moreMenu.pushForceTitle'),
            true
          )
          if (!ok) return
          const res = await pushForce()
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.pushForceFailed'))
          return
        }
        case 'commitAmend': {
          if (!(await confirmAction(t('git.moreMenu.confirmAmend'), t('git.moreMenu.commitAmend'), t('git.moreMenu.amendConfirm')))) return
          const res = await commitAmend()
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.amendFailed'))
          return
        }
        case 'undoCommit': {
          if (!(await confirmAction(t('git.moreMenu.confirmUndoCommit'), t('git.moreMenu.undoCommit'), t('git.moreMenu.undoCommitConfirm')))) return
          const res = await undoCommit()
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.undoCommitFailed'))
          return
        }
        case 'createBranch': {
          const name = await promptInput(
            t('git.branch.createDialogTitle'),
            t('git.moreMenu.createBranchFromCurrent', { branch: git.branch || 'HEAD' })
          )
          if (!name) return
          const result = await createBranch(name)
          if (!result.success) setNotice(result.error ?? t('git.branch.createFailed'))
          return
        }
        case 'createBranchFrom': {
          const startPoint = await promptInput(
            t('git.moreMenu.createBranchFromTitle'),
            t('git.moreMenu.createBranchFromStartPoint'),
            { allowEmpty: true }
          )
          if (startPoint === null) return
          const name = await promptInput(
            t('git.branch.createDialogTitle'),
            t('git.moreMenu.createBranchFromNamed', { startPoint: startPoint || 'HEAD' })
          )
          if (!name) return
          const result = await createBranch(name, startPoint || undefined)
          if (!result.success) setNotice(result.error ?? t('git.branch.createFailed'))
          return
        }
        case 'merge': {
          await loadBranches()
          const picked = await pickOption(
            t('git.moreMenu.merge'),
            t('git.moreMenu.mergeDesc'),
            branchPickOptions(store.getGitState().branches, store.getGitState().branchInfos, git.branch)
          )
          if (!picked) return
          const res = await merge(picked)
          if (!res.success && res.errorCode !== 'merge-conflict') setNotice(res.error ?? t('git.moreMenu.mergeFailed'))
          return
        }
        case 'rebase': {
          await loadBranches()
          const picked = await pickOption(
            t('git.moreMenu.rebase'),
            t('git.moreMenu.rebaseDesc'),
            branchPickOptions(store.getGitState().branches, store.getGitState().branchInfos, git.branch)
          )
          if (!picked) return
          const res = await rebase(picked)
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.rebaseFailed'))
          return
        }
        case 'rebaseAbort': {
          const res = await rebaseAbort()
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.rebaseAbortFailed'))
          return
        }
        case 'cherryPick': {
          await loadLog(LOG_PAGE_SIZE)
          const picked = await pickOption(
            t('git.moreMenu.cherryPick'),
            t('git.moreMenu.cherryPickDesc'),
            commitPickOptions(store.getGitState().commits)
          )
          if (!picked) return
          const res = await cherryPick(picked)
          if (!res.success) setNotice(res.error ?? t('git.changes.cherryPickFailed'))
          return
        }
        case 'cherryPickAbort': {
          const res = await cherryPickAbort()
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.cherryPickAbortFailed'))
          return
        }
        case 'renameBranch': {
          const next = await promptInput(t('git.moreMenu.renameBranchPrompt', { branch: git.branch }), t('git.moreMenu.newBranchNameLabel'), {
            initialValue: git.branch
          })
          if (!next || next === git.branch) return
          const res = await renameBranch(git.branch, next)
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.renameFailed'))
          return
        }
        case 'deleteBranch': {
          await loadBranches()
          const picked = await pickOption(
            t('git.moreMenu.deleteBranch'),
            t('git.moreMenu.deleteBranchDesc'),
            branchPickOptions(store.getGitState().branches, store.getGitState().branchInfos, git.branch)
          )
          if (!picked) return
          const ok = await confirmAction(t('git.moreMenu.confirmDeleteBranch', { name: picked }), t('git.moreMenu.deleteBranchTitle'), t('git.common.delete'), true)
          if (!ok) return
          const res = await deleteBranch(picked)
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.deleteBranchFailed'))
          return
        }
        case 'deleteRemoteBranch': {
          await loadRemoteBranches()
          const picked = await pickOption(
            t('git.moreMenu.deleteRemoteBranch'),
            t('git.moreMenu.deleteRemoteBranchDesc'),
            remoteBranchPickOptions(store.getGitState().remoteBranches, store.getGitState().remoteBranchInfos)
          )
          if (!picked) return
          const sep = picked.indexOf('/')
          if (sep < 0) return
          const ok = await confirmAction(
            t('git.moreMenu.confirmDeleteRemoteBranch', { name: picked }),
            t('git.moreMenu.deleteRemoteBranchTitle'),
            t('git.common.delete'),
            true
          )
          if (!ok) return
          const res = await deleteRemoteBranch(picked.slice(0, sep), picked.slice(sep + 1))
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.deleteRemoteBranchFailed'))
          return
        }
        case 'publishBranch': {
          const res = await publishBranch()
          if (!res.success) setNotice(res.error ?? t('git.statusBar.publishFailed'))
          return
        }
        case 'addRemote': {
          const name = await promptInput(t('git.moreMenu.addRemoteTitle'), t('git.moreMenu.remoteNameLabel'))
          if (!name) return
          const url = await promptInput(t('git.moreMenu.addRemoteTitle'), t('git.moreMenu.repoUrlLabel'))
          if (!url) return
          const res = await addRemote(name, url)
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.addRemoteFailed'))
          else await loadRemotes()
          return
        }
        case 'removeRemote': {
          await loadRemotes()
          const picked = await pickOption(
            t('git.moreMenu.removeRemote'),
            t('git.moreMenu.removeRemoteDesc'),
            remotePickOptions(store.getGitState().remotes)
          )
          if (!picked) return
          const ok = await confirmAction(t('git.moreMenu.confirmRemoveRemote', { name: picked }), t('git.moreMenu.removeRemoteTitle'), t('git.common.delete'), true)
          if (!ok) return
          const res = await removeRemote(picked)
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.removeRemoteFailed'))
          else await loadRemotes()
          return
        }
        case 'pushTags': {
          const res = await pushTags()
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.pushTagsFailed'))
          return
        }
        case 'commitEmpty': {
          const msg = await promptInput(t('git.moreMenu.emptyCommitPrompt'), t('git.commitBar.messagePlaceholder'))
          if (!msg) return
          const res = await commitEmpty(msg)
          if (!res.success) setNotice(res.error ?? t('git.commitBar.emptyCommitFailed'))
          return
        }
        case 'mergeAbort': {
          const res = await mergeAbort()
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.mergeAbortFailed'))
          return
        }
        case 'stashPush': {
          const msg = await promptInput(t('git.moreMenu.stashPushPrompt'), t('git.tag.messageLabel'), {
            allowEmpty: true
          })
          if (msg === null || !canWriteStash()) return
          const res = await stashPush(msg || undefined)
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.stashFailed'))
          return
        }
        case 'stashPushUntracked': {
          const msg = await promptInput(t('git.moreMenu.stashPushUntrackedPrompt'), t('git.tag.messageLabel'), {
            allowEmpty: true
          })
          if (msg === null || !canWriteStash()) return
          const res = await stashPush(msg || undefined, true)
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.stashFailed'))
          return
        }
        case 'stashPushStaged': {
          const msg = await promptInput(t('git.moreMenu.stashPushStagedPrompt'), t('git.tag.messageLabel'), {
            allowEmpty: true
          })
          if (msg === null || !canWriteStash()) return
          const res = await stashPushStaged(msg || undefined)
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.stashFailed'))
          return
        }
        case 'stashApply':
          await handleStashApply()
          return
        case 'stashPop':
          await handleStashPop()
          return
        case 'stashPopPick': {
          await loadStashes()
          const picked = await pickOption(
            t('git.moreMenu.stashPopPickTitle'),
            t('git.moreMenu.stashPopPickDesc'),
            stashPickOptions(store.getGitState().stashes)
          )
          if (picked === null) return
          await handleStashPop(Number(picked))
          return
        }
        case 'stashView': {
          await loadStashes()
          const picked = await pickOption(
            t('git.moreMenu.stashView'),
            t('git.moreMenu.stashViewDesc'),
            stashPickOptions(store.getGitState().stashes)
          )
          if (picked === null) return
          handleStashView(Number(picked))
          return
        }
        case 'stashClear': {
          const ok = await confirmAction(
            t('git.moreMenu.confirmStashClear'),
            t('git.moreMenu.stashClearTitle'),
            t('git.common.clear'),
            true
          )
          if (!ok || !canWriteStash()) return
          const res = await stashClear()
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.stashClearFailed'))
          return
        }
        case 'deleteRemoteTag': {
          await loadTags()
          const picked = await pickOption(
            t('git.moreMenu.deleteRemoteTag'),
            t('git.moreMenu.deleteRemoteTagDesc'),
            tagPickOptions(store.getGitState().tags)
          )
          if (!picked) return
          const ok = await confirmAction(
            t('git.moreMenu.confirmDeleteRemoteTag', { name: picked }),
            t('git.moreMenu.deleteRemoteTagTitle'),
            t('git.common.delete'),
            true
          )
          if (!ok) return
          const res = await deleteRemoteTag(picked)
          if (!res.success) setNotice(res.error ?? t('git.moreMenu.deleteRemoteTagFailed'))
          return
        }
        case 'stashApplyPick': {
          await loadStashes()
          const picked = await pickOption(
            t('git.moreMenu.stashApplyPickTitle'),
            t('git.moreMenu.stashApplyPickDesc'),
            stashPickOptions(store.getGitState().stashes)
          )
          if (picked === null) return
          await handleStashApply(Number(picked))
          return
        }
        case 'stashDropPick': {
          await loadStashes()
          const picked = await pickOption(
            t('git.moreMenu.stashDropPickTitle'),
            t('git.moreMenu.stashDropPickDesc'),
            stashPickOptions(store.getGitState().stashes)
          )
          if (picked === null) return
          await handleStashDrop(Number(picked))
          return
        }
        case 'createTag':
          await handleCreateTag()
          return
        case 'deleteTag':
          await handleDeleteTag()
          return
        case 'pushTag':
          await handlePushTag()
          return
      }
    },
    [
      handleRemote,
      promptInput,
      git.stashes,
      git.branches,
      git.branch,
      git.commits,
      git.remoteBranches,
      git.remotes,
      git.tags,
      pickOption,
      confirmAction,
      handleStashApply,
      handleStashPop,
      handleStashDrop,
      handleStashView,
      canWriteStash,
      handleCreateTag,
      handleDeleteTag,
      handlePushTag
    ]
  )

  // ---------- 文件右键菜单 ----------
  // 对齐源 GitChangesPanel.vue 的 9 项完整菜单。三项刻意缺席（依赖缺失）：
  // - 打开文件 (HEAD)：aether 无只读虚拟文档宿主，拿到 HEAD 内容后无处可渲染。
  // - 在文件资源管理器中显示：主进程 IPC 无 shell.showItemInFolder 通道。
  // - 在资源管理器视图中显示：ExplorerView 未暴露 reveal/选中外部文件的入口。
  // 「定位到产生该更改的会话」需要额外的变更来源索引，当前版本不提供。
  const fileContextItems = useCallback(
    (file: GitFileChange): ContextMenuItem[] => {
      const items: ContextMenuItem[] = [
        { id: 'open-diff', label: t('git.context.openChanges'), onSelect: () => void handleSelectFile(file) },
        { id: 'open-file', label: t('git.diff.openFile'), onSelect: () => openSourceFile(file.path) }
      ]
      if (file.conflict) {
        // 冲突文件：源提供「采用当前/传入更改」两步解决（resolveConflictText 已有纯函数，
        // 但缺编辑器写回链路），这里仅保留语义明确的标记入口，由 GitChangeRow 行内按钮承载。
      }
      items.push(
        {
          id: 'discard',
          label: t('git.changes.discardTitle'),
          danger: true,
          separatorBefore: true,
          onSelect: () => void handleDiscard(file)
        },
        {
          id: 'toggle-stage',
          label: file.staged ? t('git.context.unstageChanges') : t('git.context.stageChanges'),
          onSelect: () => void handleToggleStage(file)
        },
        {
          id: 'append-gitignore',
          label: t('git.context.appendGitignore'),
          separatorBefore: true,
          onSelect: () => void handleAppendGitignore(file)
        }
      )
      return items
    },
    [handleSelectFile, openSourceFile, handleDiscard, handleToggleStage, handleAppendGitignore]
  )

  const dirContextItems = useCallback(
    (group: ChangeGroup, dirNode: GitChangeTreeNodeData): ContextMenuItem[] => {
      const count = collectGitChangeTreeFiles(dirNode).length
      const busy = gitBusy || batchBusy || count === 0
      if (group === 'conflict') {
        return [
          {
            id: 'dir-resolve',
            label: t('git.context.markResolvedCount', { count }),
            disabled: busy,
            onSelect: () => void handleDirToggleStage(group, dirNode)
          }
        ]
      }
      return [
        {
          id: 'dir-toggle-stage',
          label: group === 'staged' ? t('git.context.unstageCount', { count }) : t('git.context.stageCount', { count }),
          disabled: busy,
          onSelect: () => void handleDirToggleStage(group, dirNode)
        },
        {
          id: 'dir-discard',
          label: t('git.context.discardCount', { count }),
          danger: true,
          separatorBefore: true,
          disabled: busy,
          onSelect: () => void handleDirDiscard(group, dirNode)
        }
      ]
    },
    [gitBusy, batchBusy, handleDirToggleStage, handleDirDiscard]
  )

  // ---------- 面板点击：点空白清空多选 ----------
  const handlePanelClick = useCallback(
    (event: React.MouseEvent): void => {
      if (selection.size === 0) return
      if ((event.target as HTMLElement | null)?.closest('.git-row, .git-tree__file')) return
      clearSelection()
    },
    [selection.size, clearSelection]
  )

  // ---------- 分组渲染辅助 ----------
  const renderChangeRow = (group: ChangeGroup, file: GitFileChange): JSX.Element => (
    <GitChangeRow
      key={`${group}-${file.path}`}
      file={file}
      active={git.selectedPath === file.path}
      selected={selection.has(rowKey(group, file.path))}
      writeBusy={gitBusy || batchBusy}
      onHunksOpenChange={(open) =>
        setExpandedHunks((previous) => {
          const next = new Set(previous)
          const key = rowKey(group, file.path)
          if (open) next.add(key)
          else next.delete(key)
          return next
        })
      }
      onSelect={(f, e) => handleRowSelect(group, f, e)}
      onOpen={(f) => openSourceFile(f.path)}
      onDiscard={(f) => void handleDiscard(f)}
      onToggleStage={(f) => void handleToggleStage(f)}
      onContextMenu={(f, e) => {
        e.preventDefault()
        setContextMenu({ x: e.clientX, y: e.clientY, file: f })
      }}
    />
  )

  const renderChangeList = (group: ChangeGroup, files: GitFileChange[]): JSX.Element => (
    <GitVirtualList
      items={files}
      itemKey={(file) => rowKey(group, file.path)}
      itemHeight={30}
      retainedKeys={expandedHunks}
      renderItem={(file) => renderChangeRow(group, file)}
    />
  )

  const renderChangeTree = (
    group: ChangeGroup,
    rows: readonly GitChangeTreeFlatRow[]
  ): JSX.Element => (
    <div
      role="tree"
      aria-label={
        group === 'staged'
          ? t('git.changes.stagedTreeAria')
          : group === 'unstaged'
            ? t('git.changes.changesTreeAria')
            : t('git.changes.mergeTreeAria')
      }
    >
      <GitVirtualList
        items={rows}
        itemKey={(row) => `${group}-tree-${row.key}`}
        itemHeight={FILE_TREE_ROW_HEIGHT}
        renderItem={(row) => (
          <GitChangeTreeRow
            node={row.node}
            depth={row.depth}
            group={group}
            collapsed={row.collapsed}
            active={row.node.file ? git.selectedPath === row.node.file.path : false}
            selected={row.node.file ? selection.has(rowKey(group, row.node.file.path)) : false}
            writeBusy={gitBusy || batchBusy}
            onToggleDir={(dirKey) => toggleTreeDir(group, dirKey)}
            onToggleStageDir={(dirNode) => void handleDirToggleStage(group, dirNode)}
            onDiscardDir={group === 'conflict' ? undefined : (dirNode) => void handleDirDiscard(group, dirNode)}
            onContextMenuDir={(dirNode, e) => {
              e.preventDefault()
              setDirContextMenu({ x: e.clientX, y: e.clientY, group, node: dirNode })
            }}
            onSelect={(f, e) => handleRowSelect(group, f, e)}
            onOpen={(f) => openSourceFile(f.path)}
            onDiscard={(f) => void handleDiscard(f)}
            onToggleStage={(f) => void handleToggleStage(f)}
            onContextMenuFile={(f, e) => {
              e.preventDefault()
              setContextMenu({ x: e.clientX, y: e.clientY, file: f })
            }}
          />
        )}
      />
    </div>
  )

  const renderGroupHeader = (
    title: string,
    count: number | string | JSX.Element,
    expanded: boolean,
    onToggle: () => void,
    actions?: JSX.Element,
    variant?: 'conflict'
  ): JSX.Element => (
    <div
      className={`git-panel__group-head${variant ? ` git-panel__group-head--${variant}` : ''}`}
      role="button"
      tabIndex={0}
      aria-label={title}
      aria-expanded={expanded}
      onClick={onToggle}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault()
          onToggle()
        }
      }}
    >
      <Icon name="chevron" size={16} className={expanded ? '' : 'is-collapsed'} />
      <span>{title}</span>
      <span className="git-panel__count">{count}</span>
      <span className="git-panel__spacer" />
      {actions}
    </div>
  )

  // ---------- 空态 ----------
  const cloneStage = host.task ? 'idle' : cloneFlow.stage

  /**
   * 「最近打开」列表。点击直接打开该项目（openFolderAt 会重新筑态，Git 随之刷新）；
   * 打开流程若抛错就把这条记录摘掉，避免用户反复点到同一个死项。
   * 当前已打开的项目不列入 —— 它就在上面写着。
   */
  const recentProjects = useMemo(
    () =>
      recentFolders
        .filter((folder) => folder !== workspace.root)
        .map((folder) => ({
          path: folder,
          name: folder.split(/[\\/]/).filter(Boolean).pop() ?? folder
        })),
    [recentFolders, workspace.root]
  )
  const openRecentProject = useCallback((folder: string): void => {
    void openFolderAt(folder).catch(() => forgetRecentFolder(folder))
  }, [])

  let content: JSX.Element | null
  let summary: string
  let summaryHint: string | undefined
  if (cloneStage !== 'idle') {
    summary = cloneStage === 'picking' ? t('git.empty.pickingCloneDir') : t('git.clone.runningTitle')
    content = (
      <div className="git-panel__empty">
        <Icon name="git" size={32} />
        <div className="git-panel__empty-title">{summary}</div>
        {cloneStage === 'running' ? (
          <div className="git-panel__empty-desc">{cloneFlow.message || t('git.clone.preparing')}</div>
        ) : null}
      </div>
    )
  } else if (host.task && !workspace.root) {
    summary = t('git.panel.workspaceNotReady')
    content = (
      <div className="git-panel__empty">
        <Icon name="git" size={32} />
        <div className="git-panel__empty-title">{t('git.panel.workspaceNotReady')}</div>
      </div>
    )
  } else if (!workspace.root) {
    summary = t('git.empty.noFolder')
    // 没打开任何目录：空态不能再说「不是 Git 仓库」——用户还没选目录，无从谈起。
    // 这里给的是真正的第一步（打开目录 / 克隆已有仓库）+ 最近打开列表。
    content = (
      <div className="git-panel__empty">
        <Icon name="git" size={32} />
        <div className="git-panel__empty-title">{t('git.empty.noWorkspaceTitle')}</div>
        <div className="git-panel__empty-desc">{t('git.empty.noWorkspaceDesc')}</div>
        <div className="git-panel__empty-actions">
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => void executeCommand('aether.workspace.openFolder')}
          >
            {t('git.empty.openFolder')}
          </button>
          {!host.task || host.onClone ? (
            <button
              type="button"
              className="btn"
              onClick={() => (host.onClone ? host.onClone() : startCloneFlow())}
            >
              {t('git.clone.title')}
            </button>
          ) : null}
        </div>

        {recentProjects.length > 0 ? (
          <div className="git-panel__recent">
            <div className="git-panel__recent-title">{t('git.empty.recentFolders')}</div>
            <div className="git-panel__recent-list">
              {recentProjects.map((project) => (
                <div key={project.path} className="git-panel__recent-row">
                  <button
                    type="button"
                    className="git-panel__recent-item"
                    title={project.path}
                    onClick={() => openRecentProject(project.path)}
                  >
                    <Icon name="explorer" size={16} />
                    <span className="git-panel__recent-name">{project.name}</span>
                  </button>
                  <button
                    type="button"
                    className="git-panel__recent-del"
                    title={t('git.empty.removeRecent')}
                    aria-label={t('git.empty.removeRecentAria', { name: project.name })}
                    onClick={() => forgetRecentFolder(project.path)}
                  >
                    <Icon name="close" size={16} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    )
  } else if (host.unavailableReason && !gitRepoAvailable) {
    summary = t('git.empty.waitingEngine')
    content = (
      <div className="git-panel__empty" role="status">
        <Icon name="git" size={24} />
        <span>{host.unavailableReason}</span>
      </div>
    )
  } else if (!git.loaded && !git.errorMessage) {
    summary = t('git.empty.scanningRepo')
    content = (
      <div className="git-panel__empty" role="status">
        <Spinner size={24} />
        <span>{summary}</span>
        {slowInitialRead ? <span className="git-panel__empty-desc">{t('git.empty.slowInitialRead')}</span> : null}
      </div>
    )
  } else if (workspaceUnavailable) {
    summary = t('git.empty.workspaceUnavailable')
    content = (
      <div className="git-panel__empty" role="status">
        <Icon name="git" size={32} />
        <div className="git-panel__empty-title">{t('git.empty.workspaceDirUnavailable')}</div>
        <div className="git-panel__empty-desc">
          {t('git.empty.workspaceDirUnavailableDesc')}
        </div>
        <div className="git-panel__empty-actions">
          {!host.task ? (
            <button type="button" className="btn btn--primary" onClick={() => void executeCommand('aether.workspace.openFolder')}>
              {t('git.empty.reselectWorkspace')}
            </button>
          ) : null}
          <button type="button" className="btn" onClick={() => void refreshGit(git.cwd)}>
            {t('git.common.retry')}
          </button>
        </div>
      </div>
    )
  } else if (gitNotInstalled) {
    summary = t('git.empty.gitUnavailable')
    content = (
      <div className="git-panel__empty" role="status">
        <Icon name="git" size={32} />
        <div className="git-panel__empty-title">{t('git.empty.gitUnavailable')}</div>
        <div className="git-panel__empty-desc">{t('git.empty.gitUnavailableDesc')}</div>
        <button type="button" className="btn" onClick={() => void refreshGit(git.cwd)}>
          {t('git.common.retry')}
        </button>
      </div>
    )
  } else if (git.errorMessage && !gitRepoAvailable) {
    summary = t('git.empty.statusReadFailed')
    const errorTitle =
      git.errorCode === 'status-limit-exceeded'
        ? t('git.empty.statusLimitExceeded')
        : git.errorCode === 'git-timeout'
          ? t('git.empty.statusTimeout')
          : git.errorCode === 'dubious-ownership'
            ? t('git.empty.dubiousOwnership')
            : t('git.empty.cannotReadRepo')
    content = (
      <div className="git-panel__empty">
        <Icon name="git" size={32} />
        <div className="git-panel__empty-title">{errorTitle}</div>
        {/Resource is busy: workspace session/i.test(git.errorMessage) ? (
          <>
            <div className="git-panel__empty-desc">{t('git.empty.workspaceSessionBusy')}</div>
            <details className="git-panel__empty-desc"><summary>{t('git.empty.technicalDetails')}</summary>{git.errorMessage}</details>
          </>
        ) : <div className="git-panel__empty-desc"><ErrorText message={git.errorMessage} fallback={t('git.empty.statusReadFallback')} /></div>}
        <button type="button" className="btn" onClick={() => void refreshGit(git.cwd)}>
          {t('git.common.retry')}
        </button>
      </div>
    )
  } else if (!git.isRepo) {
    summary = t('git.empty.notRepoTitle')
    content = (
      <div className="git-panel__empty git-panel__init">
        <p>{t('git.empty.notRepoDesc')}</p>
        <button
          type="button"
          className="btn btn--primary"
          disabled={initializing || gitBusy || git.loading}
          aria-busy={initializing}
          onClick={() => void handleInit()}
        >
          {initializing ? t('git.empty.initializing') : t('git.empty.initRepo')}
        </button>
      </div>
    )
  } else {
    summary = changeCount > 0 ? t('git.changes.changeCountSummary', { count: changeCount }) : t('git.changes.cleanWorkspace')
    if (git.statusTruncated && !git.transientTruncation) {
      // 按目录重扫也会标记 truncated，只有重扫后仍达上限才需要提示列表可能不完整。
      const atLimit = git.statusTruncatedLimit != null && git.files.length >= git.statusTruncatedLimit
      if (git.statusUntrackedMode === 'normal' && !atLimit) {
        summaryHint = t('git.changes.untrackedSummaryHint')
      } else {
        summary = t('git.changes.truncatedSummary', { count: git.files.length })
        summaryHint = summary
      }
    }
    content = quick ? null : (
      <div className="git-panel__scroll">
        <div className="git-panel__body">
          {/* 合并进行中横幅 */}
          {conflicts.length > 0 ? (
            <div className="git-panel__merge-banner">
              <div className="git-panel__merge-banner-title">
                <Icon name="git" size={16} />
                <span>{t('git.changes.mergeConflictsBanner', { count: conflicts.length })}</span>
              </div>
              {git.mergeMessage ? (
                <div className="git-panel__merge-banner-msg">{git.mergeMessage}</div>
              ) : null}
              <div className="git-panel__merge-banner-actions">
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => {
                    const first = conflicts[0]
                    if (!first) return
                    selectGitFile(first.path)
                    openSourceFile(first.path)
                  }}
                >
                  {t('git.changes.resolveConflicts')}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={gitBusy}
                  onClick={() => void mergeAbort()}
                >
                  {t('git.moreMenu.mergeAbort')}
                </button>
              </div>
            </div>
          ) : null}

          {/* 合并冲突组 */}
          {conflicts.length > 0 ? (
            <section className="git-panel__section">
              {renderGroupHeader(
                t('git.changes.groupMerge'),
                conflicts.length,
                conflictExpanded,
                () => setConflictExpanded((v) => !v),
                undefined,
                'conflict'
              )}
              <MotionPresence show={conflictExpanded}>{conflictExpanded ? (
                <div className="git-panel__list">
                  {viewMode === 'list'
                    ? renderChangeList('conflict', conflicts)
                    : renderChangeTree('conflict', conflictTreeRows)}
                </div>
              ) : null}</MotionPresence>
            </section>
          ) : null}

          {/* 暂存区 */}
          {staged.length > 0 ? (
            <section className="git-panel__section">
              {renderGroupHeader(
                t('git.changes.groupStaged'),
                staged.length,
                stagedExpanded,
                () => setStagedExpanded((v) => !v),
                <button
                  type="button"
                  className="git-panel__group-btn"
                  title={t('git.changes.unstageAll')}
                  onClick={(e) => {
                    e.stopPropagation()
                    void handleUnstageAll()
                  }}
                >
                  <Icon name="minimize" size={16} />
                </button>
              )}
              <MotionPresence show={stagedExpanded}>{stagedExpanded ? (
                <div className="git-panel__list">
                  {viewMode === 'list'
                    ? renderChangeList('staged', staged)
                    : renderChangeTree('staged', stagedTreeRows)}
                </div>
              ) : null}</MotionPresence>
            </section>
          ) : null}

          {/* 更改组 */}
          {unstaged.length > 0 ? (
            <section className="git-panel__section">
              {renderGroupHeader(
                t('git.changes.groupChanges'),
                unstaged.length,
                unstagedExpanded,
                () => setUnstagedExpanded((v) => !v),
                <>
                  <button
                    type="button"
                    className="git-panel__group-btn"
                    title={t('git.changes.stageAll')}
                    onClick={(e) => {
                      e.stopPropagation()
                      void handleStageAll()
                    }}
                  >
                    <Icon name="plus" size={16} />
                  </button>
                  <button
                    type="button"
                    className="git-panel__group-btn"
                    title={t('git.changes.discardAllTitleHint')}
                    onClick={(e) => {
                      e.stopPropagation()
                      void handleDiscardAll()
                    }}
                  >
                    <Icon name="undo" size={16} />
                  </button>
                </>
              )}
              <MotionPresence show={unstagedExpanded}>{unstagedExpanded ? (
                <div className="git-panel__list">
                  {viewMode === 'list'
                    ? renderChangeList('unstaged', unstaged)
                    : renderChangeTree('unstaged', unstagedTreeRows)}
                </div>
              ) : null}</MotionPresence>
            </section>
          ) : null}

          {/* 提交历史 */}
          <section className="git-panel__section git-panel__section--history" data-history-expanded={historyExpanded}>
            <div className="git-panel__history-header">
            {renderGroupHeader(
              t('git.history.title'),
              git.logLoaded ? historyVMs.length : git.logLoading
                ? <span role="status" aria-label={t('git.history.loadingAria')}><Spinner size={12} /></span>
                : git.logError ? '!' : '…',
              historyExpanded,
              () => setHistoryExpanded((v) => !v),
              <button
                type="button"
                className="git-panel__group-btn"
                title={t('git.history.refresh')}
                disabled={git.logLoading}
                onClick={(e) => {
                  e.stopPropagation()
                  void reloadLog(LOG_PAGE_SIZE)
                }}
              >
                <Icon name="restart" size={16} />
              </button>
            )}
            {historyExpanded ? (
                <div className="git-panel__history-filter">
                  <div className="git-panel__history-search">
                    <Icon name="search" size={16} />
                    <input
                      className="ui-input ui-input--compact"
                      type="text"
                      placeholder={t('git.history.searchPlaceholder')}
                      value={git.historySearch}
                      onChange={(e) => handleHistoryFilterInput(e.target.value)}
                    />
                    {git.historySearch ? (
                      <button
                        type="button"
                        title={t('git.pick.clearSearch')}
                        onClick={() => {
                          void setHistoryFilter({ search: '' })
                          handleHistoryFilterChange()
                        }}
                      >
                        <Icon name="close" size={16} />
                      </button>
                    ) : null}
                  </div>
                  <Select
                    value={git.historyAuthor}
                    options={[
                      { value: '', label: t('git.history.author') },
                      ...git.historyAuthors.map((a) => ({ value: a, label: a }))
                    ]}
                    onChange={(v) => {
                      void setHistoryFilter({ author: v })
                      handleHistoryFilterChange()
                    }}
                    title={t('git.history.author')}
                    width={180}
                    className="git-panel__filter-select"
                  />
                  <Select
                    value={git.historyRef}
                    options={[
                      { value: '', label: t('git.history.currentBranch') },
                      { value: 'all', label: t('git.history.allBranches') },
                      ...git.branches.map((b) => ({ value: b, label: b }))
                    ]}
                    onChange={(v) => {
                      void setHistoryFilter({ ref: v })
                      handleHistoryFilterChange()
                    }}
                    title={t('git.history.branch')}
                    width={180}
                    className="git-panel__filter-select"
                  />
                  <button
                    type="button"
                    className="git-panel__group-btn git-panel__graph-toggle"
                    title={t('git.history.fullGraph')}
                    aria-label={t('git.history.fullGraph')}
                    aria-pressed={fullHistoryGraph}
                    onClick={() => { hideCommitHover(); setFullHistoryGraph((value) => !value) }}
                  >
                    <Icon name="graph" size={16} />
                  </button>
                  <button
                    type="button"
                    className="git-panel__group-btn"
                    title={t('git.history.clearFilters')}
                    onClick={clearAllHistoryFilter}
                  >
                    <Icon name="filter-remove" size={16} />
                  </button>
                </div>
            ) : null}
            </div>
            {git.logError ? (
              <div className="git-panel__history-empty" role="alert">
                <ErrorText message={git.logError} fallback={t('git.history.loadFailedFallback')} />
                <button type="button" className="btn" disabled={git.logLoading} onClick={() => void reloadLog(LOG_PAGE_SIZE)}>
                  {t('git.history.retryLoad')}
                </button>
              </div>
            ) : null}
            <MotionPresence show={historyExpanded}>{historyExpanded ? (
              <div className="git-panel__history">
                {historyVMs.length === 0 ? (
                  <div className="git-panel__history-empty" role={git.logLoading ? 'status' : undefined}>
                    {git.logLoading || !git.logLoaded && !git.logError ? t('git.history.loading')
                      : git.logError ? t('git.history.unavailable')
                      : historyFilterActive ? t('git.history.noMatches') : t('git.history.empty')}
                  </div>
                ) : (
                  <div className="git-panel__history-viewport" data-graph-mode={fullHistoryGraph ? 'full' : 'compact'}
                    tabIndex={fullHistoryGraph ? 0 : undefined} aria-label={fullHistoryGraph ? t('git.history.fullGraphAria') : undefined}>
                    <div className="git-panel__history-canvas" style={fullHistoryGraph ? { minWidth: fullHistoryGraphWidth + 320 } : undefined}>
                  <GitVirtualList
                    items={historyVMs}
                    itemKey={(vm) => vm.hash}
                    itemHeight={GIT_HISTORY_ROW_HEIGHT}
                    retainedKeys={retainedCommitKeys}
                    renderItem={(vm) => (
                      <div key={vm.hash} className="git-panel__commit-entry"
                        style={fullHistoryGraph ? { width: `max(100cqw, ${gitHistoryGraphWidth(vm.graph, true) + 320}px)` } : undefined}>
                        <div
                          className={`git-panel__commit-row${expandedCommitHash === vm.hash ? ' is-active' : ''}`}
                          style={{ height: GIT_HISTORY_ROW_HEIGHT }}
                          onClick={() => toggleCommitExpand(vm.hash)}
                          onContextMenu={(e) => {
                            e.preventDefault()
                            hideCommitHover()
                            setCommitMenu({ x: e.clientX, y: e.clientY, commit: vm.commit })
                          }}
                          onMouseEnter={(e) => handleCommitHover(vm, e)}
                          onMouseLeave={handleCommitHoverLeave}
                        >
                          <GitHistoryGraph item={vm.graph} width={gitHistoryGraphWidth(vm.graph, fullHistoryGraph)} />
                          <span
                            className={`git-panel__commit-subject${vm.isIncoming ? ' is-incoming' : ''}`}
                          >
                            {vm.commit.subject}
                          </span>
                          <span
                            className={`git-panel__commit-author${
                              vm.isIncoming
                                ? ' is-incoming'
                                : isMyCommit(vm.commit)
                                  ? ' is-mine'
                                  : ''
                            }`}
                          >
                            {!vm.isIncoming && isMyCommit(vm.commit) ? '· ' : ''}
                            {vm.commit.author}
                          </span>
                          {commitRefs(vm.commit).map((ref, ri) => (
                            <span key={ri} className={refBadgeClass(ref)} title={ref.name}>
                              {refBadgeText(ref)}
                            </span>
                          ))}
                          <span
                            className={`git-panel__commit-date${isTodayCommit(vm.commit) ? ' is-today' : ''}`}
                          >
                            {formatCommitDate(vm.commit.date)}
                          </span>
                        </div>
                        <MotionPresence show={expandedCommitHash === vm.hash}>{expandedCommitHash === vm.hash ? (
                          <div className="git-panel__commit-files" style={{ paddingLeft: gitHistoryGraphWidth(vm.graph, fullHistoryGraph) + 16 }}>
                            <GitHistoryGraphContinuation item={vm.graph} width={gitHistoryGraphWidth(vm.graph, fullHistoryGraph)} />
                            {!commitDetails.has(vm.hash) || commitDetails.get(vm.hash)?.loading ? (
                              <div className="git-panel__history-empty" role="status">
                                <Spinner size={14} /> {t('git.changes.loadingCommitFiles')}
                              </div>
                            ) : commitDetails.get(vm.hash)?.error ? (
                              <div className="git-panel__history-empty" role="alert">
                                <ErrorText message={commitDetails.get(vm.hash)?.error ?? ''} fallback={t('git.changes.commitFilesLoadFallback')} />
                                <button
                                  type="button"
                                  className="btn"
                                  onClick={() => void loadCommitDetails(vm.hash)}
                                >
                                  {t('git.changes.retryCommitFiles')}
                                </button>
                              </div>
                            ) : (vm.commit.fileChanges ?? []).length === 0 ? (
                              <div className="git-panel__history-empty">{t('git.changes.noCommitFileChanges')}</div>
                            ) : (
                              <GitCommitFiles
                                files={vm.commit.fileChanges ?? []}
                                viewMode={viewMode}
                                historicalDiff={!!host.onOpenCommitDiff}
                                onOpen={(file) => {
                                  if (host.onOpenCommitDiff) void host.onOpenCommitDiff(file, vm.hash)
                                  else openSourceFile(file.path)
                                }}
                              />
                            )}
                          </div>
                        ) : null}</MotionPresence>
                      </div>
                    )}
                  />
                    </div>
                  </div>
                )}

                {!historyFilterActive && !git.logExhausted && git.commits.length > 0 ? (
                  <div
                    ref={sentinelRef}
                    className="git-panel__load-more"
                    aria-busy={git.logLoadingMore}
                  >
                    {git.logLoadingMore ? (
                      <span className="git-panel__loading-status" role="status">
                        <Spinner size={13} /><span>{t('git.history.loadingMore')}</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="git-panel__load-more-button"
                        disabled={git.logLoading}
                        onClick={() => void loadLog(LOG_PAGE_SIZE, true)}
                      >
                        <Icon name={git.logError ? 'restart' : 'chevron-down'} size={13} />
                        {git.logError ? t('git.history.retryLoadOlder') : t('git.history.loadOlder')}
                      </button>
                    )}
                  </div>
                ) : null}
              </div>
            ) : null}</MotionPresence>
          </section>

          {/* 存储区 */}
          {git.stashes.length > 0 || stashExpanded ? (
            <section className="git-panel__section">
              {renderGroupHeader(
                t('git.moreMenu.groupStash'),
                git.stashes.length,
                stashExpanded,
                () => setStashExpanded((v) => !v),
                <>
                  {stashSelectionMode ? (
                    <button
                      type="button"
                      className="git-panel__group-btn"
                      title={t('git.stash.exitBatchMode')}
                      onClick={(e) => {
                        e.stopPropagation()
                        setStashSelectionMode(false)
                        setStashSelected(new Set())
                      }}
                    >
                      <Icon name="close" size={16} />
                    </button>
                  ) : git.stashes.length > 1 ? (
                    <button
                      type="button"
                      className="git-panel__group-btn"
                      title={t('git.stash.batchDelete')}
                      onClick={(e) => {
                        e.stopPropagation()
                        setStashSelectionMode(true)
                        setStashSelected(new Set())
                      }}
                    >
                      <Icon name="check" size={16} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="git-panel__group-btn"
                    title={t('git.stash.refreshList')}
                    onClick={(e) => {
                      e.stopPropagation()
                      void loadStashes()
                    }}
                  >
                    <Icon name="restart" size={16} />
                  </button>
                </>
              )}
              <MotionPresence show={stashExpanded && stashSelectionMode && git.stashes.length > 0}>{stashExpanded && stashSelectionMode && git.stashes.length > 0 ? (
                <div className="git-panel__stash-batch">
                  <span className="git-panel__spacer" />
                  <span>{t('git.stash.selectedCount', { count: stashSelected.size })}</span>
                  <button
                    type="button"
                    className="btn"
                    disabled={stashSelected.size === 0 || stashWriteBusy}
                    onClick={() => void handleStashDropBatch()}
                  >
                    {t('git.stash.deleteSelected')}
                  </button>
                </div>
              ) : null}</MotionPresence>
              <MotionPresence show={stashExpanded}>{stashExpanded ? (
                <div className="git-panel__list">
                  {git.stashes.length === 0 ? (
                    <div className="git-panel__history-empty">{t('git.stash.empty')}</div>
                  ) : (
                    git.stashes.map((stash) => (
                      <div
                        key={stash.index}
                        className={`git-panel__stash-row${
                          stashSelectionMode && stashSelected.has(stash.index) ? ' is-active' : ''
                        }`}
                        role="group"
                        aria-label={t('git.stash.optionLabel', { index: stash.index })}
                        onMouseEnter={(e) => handleStashHover(stash, e)}
                        onMouseLeave={handleStashHoverLeave}
                        onContextMenu={(e) => {
                          e.preventDefault()
                          hideStashHover()
                          setStashMenu({ x: e.clientX, y: e.clientY, stash })
                        }}
                      >
                        {stashSelectionMode ? (
                          <input
                            type="checkbox"
                            aria-label={t('git.stash.selectAria', { index: stash.index })}
                            checked={stashSelected.has(stash.index)}
                            onChange={() => toggleStashSelect(stash.index)}
                            onClick={(e) => e.stopPropagation()}
                          />
                        ) : null}
                        <button
                          type="button"
                          className="git-panel__stash-open"
                          aria-label={stashSelectionMode ? t('git.stash.selectItemAria', { index: stash.index, message: stashDisplayMessage(stash.message) }) : t('git.stash.viewItemAria', { index: stash.index, message: stashDisplayMessage(stash.message) })}
                          aria-pressed={stashSelectionMode ? stashSelected.has(stash.index) : undefined}
                          onClick={() => stashSelectionMode ? toggleStashSelect(stash.index) : handleStashView(stash.index)}
                        >
                          <Icon name="package-variant-closed" size={16} />
                          <span className="git-panel__stash-msg">
                            {stashDisplayMessage(stash.message)}
                          </span>
                          {!stashSelectionMode ? (
                            <span className="git-panel__stash-meta">
                              {stashBranchLabel(stash.message) ? (
                                <span className="git-panel__stash-branch">
                                  {stashBranchLabel(stash.message)}
                                </span>
                              ) : null}
                              <span>{formatStashDate(stash.date)}</span>
                            </span>
                          ) : null}
                        </button>
                        {!stashSelectionMode ? (
                          <span className="git-panel__stash-actions">
                            <button
                              type="button"
                              className="git-row__btn"
                              title={t('git.stash.viewDetails')}
                              onClick={(e) => {
                                e.stopPropagation()
                                handleStashView(stash.index)
                              }}
                            >
                              <Icon name="eye-outline" size={16} />
                            </button>
                            <button
                              type="button"
                              className="git-row__btn"
                              title={t('git.stash.applyKeepTitle')}
                              disabled={stashWriteBusy}
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleStashApply(stash.index)
                              }}
                            >
                              <Icon name="package-up" size={16} />
                            </button>
                            <button
                              type="button"
                              className="git-row__btn"
                              title={t('git.stash.popTitle')}
                              disabled={stashWriteBusy}
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleStashPop(stash.index)
                              }}
                            >
                              <Icon name="upload-outline" size={16} />
                            </button>
                            <button
                              type="button"
                              className="git-row__btn"
                              title={t('git.stash.dropRowTitle')}
                              disabled={stashWriteBusy}
                              onClick={(e) => {
                                e.stopPropagation()
                                void handleStashDrop(stash.index)
                              }}
                            >
                              <Icon name="delete-outline" size={16} />
                            </button>
                          </span>
                        ) : null}
                      </div>
                    ))
                  )}
                </div>
              ) : null}</MotionPresence>
            </section>
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <div ref={panelRootRef} className="git-panel" onClick={handlePanelClick}>
      {/* 顶部工具条 */}
      <div className="git-panel__repository-header">
      <div className="git-panel__toolbar">
        <span className="git-panel__summary" title={summaryHint}>{summary}</span>
        <span className="git-panel__spacer" />

        {gitRepoAvailable ? (
          <>
            {!quick && <button
              ref={viewMenuTriggerRef}
              type="button"
              className="git-panel__tool-btn"
              title={t('git.toolbar.viewAndSort')}
              onClick={(e) => {
                e.stopPropagation()
                const rect = e.currentTarget.getBoundingClientRect()
                setViewMenuPos({ x: rect.left, y: rect.bottom + 4 })
                setMoreMenuOpen(false)
                setViewMenuOpen((v) => !v)
              }}
            >
              <Icon name="dots-horizontal" size={16} />
            </button>}
            <button
              type="button"
              className="git-panel__tool-btn"
              title={t('git.toolbar.pullTitle')}
              aria-label={t('git.toolbar.pullTitle')}
              aria-busy={remoteBusy === 'pull'}
              disabled={gitBusy || remoteBusy !== ''}
              onClick={() => void handleRemote('pull')}
            >
              {remoteBusy === 'pull' ? (
                <Spinner size={14} />
              ) : (
                <Icon name="source-pull" size={16} />
              )}
              {git.behind ? (
                <span className="git-panel__badge git-panel__badge--behind">{git.behind}</span>
              ) : null}
            </button>
            <button
              type="button"
              className="git-panel__tool-btn"
              title={t('git.toolbar.pushTitle')}
              aria-label={t('git.toolbar.pushTitle')}
              aria-busy={remoteBusy === 'push'}
              disabled={gitBusy || remoteBusy !== ''}
              onClick={() => void handleRemote('push')}
            >
              {remoteBusy === 'push' ? (
                <Spinner size={14} />
              ) : (
                <Icon name="cloud-upload-outline" size={16} />
              )}
              {git.ahead ? (
                <span className="git-panel__badge git-panel__badge--ahead">{git.ahead}</span>
              ) : null}
            </button>
            <button
              type="button"
              className="git-panel__tool-btn"
              title={t('git.toolbar.fetchTitle')}
              aria-busy={remoteBusy === 'fetch'}
              disabled={gitBusy || remoteBusy !== ''}
              onClick={() => void handleRemote('fetch')}
            >
              {remoteBusy === 'fetch' ? (
                <Spinner size={14} />
              ) : (
                <Icon name="cloud-download-outline" size={16} />
              )}
            </button>
          </>
        ) : null}
        <button
          type="button"
          className="git-panel__tool-btn"
          title={t('git.toolbar.commandLog')}
          onClick={() => setOutputOpen(true)}
        >
          <Icon name="terminal" size={16} />
        </button>
        <button
          type="button"
          className="git-panel__tool-btn"
          title={t('git.output.refresh')}
          aria-label={t('git.output.refresh')}
          disabled={git.loading || Boolean(host.unavailableReason)}
          aria-busy={git.loading}
          onClick={() => void refreshGit(git.cwd)}
        >
          {git.loading ? <Spinner size={14} /> : <Icon name="restart" size={16} />}
        </button>
        {gitRepoAvailable ? (
          <button
            ref={moreMenuTriggerRef}
            type="button"
            className="git-panel__tool-btn"
            title={t('git.toolbar.moreActions')}
            onClick={(e) => {
              e.stopPropagation()
              const rect = e.currentTarget.getBoundingClientRect()
              setMoreMenuPos({ x: rect.left, y: rect.bottom + 4 })
              setViewMenuOpen(false)
              setMoreMenuOpen((v) => !v)
            }}
          >
            <Icon name="dots-vertical" size={16} />
          </button>
        ) : null}
      </div>
      {gitRepoAvailable ? (
        <div className="git-panel__branch-area" key={git.cwd}>
          <GitBranchBar position="top" />
        </div>
      ) : null}
      </div>

      {/* 仓库导航与提交草稿分开，切换分支不混在提交动作里。 */}
      {gitRepoAvailable ? (
        <div className="git-panel__commit-area" key={git.cwd}>
          <GitCommitBar onMenuActionsChange={(availability, actions) => { setCommitAvailability(availability); setCommitActions(actions) }} />
        </div>
      ) : null}

      {/* 多选批量操作条 */}
      {selection.size >= 2 ? (
        <div className="git-panel__batch-bar">
          <span className="git-panel__spacer">{t('git.batch.selectedFiles', { count: selection.size })}</span>
          <button
            type="button"
            className="btn"
            disabled={batchBusy || selectedWorktreePaths.length === 0}
            onClick={() => void handleBatchStage()}
          >
            {t('git.changeRow.stage')}
          </button>
          <button
            type="button"
            className="btn"
            disabled={batchBusy || selectedStagedPaths.length === 0}
            onClick={() => void handleBatchUnstage()}
          >
            {t('git.changeRow.unstage')}
          </button>
          <button
            type="button"
            className="btn btn--danger"
            disabled={batchBusy || selectedDiscardablePaths.length === 0}
            onClick={() => void handleBatchDiscard()}
          >
            {t('git.changes.discardTitle')}
          </button>
          <button
            type="button"
            className="git-panel__group-btn"
            title={t('git.batch.clearSelection')}
            onClick={clearSelection}
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      ) : null}

      {/* 错误/通知条：与 GitRepositoryNotice 互斥去重，避免同一条失败消息上下显示两次 */}
      {(() => {
        const repoOpSnapshot = git.repositoryOperation?.getSnapshot() ?? null
        const repoNoticeVisible =
          repoOpSnapshot !== null &&
          repoOpSnapshot.phase !== 'running' &&
          !(repoOpSnapshot.phase === 'succeeded' && !repoOpSnapshot.actionError)
        const inlineErrorText = notice || (git.loaded && !repoNoticeVisible ? git.errorMessage : '')
        const showInlineNotice =
          Boolean(inlineErrorText) &&
          !(
            repoNoticeVisible &&
            repoOpSnapshot?.failure?.error &&
            inlineErrorText === repoOpSnapshot.failure.error
          )
        return showInlineNotice ? (
          <InlineNotice
            className="notice notice--error"
            role="alert"
            onDismiss={() => {
              setNotice('')
              store.clearError()
            }}
          >
            {inlineErrorText}
          </InlineNotice>
        ) : null
      })()}

      {/* 内容区 */}
      <GitRepositoryNotice
        operation={git.repositoryOperation}
        onRefresh={() => refreshGit(git.cwd)}
        onOpenOutput={() => setOutputOpen(true)}
        onDismiss={() => {
          setNotice('')
          store.dismissRepositoryOperation()
        }}
      />
      <GitOutputDialog open={outputOpen} cwd={git.cwd} onClose={() => setOutputOpen(false)} />
      <GitAskpassDialog />
      {onOpenGit ? (
        <div className="git-panel__footer git-quick__footer">
          {changeCount > 0 ? (
            <>
              <span className="git-panel__stat git-panel__stat--add" title={t('git.footer.additionsTitle')}>+{totalAdditions}</span>
              <span className="git-panel__stat git-panel__stat--del" title={t('git.footer.deletionsTitle')}>-{totalDeletions}</span>
            </>
          ) : null}
          {conflicts.length > 0 && <span className="git-quick__conflicts">{t('git.footer.conflictsCount', { count: conflicts.length })}</span>}
          <button type="button" className="git-quick__open" onClick={onOpenGit}>
            {t('git.footer.openGitTab')} <Icon name="open-in-new" size={14} />
          </button>
        </div>
      ) : <div className="git-panel__content">{content}</div>}

      {/* 底部汇总 */}
      {!quick && changeCount > 0 ? (
        <div className="git-panel__footer">
          <span className="git-panel__stat git-panel__stat--add">+{totalAdditions}</span>
          <span className="git-panel__stat git-panel__stat--del">-{totalDeletions}</span>
        </div>
      ) : null}

      {/* 视图与排序菜单 */}
      {viewMenuOpen ? (
        <ContextMenu
          x={viewMenuPos.x}
          y={viewMenuPos.y}
          anchor={viewMenuTriggerRef.current}
          onClose={() => setViewMenuOpen(false)}
          items={[
            {
              id: 'view-list',
              label: t('git.viewMenu.list'),
              checked: viewMode === 'list',
              onSelect: () => setViewMode('list')
            },
            {
              id: 'view-tree',
              label: t('git.viewMenu.tree'),
              checked: viewMode === 'tree',
              onSelect: () => setViewMode('tree')
            },
            {
              id: 'sort-path',
              label: t('git.viewMenu.sortByPath'),
              checked: sortBy === 'path',
              separatorBefore: true,
              onSelect: () => setSortBy('path')
            },
            {
              id: 'sort-status',
              label: t('git.viewMenu.sortByStatus'),
              checked: sortBy === 'status',
              onSelect: () => setSortBy('status')
            }
          ]}
        />
      ) : null}

      {/* 更多操作菜单：一级分组入口，hover 展开二级 */}
      {moreMenuOpen ? (
        <ContextMenu
          x={moreMenuPos.x}
          y={moreMenuPos.y}
          anchor={moreMenuTriggerRef.current}
          onClose={() => {
            setMoreMenuOpen(false)
          }}
          items={moreMenuGroups.map((group) => ({
            id: `group-${group.key}`,
            label: group.label,
            onSelect: () => {},
            children: group.items.map((item) => ({
              id: item.action,
              label: item.label,
              separatorBefore: item.separatorBefore,
              disabled: item.disabled || (group.key === 'stash'
                ? item.action !== 'stashView' && stashWriteBusy
                : gitBusy),
              onSelect: () => void handleMenuAction(item.action)
            }))
          }))}
        />
      ) : null}

      {/* 文件右键菜单 */}
      {contextMenu ? (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={fileContextItems(contextMenu.file)}
          onClose={() => setContextMenu(null)}
        />
      ) : null}

      {/* 文件夹右键菜单 */}
      {dirContextMenu ? (
        <ContextMenu
          x={dirContextMenu.x}
          y={dirContextMenu.y}
          items={dirContextItems(dirContextMenu.group, dirContextMenu.node)}
          onClose={() => setDirContextMenu(null)}
        />
      ) : null}

      {/* stash 右键菜单 */}
      {stashMenu ? (
        <ContextMenu
          x={stashMenu.x}
          y={stashMenu.y}
          items={stashContextItems(stashMenu.stash)}
          onClose={() => setStashMenu(null)}
        />
      ) : null}

      {/* 提交右键菜单 */}
      {commitMenu ? (
        <ContextMenu
          x={commitMenu.x}
          y={commitMenu.y}
          onClose={() => setCommitMenu(null)}
          items={[
            {
              id: 'detail',
              label: t('git.commitMenu.detail'),
              onSelect: () => void commitMenuAction('detail')
            },
            {
              id: 'create-branch',
              label: t('git.commitMenu.createBranch'),
              disabled: historyWriteBusy,
              onSelect: () => void commitMenuAction('create-branch')
            },
            {
              id: 'copy-hash',
              label: t('git.commitMenu.copyHash'),
              onSelect: () => void commitMenuAction('copy-hash')
            },
            {
              id: 'copy-message',
              label: t('git.commitMenu.copyMessage'),
              onSelect: () => void commitMenuAction('copy-message')
            },
            {
              id: 'cherry-pick',
              label: t('git.commitMenu.cherryPick'),
              disabled: historyWriteBusy,
              onSelect: () => void commitMenuAction('cherry-pick')
            },
            {
              id: 'revert',
              label: t('git.commitMenu.revert'),
              danger: true,
              disabled: historyWriteBusy,
              onSelect: () => void commitMenuAction('revert')
            }
          ]}
        />
      ) : null}

      {/* 通用输入弹窗 */}
      {promptState ? (
        <PromptDialog
          key={promptState.id}
          className="git-dialog"
          title={promptState.title}
          label={promptState.label}
          initialValue={promptState.initialValue}
          validate={(v) => (promptState.allowEmpty || v ? null : t('git.common.required'))}
          onConfirm={(value) => {
            promptState.resolve(value)
          }}
          onClose={() => {
            promptState.resolve(null)
            // PromptDialog closes after awaiting onConfirm; the next step may
            // already have opened a different prompt by that point.
            setPromptState((current) => (current === promptState ? null : current))
          }}
        />
      ) : null}

      {/* 通用选择弹窗 */}
      {pickMotion.present && shownPick ? (
        <GitPickDialog
          key={shownPick.id}
          open={Boolean(pickState)}
          title={shownPick.title}
          description={shownPick.description}
          items={shownPick.options.map((o) => ({
            id: o.value,
            label: o.label,
            hint: o.hint,
            description: o.description,
            icon: o.icon
          }))}
          searchPlaceholder={t('git.pick.searchPlaceholder')}
          onPick={(id) => {
            shownPick.resolve(id)
            setPickState(current => current === shownPick ? null : current)
          }}
          onClose={() => {
            shownPick.resolve(null)
            setPickState(current => current === shownPick ? null : current)
          }}
        />
      ) : null}

      {/* 提交详情弹窗 */}
      {multiPickMotion.present && shownMultiPick ? (
        <GitMultiPickDialog
          key={shownMultiPick.id}
          open={Boolean(multiPickState)}
          title={shownMultiPick.title}
          description={shownMultiPick.description}
          searchLabel={t('git.moreMenu.filterRemotesAria')}
          searchPlaceholder={t('git.moreMenu.searchRemotesPlaceholder')}
          items={shownMultiPick.options.map((option) => ({
            id: option.value,
            label: option.label,
            hint: option.hint,
            description: option.description,
            icon: option.icon
          }))}
          onPick={(values) => {
            shownMultiPick.resolve(values)
            setMultiPickState((current) => (current === shownMultiPick ? null : current))
          }}
          onClose={() => {
            shownMultiPick.resolve(null)
            setMultiPickState((current) => (current === shownMultiPick ? null : current))
          }}
        />
      ) : null}
      {pushResultMotion.present && shownPushResult ? (
        <Dialog
          open={Boolean(pushResult)}
          className="git-dialog"
          title={shownPushResult.title}
          onClose={() => setPushResult(null)}
          footer={
            <button type="button" className="btn btn--primary" onClick={() => setPushResult(null)}>
              {t('git.common.close')}
            </button>
          }
        >
          {shownPushResult.success ? <pre className="git-push-result">{shownPushResult.detail}</pre>
            : <ErrorText message={shownPushResult.detail} fallback={t('git.moreMenu.pushManyPartialDetail')} />}
        </Dialog>
      ) : null}

      <GitCommitDetailDialog
        open={Boolean(commitDetailHash)}
        hash={commitDetailHash}
        onOpenFileDiff={
          host.onOpenCommitDiff
            ? (file, info) => {
                setCommitDetailHash('')
                void host.onOpenCommitDiff?.(file, info.hash)
              }
            : undefined
        }
        onOpenWorktree={(info) => {
          const file = info.fileChanges[0]
          if (file) {
            setCommitDetailHash('')
            openSourceFile(file.path)
          }
        }}
        onClose={() => setCommitDetailHash('')}
      />

      {/* 提交 hover 卡片 */}
      <GitCommitHoverCard
        commit={commitHover.commit}
        visible={commitHover.visible}
        anchor={commitHover.anchor}
        onKeep={keepCommitHover}
        onLeave={hideCommitHover}
      />

      {/* stash hover 卡片 */}
      <GitStashHoverCard
        stash={stashHover.stash}
        visible={stashHover.visible}
        anchor={stashHover.anchor}
        onKeep={keepStashHover}
        onLeave={hideStashHover}
      />

      {/* 存储详情弹窗 */}
      {stashDetailMotion.present && shownStashDetail ? (
        <Dialog
          open={Boolean(stashDetail)}
          className="git-dialog"
          title={t('git.stash.detailTitle', { index: shownStashDetail.index })}
          onClose={() => setStashDetail(null)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setStashDetail(null)}>
                {t('git.common.close')}
              </button>
              <button
                type="button"
                className="btn"
                disabled={stashWriteBusy}
                onClick={() => {
                  const idx = shownStashDetail.index
                  setStashDetail(null)
                  void handleStashApply(idx)
                }}
              >
                {t('git.stash.applyKeepButton')}
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={stashWriteBusy}
                onClick={() => {
                  const idx = shownStashDetail.index
                  setStashDetail(null)
                  void handleStashPop(idx)
                }}
              >
                {t('git.stash.popButton')}
              </button>
            </>
          }
        >
          <div className="git-panel__stash-detail">
            <div className="git-panel__stash-detail-row">
              <span>{t('git.stash.detailBranch')}</span>
              <span>{shownStashDetail.branch || '—'}</span>
            </div>
            <div className="git-panel__stash-detail-row">
              <span>{t('git.tag.messageLabel')}</span>
              <span>{shownStashDetail.message || '—'}</span>
            </div>
            <div className="git-panel__stash-detail-row">
              <span>{t('git.stash.detailDate')}</span>
              <span>{formatStashDate(shownStashDetail.date) || '—'}</span>
            </div>
            <div className="git-panel__stash-detail-row">
              <span>{t('git.stash.detailHash')}</span>
              <span className="git-panel__stash-hash">{shownStashDetail.hash || '—'}</span>
            </div>
            <div className="git-panel__stash-detail-files">
              <span className="git-panel__stash-detail-files-label">
                {shownStashDetail.files ? t('git.stash.detailFilesCount', { count: shownStashDetail.files.length }) : t('git.stash.detailFiles')}
              </span>
              {shownStashDetail.files === null ? (
                <span className="git-panel__stash-detail-files-empty">{t('git.commitDetail.loading')}</span>
              ) : shownStashDetail.files.length === 0 ? (
                <span className="git-panel__stash-detail-files-empty">{t('git.stash.detailNoFiles')}</span>
              ) : (
                <ul className="git-panel__stash-detail-files-list">
                  {shownStashDetail.files.map((file) => (
                    <li key={file} className="git-panel__stash-detail-file" title={file}>
                      <FileGlyph name={file} />
                      {file}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </Dialog>
      ) : null}

      {/* 克隆流程 UI */}
      {!host.task ? <GitCloneOverlay /> : null}
    </div>
  )
}
