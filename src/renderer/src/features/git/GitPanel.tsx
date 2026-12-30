import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import {
  getEngineSource,
  isEngineReady,
  subscribeEngineReadiness,
  subscribeEngineSource
} from '@renderer/core/engine/source'
import {
  bindSessionGitStore,
  retainSessionGitStore,
  sessionGitStoreFor
} from '@renderer/core/git/session-git-store'
import {
  getWorkGitRepository,
  gitRepositoryKey,
  isSharedGitWorkspace,
  normalizeGitWorkspaceKey,
  setWorkGitRepository,
  subscribeWorkGitRepository
} from '@renderer/core/git/work-repository-selection'
import { wireGitStoreLiveSync } from '@renderer/core/git/store-live-sync'
import { GitProvider } from '@renderer/core/git/git-context'
import { PreviewSplit } from '@renderer/ui/PreviewSplit'
import { toast } from '@renderer/core/toast'
import { GitChangesPanel } from '@renderer/features/git/GitChangesPanel'
import { Icon } from '@renderer/ui/icons'
import { PromptDialog } from '@renderer/ui/PromptDialog'
import { Select } from '@renderer/ui/Select'
import { gitFilePath } from '@renderer/core/git/git-target'
import { usePublishGitActivity } from './use-publish-git-activity'
import type { GitBranchCompareFile, GitBranchCompareResult, GitCommitFileChange } from '@shared/git-types'
import {
  dispatchComposerQuote,
  formatReviewCommentsForAi,
  pickDefaultBaseBranch,
  type GitReviewComment
} from './git-review'
import { Spinner } from '@renderer/ui/ui-primitives'
import { sessionMatchesGitWorkspace } from './git-workspace-session'
import { useT } from '@renderer/core/i18n'
import './git-panel.css'

const GitDiff = lazy(() => import('./GitDiff').then(m => ({ default: m.GitDiff })))

export interface GitPanelProps {
  cwd: string | null | undefined
  sessionId?: string | null
  active?: boolean
  workspaceRunId?: string | null
  onOpenFile?: (path: string) => void
  onOpenDiff?: (path: string, staged: boolean) => void
}

/** Git navigation and operations stay bound to the current task workspace. */
export function GitPanel(props: GitPanelProps): JSX.Element {
  const t = useT()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  if (!props.sessionId)
    return (
      <div className="work-git-panel work-git-panel--empty">
        <Icon name="git" size={24} />
        <strong>{t('git.panel.workspaceNotReady')}</strong>
        <span>{t('git.panel.workspaceNotReadyDesc')}</span>
      </div>
    )
  const workspaceCwd = props.cwd || ''
  const panelKey = isSharedGitWorkspace(workspaceCwd)
    ? JSON.stringify([source, normalizeGitWorkspaceKey(workspaceCwd)])
    : JSON.stringify([source, props.sessionId, workspaceCwd])
  return (
    <TaskGitPanel
      key={panelKey}
      {...props}
      source={source}
      sessionId={props.sessionId}
    />
  )
}

function TaskGitPanel({
  cwd,
  sessionId,
  source,
  active = true,
  onOpenFile,
  onOpenDiff
}: GitPanelProps & { sessionId: string; source: number }): JSX.Element {
  const t = useT()
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const engineReady = useSyncExternalStore(subscribeEngineReadiness, isEngineReady)
  const workspaceCwd = cwd || ''
  const repositoryPath = useSyncExternalStore(
    subscribeWorkGitRepository,
    () => getWorkGitRepository(sessionId, workspaceCwd)
  )
  const [cloneOpen, setCloneOpen] = useState(false)
  const repoKey = gitRepositoryKey(workspaceCwd, repositoryPath, sessionId)
  const store = useMemo(
    () => sessionGitStoreFor(source, sessionId, cwd || '', repositoryPath),
    [source, sessionId, cwd, repositoryPath]
  )
  const selectedCwd = repositoryPath ? `${cwd || '.'}/${repositoryPath}` : cwd || '.'
  const git = store.useGitStore()
  usePublishGitActivity({ sessionId, workspaceCwd, selectedCwd, git })
  const [comparison, setComparison] = useState<{
    path: string
    staged: boolean
    commit?: { hash: string; file: GitCommitFileChange }
    branchCompare?: { baseRef: string; mergeBase: string; file: GitBranchCompareFile }
  } | null>(null)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [reviewBaseRef, setReviewBaseRef] = useState('')
  const [reviewResult, setReviewResult] = useState<GitBranchCompareResult | null>(null)
  const [reviewLoading, setReviewLoading] = useState(false)
  const [reviewError, setReviewError] = useState('')
  const [reviewComments, setReviewComments] = useState<GitReviewComment[]>([])
  const canBranchReview = git.isRepo && Boolean(git.branch)
  const compareCandidates = useMemo(() => {
    const merged = [...new Set([...git.branches, ...git.remoteBranches])]
    return merged.filter((name) => name && name !== git.branch)
  }, [git.branches, git.remoteBranches, git.branch])

  useEffect(() => {
    if (!reviewOpen || !canBranchReview) return
    if (git.branches.length === 0) void store.loadBranches()
  }, [reviewOpen, canBranchReview, git.branches.length, store])

  useEffect(() => {
    if (!reviewOpen || !canBranchReview) return
    if (!reviewBaseRef || reviewBaseRef === git.branch) {
      const next = pickDefaultBaseBranch(git.branch, git.branches, git.remoteBranches)
      if (next) setReviewBaseRef(next)
    }
  }, [reviewOpen, canBranchReview, reviewBaseRef, git.branch, git.branches, git.remoteBranches])

  useEffect(() => {
    if (!reviewOpen || !canBranchReview || !reviewBaseRef) return
    let activeLoad = true
    setReviewLoading(true)
    setReviewError('')
    void store
      .readClient((client) => client.gitCompareBranch(reviewBaseRef))
      .then((res) => {
        if (!activeLoad) return
        if (!res.success) {
          setReviewResult(null)
          setReviewError(res.error || t('git.panel.compareFailed'))
          return
        }
        setReviewResult(res)
      })
      .catch((reason) => {
        if (activeLoad) {
          setReviewResult(null)
          setReviewError(reason instanceof Error ? reason.message : String(reason))
        }
      })
      .finally(() => {
        if (activeLoad) setReviewLoading(false)
      })
    return () => {
      activeLoad = false
    }
  }, [reviewOpen, canBranchReview, reviewBaseRef, store, git.branch])

  const sendAllReviewComments = (): void => {
    if (reviewComments.length === 0) return
    const formatted = formatReviewCommentsForAi(reviewComments, {
      branch: git.branch || undefined,
      baseRef: reviewOpen && reviewBaseRef ? reviewBaseRef : undefined
    })
    if (dispatchComposerQuote(formatted)) {
      const count = reviewComments.length
      setReviewComments([])
      toast.success(t('git.panel.sentReviewComments', { count }))
    }
  }
  const selectRepository = (path: string): void => {
    setWorkGitRepository(sessionId, workspaceCwd, path)
    setComparison(null)
    setReviewOpen(false)
    setReviewResult(null)
  }
  const openFile = useCallback(
    (path: string): void => onOpenFile?.(repositoryPath ? `${repositoryPath}/${path}` : path),
    [onOpenFile, repositoryPath]
  )
  useEffect(() => retainSessionGitStore(store), [store])
  useEffect(() => bindSessionGitStore(store, sessionId), [store, sessionId])
  useEffect(() => {
    return wireGitStoreLiveSync({
      store,
      target: () => JSON.stringify([source, getEngineSource(), repoKey]),
      cwd: () => selectedCwd,
      matchesSession: (id) => sessionMatchesGitWorkspace(id, sessionIdRef.current, workspaceCwd),
      initialDelayMs: 250,
      eligible: () => active && source === getEngineSource() && isEngineReady(),
      subscribe: wake => {
        
        const engine = subscribeEngineSource(wake)
        return () => { engine() }
      }
    })
  }, [store, active, source, repoKey, selectedCwd, workspaceCwd])
  const host = useMemo(
    () => ({
      task: true,
      cwd: selectedCwd,
      unavailableReason: engineReady ? undefined : t('git.panel.waitingEngine'),
      onOpenFile: openFile,
      onClone: (): void => setCloneOpen(true),
      onOpenCommitDiff: (file: GitCommitFileChange, hash: string): void =>
        setComparison({ path: file.path, staged: false, commit: { hash, file } }),
      onOpenDiff: (path: string, staged: boolean): void => {
        setComparison({ path, staged })
        onOpenDiff?.(path, staged)
      }
    }),
    [selectedCwd, openFile, onOpenDiff, engineReady]
  )
  return (
    <section
      className={`work-git-panel${comparison ? ' work-git-panel--comparing' : ''}`}
      aria-label={t('git.panel.regionAria')}
    >
      {active ? (
        <GitProvider store={store} host={host}>
          {repositoryPath ? (
            <div className="work-git-panel__repository">
              <span title={repositoryPath}>{repositoryPath}</span>
              <button type="button" onClick={() => selectRepository('')}>
                {t('git.panel.backToTaskRoot')}
              </button>
            </div>
          ) : null}
          {canBranchReview || reviewComments.length > 0 ? (
            <div className="work-git-review__bar">
              {canBranchReview ? (
                <button
                  type="button"
                  className={`work-git-review__toggle${reviewOpen ? ' is-open' : ''}`}
                  aria-expanded={reviewOpen}
                  onClick={() => setReviewOpen((open) => !open)}
                >
                  <Icon name="source-branch" size={13} />
                  <span>{reviewOpen ? t('git.panel.collapseBranchReview') : t('git.panel.branchReview')}</span>
                </button>
              ) : null}
              {reviewComments.length > 0 ? (
                <div className="work-git-review__summary">
                  <span>{t('git.panel.reviewCommentCount', { count: reviewComments.length })}</span>
                  <button
                    type="button"
                    className="work-git-review__send-btn"
                    onClick={sendAllReviewComments}
                  >
                    {t('git.panel.sendAllToAi')}
                  </button>
                  <button type="button" onClick={() => setReviewComments([])}>
                    {t('git.common.clear')}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
          {reviewOpen && canBranchReview ? (
            <section className="work-git-review__drawer" aria-label={t('git.panel.branchCompareReviewAria')}>
              <header className="work-git-review__controls">
                <div className="work-git-review__base">
                  <span>{t('git.panel.compareBase')}</span>
                  <Select
                    className="work-git-review__base-select"
                    ariaLabel={t('git.panel.selectCompareBaseAria')}
                    title={reviewBaseRef || (compareCandidates.length === 0 ? t('git.panel.noOtherBranches') : t('git.panel.selectCompareBaseAria'))}
                    value={reviewBaseRef}
                    disabled={compareCandidates.length === 0}
                    triggerLabel={
                      compareCandidates.length === 0
                        ? t('git.panel.noOtherBranches')
                        : reviewBaseRef
                          ? undefined
                          : t('git.panel.selectBaseBranch')
                    }
                    width={220}
                    options={compareCandidates.map((branch) => ({ value: branch, label: branch }))}
                    onChange={setReviewBaseRef}
                  />
                </div>
                <span className="work-git-review__meta">
                  {reviewLoading
                    ? t('git.panel.comparing')
                    : reviewResult
                      ? t('git.panel.compareStats', { commits: reviewResult.commitCount ?? 0, files: reviewResult.files?.length ?? 0 })
                      : ''}
                </span>
              </header>
              {reviewError ? (
                <p className="work-git-review__notice" role="alert">
                  {reviewError}
                </p>
              ) : !reviewLoading && reviewResult && (reviewResult.files?.length ?? 0) === 0 ? (
                <p className="work-git-review__notice">
                  {t('git.panel.noCompareDiff', { baseRef: reviewResult.baseRef })}
                </p>
              ) : (
                <ul className="work-git-review__files">
                  {(reviewResult?.files ?? []).map((file) => {
                    const commentCount = reviewComments.filter((c) => c.path === file.path).length
                    const selected =
                      comparison?.path === file.path &&
                      comparison.branchCompare?.baseRef === reviewResult?.baseRef
                    return (
                      <li key={`${file.code}:${file.path}`}>
                        <button
                          type="button"
                          className={`work-git-review__file${selected ? ' is-selected' : ''}`}
                          onClick={() => {
                            if (!reviewResult?.mergeBase || !reviewResult.baseRef) return
                            setComparison({
                              path: file.path,
                              staged: false,
                              branchCompare: {
                                baseRef: reviewResult.baseRef,
                                mergeBase: reviewResult.mergeBase,
                                file
                              }
                            })
                          }}
                        >
                          <span className={`work-git-review__code work-git-review__code--${file.code}`}>
                            {file.code}
                          </span>
                          <span className="work-git-review__path" title={file.path}>
                            {file.path}
                          </span>
                          {commentCount > 0 ? (
                            <span className="work-git-review__badge" title={t('git.panel.reviewBadgeTitle', { count: commentCount })}>
                              {commentCount}
                            </span>
                          ) : null}
                          <span className="work-git-review__stats">
                            {file.binary ? 'BIN' : `+${file.additions} -${file.deletions}`}
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
          ) : null}
          <PreviewSplit className="work-git-panel__layout" storageKey="aether:work-git-list"
            label={t('git.panel.splitLabel')} defaultRatio={32} listPosition="end" enabled={Boolean(comparison)}
            list={<div className="work-git-panel__manager"><GitChangesPanel key={repositoryPath} /></div>}>
            {comparison ? (
              <Suspense fallback={<div className="work-git-panel work-git-panel--empty"><Spinner size={18} /></div>}>
                <GitDiff
                  store={store}
                  {...comparison}
                  comments={reviewComments}
                  onAddComment={(comment) =>
                    setReviewComments((prev) => [...prev, comment])
                  }
                  onRemoveComment={(id) =>
                    setReviewComments((prev) => prev.filter((item) => item.id !== id))
                  }
                  onClose={() => setComparison(null)}
                  onOpenFile={openFile}
                />
              </Suspense>
            ) : null}
          </PreviewSplit>
          {cloneOpen ? (
            <PromptDialog
              title={t('git.panel.cloneToTaskTitle')}
              className="git-dialog"
              label={t('git.clone.urlLabel')}
              confirmLabel={t('git.clone.action')}
              validate={(value) =>
                /^(?:(?:https?|ssh|git|file):\/\/|[^\s/@:]+@[^\s:]+:).+/.test(value)
                  ? null
                  : t('git.panel.cloneUrlInvalid')
              }
              onClose={() => setCloneOpen(false)}
              onConfirm={async (url) => {
                const target = await store.captureTarget()
                const result = await store.cloneRepository(url)
                if (!result.success || !result.finalPath)
                  throw new Error(result.error || t('git.panel.cloneIncomplete'))
                const root = target.root.replace(/\\/g, '/').replace(/\/+$/, '')
                const finalPath = result.finalPath.replace(/\\/g, '/')
                const windows = /^(?:[A-Za-z]:\/|\/\/)/.test(root)
                const normalize = (path: string): string => (windows ? path.toLowerCase() : path)
                if (!normalize(finalPath).startsWith(normalize(root) + '/'))
                  throw new Error(t('git.panel.cloneOutsideTask'))
                if (source === getEngineSource())
                  selectRepository(gitFilePath(finalPath.slice(root.length + 1)))
              }}
            />
          ) : null}
        </GitProvider>
      ) : null}
    </section>
  )
}
