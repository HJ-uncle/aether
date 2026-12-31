import {
  busyOperationOf,
  changeCountOf,
  conflictFilesOf,
  stagedFilesOf,
  unstagedFilesOf,
  type GitStoreState
} from '@renderer/core/git/git-store'
import { t } from '@renderer/core/i18n'

export type GitStatusBarSyncMode = 'hidden' | 'sync' | 'publish' | 'syncing'

export interface GitStatusBarBranchView {
  branchName: string
  dirtyMarkers: string
  label: string
  tooltip: string
  spinning: boolean
  disabled: boolean
}

export interface GitStatusBarSyncView {
  visible: boolean
  mode: GitStatusBarSyncMode
  icon: 'sync' | 'cloud-upload-outline'
  label: string
  ariaLabel: string
  tooltip: string
  spinning: boolean
  disabled: boolean
}

export interface GitStatusBarActionsView {
  changeCount: number
  conflictCount: number
  badgeLabel: string
  ariaLabel: string
  tooltip: string
}

export interface GitStatusBarViewModel {
  visible: boolean
  busy: boolean
  busyOperation: string
  branch: GitStatusBarBranchView
  sync: GitStatusBarSyncView
  actions: GitStatusBarActionsView
}

const SYNC_OPERATIONS = new Set(['sync', 'pull', 'push', 'fetch'])
const BRANCH_OPERATIONS = new Set(['checkout', 'commit', 'merge', 'rebase', 'cherry-pick', 'revert'])

function isDetachedBranch(branch: string): boolean {
  const trimmed = branch.trim()
  return !trimmed || trimmed === 'HEAD' || trimmed === '(detached)' || trimmed.startsWith('(')
}

/**
 * Pure presentation model for the status bar Git widget.
 * Keeps branch dirty indicators, ahead/behind counts, publish eligibility and busy/loading locks deterministic.
 */
export function buildGitStatusBarViewModel(state: GitStoreState): GitStatusBarViewModel {
  const busyOperation = busyOperationOf(state)
  const busy = busyOperation !== ''

  const changeCount = changeCountOf(state)
  const stagedCount = stagedFilesOf(state).length
  const unstagedCount = unstagedFilesOf(state).length
  const conflictCount = conflictFilesOf(state).length
  const dirtyMarkers =
    `${unstagedCount > 0 ? '*' : ''}${stagedCount > 0 ? '+' : ''}${conflictCount > 0 ? '!' : ''}`

  const rawBranch = state.branch.trim()
  const branchName = rawBranch || 'HEAD'
  const mergingSuffix = state.merging ? t('git.statusBar.mergingSuffix') : ''
  const branchLabel = `${branchName}${mergingSuffix}${dirtyMarkers}`
  const branchSpinning = BRANCH_OPERATIONS.has(busyOperation)

  const branchTooltipParts: string[] = [t('git.statusBar.currentBranch', { branch: branchName })]
  if (state.upstream) branchTooltipParts.push(t('git.statusBar.upstream', { upstream: state.upstream }))
  if (state.merging) branchTooltipParts.push(t('git.statusBar.inMerge'))
  if (unstagedCount > 0) branchTooltipParts.push(t('git.statusBar.unstagedCount', { count: unstagedCount }))
  if (stagedCount > 0) branchTooltipParts.push(t('git.statusBar.stagedCount', { count: stagedCount }))
  if (conflictCount > 0) branchTooltipParts.push(t('git.statusBar.conflictCount', { count: conflictCount }))
  branchTooltipParts.push(busy ? t('git.statusBar.operationInProgress') : t('git.statusBar.clickToSwitchBranch'))

  const ahead = Math.max(0, state.ahead ?? 0)
  const behind = Math.max(0, state.behind ?? 0)
  const syncSpinning = SYNC_OPERATIONS.has(busyOperation)
  const hasCounts = ahead > 0 || behind > 0
  const countsLabel = hasCounts ? `${behind}↓ ${ahead}↑` : ''

  let sync: GitStatusBarSyncView
  if (syncSpinning) {
    sync = {
      visible: true,
      mode: 'syncing',
      icon: 'sync',
      label: countsLabel,
      ariaLabel: t('git.statusBar.syncingAria'),
      tooltip: t('git.statusBar.syncingTooltip'),
      spinning: true,
      disabled: true
    }
  } else if (state.upstream) {
    const syncDetail = hasCounts
      ? t('git.statusBar.syncDetailCounts', { behind, ahead })
      : t('git.statusBar.syncDetailUpToDate', { upstream: state.upstream })
    sync = {
      visible: true,
      mode: 'sync',
      icon: 'sync',
      label: countsLabel,
      ariaLabel: hasCounts ? t('git.statusBar.syncAriaCounts', { counts: countsLabel }) : t('git.statusBar.syncAria'),
      tooltip: busy ? t('git.statusBar.syncTooltipBusy', { detail: syncDetail }) : t('git.statusBar.syncTooltip', { detail: syncDetail }),
      spinning: false,
      disabled: busy
    }
  } else if (!isDetachedBranch(rawBranch) && state.remotes.length > 0) {
    sync = {
      visible: true,
      mode: 'publish',
      icon: 'cloud-upload-outline',
      label: '',
      ariaLabel: t('git.statusBar.publishAria', { branch: branchName }),
      tooltip: busy ? t('git.statusBar.operationInProgress') : t('git.statusBar.publishTooltip', { branch: branchName }),
      spinning: false,
      disabled: busy
    }
  } else {
    sync = {
      visible: false,
      mode: 'hidden',
      icon: 'sync',
      label: '',
      ariaLabel: t('git.statusBar.syncAria'),
      tooltip: '',
      spinning: false,
      disabled: true
    }
  }

  const actionsBadgeLabel =
    changeCount > 99 ? '99+' : changeCount > 0 ? String(changeCount) : ''
  const actionsTooltipParts: string[] = [t('git.statusBar.quickActions')]
  if (changeCount > 0) actionsTooltipParts.push(t('git.statusBar.changeCountItem', { count: changeCount }))
  if (conflictCount > 0) actionsTooltipParts.push(t('git.statusBar.conflictCountItem', { count: conflictCount }))
  const actionsAriaLabel =
    changeCount > 0
      ? conflictCount > 0
        ? t('git.statusBar.quickActionsAriaWithConflicts', { changes: changeCount, conflicts: conflictCount })
        : t('git.statusBar.quickActionsAriaWithChanges', { changes: changeCount })
      : t('git.statusBar.quickActions')

  return {
    visible: state.isRepo,
    busy,
    busyOperation,
    branch: {
      branchName,
      dirtyMarkers,
      label: branchLabel,
      tooltip: branchTooltipParts.join(' · '),
      spinning: branchSpinning,
      disabled: busy
    },
    sync,
    actions: {
      changeCount,
      conflictCount,
      badgeLabel: actionsBadgeLabel,
      ariaLabel: actionsAriaLabel,
      tooltip: actionsTooltipParts.join(' · ')
    }
  }
}
