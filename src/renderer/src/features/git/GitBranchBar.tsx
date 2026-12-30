/**
 * 分支切换栏（当前分支 + ahead/behind 徽标 + 分支切换浮层）
 *
 * Git 分支栏组件（自研弹出层实现，不依赖第三方 UI 弹层库）。
 * filterable+allow-create el-select；aether 没有等价物，落地为 workbench Popover
 * + 内置搜索框：输入即过滤本地/远程分支，无匹配项时提供「创建新分支」入口
 * （用 PromptDialog 确认名字，与仓库既有新建交互一致）。
 *
 * 功能对齐源组件：
 * - 打开浮层时刷新本地 + 远程分支列表（Popover 的 trigger render-prop 拿到 open，
 *   用 ref 比对前后值实现 visible-change 语义）；
 * - 本地分支当前分支置顶（sortedBranchesOf），行内显示相对时间与最新提交摘要；
 * - 远程分支排除已被本地同名分支跟踪的，检出走 checkout（主进程自动 --track）；
 * - 写操作进行中（busyOperationOf 非空）禁用切换，避免并发抢 index.lock。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import type { GitWorktreeInfo } from '@shared/git-types'
import { ErrorText } from '@renderer/ui/ErrorText'
import { getEngineStorageKey, isRemoteEngine } from '@renderer/core/engine/source'
import {
  gitWorktreeAdd,
  gitWorktreeList,
  gitWorktreePrune,
  gitWorktreeRemove
} from '@renderer/core/git/git-client'
import { busyOperationOf, sortedBranchesOf, type GitStoreState } from '@renderer/core/git/git-store'
import { useGitActions, useGitStore } from '@renderer/core/git/git-context'
import { openFolderAt } from '@renderer/core/workspace/workspace-store'
import { rememberSessionWorkspace } from '@renderer/features/workspace/workspace-history'
import { Popover } from '../../ui/Popover'
import { PromptDialog } from '../../ui/PromptDialog'
import { Icon } from '../../ui/icons'
import { t, useI18n } from '@renderer/core/i18n'

function basenameOf(filePath: string): string {
  const cleaned = filePath.replace(/\\/g, '/').replace(/\/+$/, '')
  const idx = cleaned.lastIndexOf('/')
  return idx >= 0 ? cleaned.slice(idx + 1) : cleaned
}

/** 相对时间（就地实现） */
function relativeTime(iso: string): string {
  const ts = new Date(iso).getTime()
  if (Number.isNaN(ts)) return iso
  const diff = Date.now() - ts
  const min = 60_000
  const hour = 60 * min
  const day = 24 * hour
  if (diff < min) return t('git.time.justNow')
  if (diff < hour) return t('git.time.minutesAgo', { count: Math.floor(diff / min) })
  if (diff < day) return t('git.time.hoursAgo', { count: Math.floor(diff / hour) })
  if (diff < 30 * day) return t('git.time.daysAgo', { count: Math.floor(diff / day) })
  if (diff < 365 * day) return t('git.time.monthsAgo', { count: Math.max(1, Math.floor(diff / (30 * day))) })
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

interface BranchRow {
  name: string
  current: boolean
  remote: boolean
  when: string
  detail: string
}

function buildRows(s: GitStoreState): { local: BranchRow[]; remote: BranchRow[] } {
  const local = sortedBranchesOf(s).map((name) => {
    const info = s.branchInfos.find((i) => i.name === name)
    return {
      name,
      current: name === s.branch,
      remote: false,
      when: info?.date ? relativeTime(info.date) : '',
      detail: info?.subject ? `${info.subject}${info.author ? ` · @${info.author}` : ''}` : ''
    }
  })
  const remote = s.remoteBranches
    .filter((name) => !s.branches.includes(name.split('/').slice(1).join('/')))
    .map((name) => {
      const info = s.remoteBranchInfos.find((i) => i.name === name)
      return {
        name,
        current: false,
        remote: true,
        when: info?.date ? relativeTime(info.date) : '',
        detail: info?.subject ? `${info.subject}${info.author ? ` · @${info.author}` : ''}` : ''
      }
    })
  return { local, remote }
}

interface GitBranchBarProps {
  /** 摆放位置：top 向下弹，bottom 向上弹（对齐源组件的 placement 语义） */
  position?: 'top' | 'bottom'
}

export function GitBranchBar({ position = 'bottom' }: GitBranchBarProps): JSX.Element {
  const { locale, t } = useI18n()
  const {
    loadBranches,
    loadRemoteBranches,
    checkout,
    createBranch
  } = useGitActions()
  const s = useGitStore()
  const busy = busyOperationOf(s) !== ''
  const [keyword, setKeyword] = useState('')
  const [creating, setCreating] = useState(false)
  const [creatingWorktree, setCreatingWorktree] = useState(false)
  const [worktrees, setWorktrees] = useState<GitWorktreeInfo[]>([])
  const [worktreeBusy, setWorktreeBusy] = useState(false)
  const [confirmingWorktree, setConfirmingWorktree] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | { error: string }>('')
  /** 上一次 Popover 的 open 值：render-prop 没有 onOpen 回调，靠渲染期比对模拟 visible-change */
  const prevOpenRef = useRef(false)
  const canManageWorktrees = Boolean(s.cwd) && !isRemoteEngine()

  const loadWorktrees = useCallback(async (): Promise<void> => {
    if (!s.cwd || isRemoteEngine()) {
      setWorktrees([])
      return
    }
    const res = await gitWorktreeList(s.cwd)
    if (res.success && res.worktrees) {
      setWorktrees(res.worktrees)
    }
  }, [s.cwd])

  const worktreeByBranch = useMemo(() => {
    const map = new Map<string, GitWorktreeInfo>()
    for (const wt of worktrees) {
      if (wt.branch && !wt.isCurrent && !wt.prunable) map.set(wt.branch, wt)
    }
    return map
  }, [worktrees])

  const hasPrunableWorktrees = useMemo(() => worktrees.some((wt) => wt.prunable), [worktrees])

  const { local, remote } = useMemo(() => buildRows(s), [s, locale])
  const kw = keyword.trim().toLowerCase()
  const match = (r: BranchRow): boolean =>
    !kw || r.name.toLowerCase().includes(kw) || r.detail.toLowerCase().includes(kw)
  const localRows = local.filter(match)
  const remoteRows = remote.filter(match)
  /** 关键字与任何本地分支都不同名时，允许作为新分支名创建 */
  const canCreate = kw.length > 0 && !s.branches.some((b) => b.toLowerCase() === kw)

  const run = async (
    action: () => Promise<{ success: boolean; error?: string }>,
    ok: string
  ): Promise<void> => {
    const res = await action()
    setFeedback(res.success ? ok : { error: res.error || t('git.branch.opFailed') })
  }

  // 操作结果提示只是瞬时反馈，常驻会让人误以为还有事情没完成：几秒后自动消失
  useEffect(() => {
    if (!feedback) return
    const timer = window.setTimeout(() => setFeedback(''), 3000)
    return () => window.clearTimeout(timer)
  }, [feedback])

  const openWorktree = async (wt: GitWorktreeInfo): Promise<void> => {
    if (wt.isCurrent || wt.prunable) return
    rememberSessionWorkspace(getEngineStorageKey(), wt.path)
    await openFolderAt(wt.path)
    setFeedback(t('git.branch.switchedWorktree', { target: wt.branch || basenameOf(wt.path) }))
  }

  const handleRemoveWorktree = async (wt: GitWorktreeInfo): Promise<void> => {
    if (!s.cwd || worktreeBusy) return
    setConfirmingWorktree(null)
    setWorktreeBusy(true)
    try {
      const res = await gitWorktreeRemove(s.cwd, wt.path)
      if (!res.success) {
        setFeedback({ error: res.error || t('git.branch.removeWorktreeFailed') })
        return
      }
      setFeedback(t('git.branch.removedWorktree', { target: wt.branch || basenameOf(wt.path) }))
      await loadWorktrees()
    } finally {
      setWorktreeBusy(false)
    }
  }

  const handlePruneWorktrees = async (): Promise<void> => {
    if (!s.cwd || worktreeBusy) return
    setWorktreeBusy(true)
    try {
      const res = await gitWorktreePrune(s.cwd)
      if (!res.success) {
        setFeedback({ error: res.error || t('git.branch.pruneWorktreesFailed') })
        return
      }
      setFeedback(t('git.branch.prunedWorktrees'))
      await loadWorktrees()
    } finally {
      setWorktreeBusy(false)
    }
  }

  const switchTo = (row: BranchRow): void => {
    if (row.current) return
    if (!row.remote) {
      const linkedWt = worktreeByBranch.get(row.name)
      if (linkedWt) {
        void openWorktree(linkedWt)
        return
      }
    }
    void run(
      () => checkout(row.name),
      row.remote ? t('git.branch.checkedOutRemote', { name: row.name }) : t('git.branch.switchedTo', { name: row.name })
    )
  }

  const renderOption = (row: BranchRow): JSX.Element => {
    const linkedWt = !row.remote ? worktreeByBranch.get(row.name) : undefined
    return (
      <button
        key={`${row.remote ? 'r' : 'l'}:${row.name}`}
        type="button"
        className={`git-branchbar__option${row.current ? ' is-current' : ''}`}
        title={linkedWt ? t('git.branch.linkedWorktreeTitle', { path: linkedWt.path }) : undefined}
        onClick={() => switchTo(row)}
      >
        <span className="git-branchbar__option-row">
          <Icon name={row.current ? 'check' : 'git'} size={16} />
          <span className="git-branchbar__option-name">{row.name}</span>
          {linkedWt ? <span className="git-branchbar__option-tag">{t('git.branch.worktreeTag')}</span> : null}
          {row.when ? <span className="git-branchbar__option-time">{row.when}</span> : null}
        </span>
        {row.detail ? <span className="git-branchbar__option-detail">{row.detail}</span> : null}
      </button>
    )
  }

  return (
    <div
      className={`git-branchbar git-branchbar--${position}`}
      title={s.upstream ? t('git.branch.upstreamTitle', { upstream: s.upstream }) : t('git.branch.switchOrCreate')}
    >
      <Popover
        className="git-branchbar__selector"
        placement={position === 'top' ? 'down' : 'up'}
        align="start"
        width={320}
        flush
        label={t('git.branch.switchOrCreateLabel')}
        disabled={busy}
        trigger={({ open }) => {
          if (open !== prevOpenRef.current) {
            prevOpenRef.current = open
            if (open) {
              setKeyword('')
              setFeedback('')
              setConfirmingWorktree(null)
              void loadBranches()
              void loadRemoteBranches()
              void loadWorktrees()
            } else {
              setConfirmingWorktree(null)
            }
          }
          return (
            <button type="button" className="git-branchbar__trigger" disabled={busy} aria-haspopup="dialog" aria-expanded={open} aria-label={t('git.branch.triggerAria', { branch: s.branch || t('git.branch.unselected') })}>
              <span className="git-branchbar__icon"><Icon name="git" size={16} /></span>
              <span className="git-branchbar__name">{s.branch || t('git.branch.selectBranch')}</span>
              {s.upstream && ((s.ahead ?? 0) > 0 || (s.behind ?? 0) > 0) ? (
                <span className="git-branchbar__badge">
                  {s.behind ? `${s.behind}↓` : ''}
                  {s.ahead ? `${s.ahead}↑` : ''}
                </span>
              ) : null}
              <Icon name="chevron" size={16} />
            </button>
          )
        }}
      >
        <div className="git-branchbar__panel">
          <input
            className="git-branchbar__search ui-input ui-input--compact"
            value={keyword}
            placeholder={t('git.branch.filterPlaceholder')}
            onChange={(event) => setKeyword(event.target.value)}
          />
          <div className="git-branchbar__list">
            {localRows.map(renderOption)}
            {remoteRows.length > 0 ? <div className="git-branchbar__group">{t('git.branch.remoteBranchesGroup')}</div> : null}
            {remoteRows.map(renderOption)}
            {localRows.length === 0 && remoteRows.length === 0 && !canCreate ? (
              <div className="git-branchbar__empty">{t('git.branch.noMatch')}</div>
            ) : null}
            {canCreate ? (
              <button
                type="button"
                className="git-branchbar__option git-branchbar__create"
                onClick={() => setCreating(true)}
              >
                <span className="git-branchbar__option-row">
                  <Icon name="plus" size={16} />
                  <span className="git-branchbar__option-name">{t('git.branch.createNewBranch', { name: keyword.trim() })}</span>
                </span>
              </button>
            ) : null}
            {canManageWorktrees ? (
              <>
                <div className="git-branchbar__group git-branchbar__group--row">
                  <span>{t('git.branch.worktreesGroup')}</span>
                  <span className="git-branchbar__group-actions">
                    {hasPrunableWorktrees ? (
                      <button
                        type="button"
                        className="git-branchbar__mini-btn"
                        disabled={busy || worktreeBusy}
                        onClick={() => void handlePruneWorktrees()}
                      >
                        {t('git.branch.pruneWorktrees')}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="git-branchbar__mini-btn"
                      disabled={busy || worktreeBusy}
                      onClick={() => setCreatingWorktree(true)}
                    >
                      {t('git.branch.newWorktreeShort')}
                    </button>
                  </span>
                </div>
                {worktrees.map((wt) => {
                  const title = wt.branch || (wt.detached ? t('git.branch.detachedHead', { hash: wt.head.slice(0, 7) }) : basenameOf(wt.path))
                  const canRemove = !wt.isMain && !wt.isCurrent && !wt.locked
                  return (
                    <div
                      key={wt.path}
                      className={`git-branchbar__worktree${wt.isCurrent ? ' is-current' : ''}`}
                    >
                      <button
                        type="button"
                        className="git-branchbar__option git-branchbar__worktree-btn"
                        disabled={wt.isCurrent || wt.prunable}
                        title={wt.path}
                        onClick={() => void openWorktree(wt)}
                      >
                        <span className="git-branchbar__option-row">
                          <Icon name={wt.isCurrent ? 'check' : 'git'} size={15} />
                          <span className="git-branchbar__option-name">{title}</span>
                          {wt.isMain ? <span className="git-branchbar__option-tag">{t('git.branch.worktreeMain')}</span> : null}
                          {wt.locked ? <span className="git-branchbar__option-tag">{t('git.branch.worktreeLocked')}</span> : null}
                          {wt.prunable ? <span className="git-branchbar__option-tag">{t('git.branch.worktreePrunable')}</span> : null}
                        </span>
                        <span className="git-branchbar__option-detail">{basenameOf(wt.path)}</span>
                      </button>
                      {canRemove ? (
                        confirmingWorktree === wt.path ? (
                          <span className="git-branchbar__worktree-confirm" role="group" aria-label={t('git.branch.confirmRemoveWorktreeAria')}>
                            <button
                              type="button"
                              className="git-branchbar__worktree-remove"
                              disabled={busy || worktreeBusy}
                              onClick={() => setConfirmingWorktree(null)}
                            >
                              {t('git.common.cancel')}
                            </button>
                            <button
                              type="button"
                              className="git-branchbar__worktree-remove git-branchbar__worktree-remove--danger"
                              disabled={busy || worktreeBusy}
                              onClick={() => void handleRemoveWorktree(wt)}
                            >
                              {t('git.common.confirm')}
                            </button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="git-branchbar__worktree-remove"
                            disabled={busy || worktreeBusy}
                            title={t('git.branch.removeWorktreeTitle', { path: wt.path })}
                            onClick={() => setConfirmingWorktree(wt.path)}
                          >
                            {t('git.branch.removeWorktree')}
                          </button>
                        )
                      ) : null}
                    </div>
                  )
                })}
              </>
            ) : null}
          </div>
        </div>
      </Popover>

      {feedback ? <div className="git-branchbar__feedback">
        {typeof feedback === 'string' ? feedback : <ErrorText message={feedback.error} fallback={t('git.branch.opFailed')} />}
      </div> : null}

      {creating ? (
        <PromptDialog
          title={t('git.branch.createDialogTitle')}
          className="git-dialog"
          width={480}
          label={t('git.branch.branchNameLabel')}
          initialValue={keyword.trim()}
          confirmLabel={t('git.branch.createAndCheckout')}
          onConfirm={async (name) => {
            const res = await createBranch(name)
            if (!res.success) throw new Error(res.error ?? t('git.branch.createFailed'))
            setFeedback(t('git.branch.createdAndSwitched', { name }))
          }}
          onClose={() => setCreating(false)}
        />
      ) : null}

      {creatingWorktree ? (
        <PromptDialog
          title={t('git.branch.createWorktreeDialogTitle')}
          className="git-dialog"
          width={480}
          label={t('git.branch.createWorktreeLabel')}
          initialValue={keyword.trim()}
          confirmLabel={t('git.branch.createAndCheckout')}
          onConfirm={async (name) => {
            const trimmed = name.trim()
            if (!trimmed) throw new Error(t('git.branch.enterBranchName'))
            const res = await gitWorktreeAdd(s.cwd, { branch: trimmed, createBranch: true })
            if (!res.success || !res.path) throw new Error(res.error ?? t('git.branch.createWorktreeFailed'))
            rememberSessionWorkspace(getEngineStorageKey(), res.path)
            await openFolderAt(res.path)
            setFeedback(t('git.branch.createdWorktree', { name: trimmed }))
          }}
          onClose={() => setCreatingWorktree(false)}
        />
      ) : null}
    </div>
  )
}
