import { useEffect, useRef } from 'react'
import { publishGitActivity, type GitActivitySnapshot } from '@renderer/core/git/git-activity'
import { changeCountOf, totalAdditionsOf, totalDeletionsOf, type GitStoreState } from '@renderer/core/git/git-store'
import { isSharedGitWorkspace, normalizeGitWorkspaceKey } from '@renderer/core/git/work-repository-selection'
import { formatInteger, t, useI18n } from '@renderer/core/i18n'

const activeOwners = new Map<string, Set<symbol>>()

function ownerKey(sessionId: string, workspaceCwd: string): string {
  if (workspaceCwd && isSharedGitWorkspace(workspaceCwd)) {
    return `repo:${normalizeGitWorkspaceKey(workspaceCwd)}`
  }
  return `session:${sessionId}`
}

function retainOwner(key: string, owner: symbol): () => void {
  let set = activeOwners.get(key)
  if (!set) {
    set = new Set()
    activeOwners.set(key, set)
  }
  set.add(owner)
  return () => {
    const current = activeOwners.get(key)
    if (!current) return
    current.delete(owner)
    if (current.size === 0) activeOwners.delete(key)
  }
}

export function buildGitActivitySnapshot(
  git: Pick<GitStoreState, 'files' | 'loading' | 'committing' | 'operation' | 'incomingLoading' | 'logLoading' | 'timelineLoading' | 'repositoryOperation' | 'branch'>,
  selectedCwd: string
): Omit<GitActivitySnapshot, 'sessionId' | 'workspacePath' | 'updatedAt'> | null {
  const repository = git.repositoryOperation?.getSnapshot()
  const busy = git.loading || git.committing || Boolean(git.operation) || git.incomingLoading || git.logLoading || git.timelineLoading || repository?.phase === 'running'
  const changes = changeCountOf(git as GitStoreState)
  if (!busy && changes === 0) return null
  const additions = totalAdditionsOf(git as GitStoreState)
  const deletions = totalDeletionsOf(git as GitStoreState)
  const label = changes > 0
    ? t('git.activity.changesLabel', { count: changes })
    : repository?.label || git.operation || (git.committing ? t('git.activity.committing') : t('git.activity.refreshing'))
  const detail = git.branch ? t('git.activity.currentBranch', { branch: git.branch }) : selectedCwd
  const statusLabel = changes > 0
    ? `+${formatInteger(additions)}  -${formatInteger(deletions)}`
    : t('git.activity.inProgress')
  return { label, detail, statusLabel, busy }
}

/**
 * Shared publisher for both the status-bar Git widget (always mounted) and the
 * Git panel. Reference-counts owners so closing the panel never clears an
 * activity still owned by the status bar.
 */
export function usePublishGitActivity({
  sessionId,
  workspaceCwd,
  selectedCwd,
  git
}: {
  sessionId: string
  workspaceCwd: string
  selectedCwd: string
  git: Pick<GitStoreState, 'files' | 'loading' | 'committing' | 'operation' | 'incomingLoading' | 'logLoading' | 'timelineLoading' | 'repositoryOperation' | 'branch'>
}): void {
  const { locale } = useI18n()
  const ownerRef = useRef<symbol | null>(null)
  if (!ownerRef.current) ownerRef.current = Symbol('git-activity-owner')
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const lastSignatureRef = useRef<string | null>(null)
  const lastUpdatedAtRef = useRef(0)

  useEffect(() => {
    const owner = ownerRef.current!
    const currentSessionId = sessionId
    const key = ownerKey(currentSessionId, workspaceCwd)
    const release = retainOwner(key, owner)
    return () => {
      release()
      lastSignatureRef.current = null
      if (!activeOwners.has(key)) {
        publishGitActivity(currentSessionId, null, workspaceCwd)
      }
    }
  }, [workspaceCwd, sessionId])

  useEffect(() => {
    const next = buildGitActivitySnapshot(git, selectedCwd)
    if (!next) {
      lastSignatureRef.current = null
      publishGitActivity(sessionIdRef.current, null, workspaceCwd)
      return
    }
    const signature = `${next.label}\0${next.detail}\0${next.statusLabel ?? ''}\0${next.busy ? 1 : 0}`
    if (signature === lastSignatureRef.current) return
    lastSignatureRef.current = signature
    lastUpdatedAtRef.current = Date.now()
    publishGitActivity(sessionIdRef.current, { ...next, updatedAt: lastUpdatedAtRef.current }, workspaceCwd)
  }, [
    workspaceCwd,
    selectedCwd,
    git.files,
    git.loading,
    git.committing,
    git.operation,
    git.incomingLoading,
    git.logLoading,
    git.timelineLoading,
    git.repositoryOperation,
    git.branch,
    locale
  ])
}
