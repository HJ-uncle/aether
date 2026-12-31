/** Shared transport for session and connection workspaces. */
import type {
  GitBlameResult,
  GitBranchCompareResult,
  GitBranchInfoResult,
  GitBranchListResult,
  GitCloneOptions,
  GitCloneProgressPayload,
  GitCloneResult,
  GitWorktreeAddOptions,
  GitWorktreeAddResult,
  GitWorktreeListResult,
  GitWorktreeRemoveOptions,
  GitCommitInfoResult,
  GitConflictAuthorsResult,
  GitDiffResult,
  GitDivergenceResult,
  GitFileChange,
  GitFileDiff,
  GitFileHistoryResult,
  GitHeadFileResult,
  GitIgnoreCheckResult,
  GitLogQuery,
  GitLogResult,
  GitLeaseResult,
  GitRemoteBranchListResult,
  GitRemoteListResult,
  GitResult,
  GitStashListResult,
  GitStatusMode,
  GitStatusResult,
  GitSuggestMessageResult,
  GitTagListResult,
  GitUserListResult,
  GitUserResult
} from '@shared/git-types'
import { isRemoteEngine } from '../engine/source'
import { withBranchMetadata } from './git-branch-metadata'
import {
  captureWorkspaceGitTarget,
  GitRequestError,
  gitRead,
  gitAction,
  gitFailure,
  gitLocal,
  gitLocalFallback,
  gitFilePath,
  type GitTarget
} from './git-target'
import { t } from '../i18n'
const REMOTE_COMMIT_CONTEXT_LIMIT = 12_000
const REMOTE_COMMIT_FILE_DIFF_LIMIT = 2_000
const COMMIT_NOISE = /(?:^|\/)(?:dist|build|coverage|generated|vendor|node_modules|__snapshots__)\/|(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|npm-shrinkwrap\.json|go\.sum)$|\.(?:lock|snap|map)$|\.(?:generated|min|gen|pb)\./i
const COMMIT_SECONDARY = /(?:^|\/)(?:tests?|__tests__|docs?|fixtures|e2e)\/|\.(?:spec|test)\.|\.(?:md|txt|json|ya?ml)$/i

/** Older engines included the record separator's newline in commit hashes.
 * Normalize identity fields only; subjects and bodies are user-authored text. */
function normalizeLogIdentities(result: GitLogResult): GitLogResult {
  if (!result.commits) return result
  return { ...result, commits: result.commits.map(commit => ({
    ...commit,
    hash: commit.hash.trim(),
    ...(commit.parents ? { parents: commit.parents.map(parent => parent.trim()) } : {})
  })) }
}

function changeLabel(change: GitFileChange): string {
  return change.stagedChange ?? change.unstagedChange ?? change.changeType
}

// MM 文件的总行数包含工作区，缺少分侧统计时宁可标为未知，待暂存 diff 补齐。
function scopeLines(file: GitFileChange, staged: boolean): { additions?: number; deletions?: number } {
  const mixed = staged && (file.stagedChange || file.staged) && file.unstagedChange
  return {
    additions: (staged ? file.stagedAdditions : file.unstagedAdditions) ?? (mixed ? undefined : file.additions),
    deletions: (staged ? file.stagedDeletions : file.unstagedDeletions) ?? (mixed ? undefined : file.deletions)
  }
}

function sampleCommitFiles(files: GitFileChange[], staged: boolean): GitFileChange[] {
  const limit = files.length <= 30 ? 5 : files.length <= 100 ? 7 : 8
  const candidates = files.filter(file => !file.binary).map(file => {
    const slash = file.path.lastIndexOf('/')
    const { additions, deletions } = scopeLines(file, staged)
    const weight = COMMIT_NOISE.test(file.path) ? -40 : COMMIT_SECONDARY.test(file.path) ? -20 : 0
    // 限制行数权重，避免一次大规模机械改动挤掉其他目录的实现。
    const score = weight + Math.min(8, Math.log2(1 + (additions ?? 0) + (deletions ?? 0)))
    return { file, dir: file.path.slice(0, slash + 1), name: file.path.slice(slash + 1), score }
  })
  const selected: GitFileChange[] = []
  const dirs = new Set<string>()
  const names = new Set<string>()
  while (selected.length < limit && candidates.length) {
    let best = 0
    let highest = -Infinity
    candidates.forEach(({ dir, name, score }, index) => {
      const rank = score - (dirs.has(dir) ? 10 : 0) - (names.has(name) ? 12 : 0)
      if (rank > highest) {
        highest = rank
        best = index
      }
    })
    const [pick] = candidates.splice(best, 1)
    dirs.add(pick.dir)
    names.add(pick.name)
    selected.push(pick.file)
  }
  return selected
}

// 立即压缩单次响应；忽略 includeContent 的旧引擎可能仍返回两份全文。
function summarizeDiff(change: GitFileChange, diff: GitFileDiff): CommitPreview {
  let additions = 0, deletions = 0
  let added = '', removed = '', text = ''
  const limit = REMOTE_COMMIT_FILE_DIFF_LIMIT
  if (!diff.binary) {
    for (const hunk of diff.hunks) {
      if (text.length < limit) text += `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@ ${hunk.heading ?? ''}\n`
      for (const { type, content } of hunk.lines) {
        if (type === 'add') {
          additions++
          if (added.length < limit) added += content.slice(0, limit)
        } else if (type === 'delete') {
          deletions++
          if (removed.length < limit) removed += content.slice(0, limit)
        }
        if (text.length < limit) text += `${type === 'add' ? '+' : type === 'delete' ? '-' : ' '}${content.slice(0, limit)}\n`
      }
    }
    if (!diff.hunks.length && changeLabel(change) === 'untracked' && diff.newContent) {
      text = '+' + diff.newContent.slice(0, limit).split(/\r?\n/, 120).join('\n+')
    }
  }
  const formatting = additions && deletions && added.length < limit && removed.length < limit &&
    added.replace(/\s/g, '') === removed.replace(/\s/g, '')
  return {
    ...(diff.hunks.length ? { additions, deletions } : {}),
    binary: diff.binary,
    text: text.slice(0, formatting || COMMIT_NOISE.test(change.path) ? 240 : limit)
  }
}

type CommitPreview = { additions?: number; deletions?: number; text: string; binary: boolean }
type CommitSample = { change: GitFileChange; diff?: GitFileDiff | CommitPreview }

export function buildRemoteCommitAiContext(files: GitFileChange[], diffs: CommitSample[], staged: boolean): string {
  if (!files.length) return ''
  const samples = new Map(diffs.map(({ change, diff }) => [
    change.path, diff && 'hunks' in diff ? summarizeDiff(change, diff) : diff
  ]))
  const snippets = new Map<string, string>()
  let additions = 0, deletions = 0, binary = 0, unknown = 0, untracked = 0
  let status = '', stats = '', visible = 0
  // 优先保留样本的路径，其余文件只省略明细，范围和行数仍按全集统计。
  const ordered = [...diffs.map(item => item.change), ...files.filter(file => !samples.has(file.path))]
  for (const file of ordered) {
    const sample = samples.get(file.path)
    const { additions: add, deletions: del } = { ...scopeLines(file, staged), ...sample }
    const isBinary = file.binary || sample?.binary
    if (changeLabel(file) === 'untracked') untracked++
    if (isBinary) binary++
    else if (add == null || del == null) unknown++
    else {
      additions += add
      deletions += del
    }
    if (sample?.text) {
      const key = sample.text.replace(/^@@ .*$/gm, '')
      if (!snippets.has(key)) snippets.set(key, `diff --git a/${file.path} b/${file.path}\n${sample.text}`)
    }
    if (status.length + stats.length + 2 * file.path.length > 4_000) continue
    status += `\n${changeLabel(file)}\t${file.path}`
    stats += `\n${isBinary ? '-\t-' : `${add ?? '?'}\t${del ?? '?'}`}\t${file.path}`
    visible++
  }
  const scope = staged ? '暂存区' : '工作区'
  let context = `【变更统计】\n${scope}共 ${files.length} 个文件，+${additions} -${deletions}，二进制 ${binary} 个`
  if (unknown) context += `，另有 ${unknown} 个行数未知`
  if (visible < files.length) status += `\n... 省略 ${files.length - visible} 个文件的明细`
  context += `\n\n【${staged ? '暂存区' : ''}文件状态】${status}\n\n【逐文件行数】${stats}`
  if (!staged && untracked) context += `\n\n【未跟踪文件】\n共 ${untracked} 个`
  if (snippets.size) {
    context += '\n\n【diff 片段】'
    const budget = Math.floor((REMOTE_COMMIT_CONTEXT_LIMIT - context.length) / snippets.size) - 2
    for (const snippet of snippets.values()) context += '\n\n' + snippet.slice(0, budget)
  }
  return context.slice(0, REMOTE_COMMIT_CONTEXT_LIMIT)
}

export function createGitClient(target: GitTarget) {
  async function gitSuggestCommitMessage(): Promise<GitSuggestMessageResult> {
    if (target.route === 'local')
      return gitLocal(target, (api) => api.suggestCommitMessage(target.cwd))
    const result = await gitAction<GitSuggestMessageResult>(target, 'suggest-message')
    if (!result.success || result.aiContext?.trim()) return result
    // Every enrichment read belongs to this original target. Transport errors,
    // including source/root changes, must remain errors rather than a fallback.
    const status = await client.gitStatus()
    if (!status.success) throw new Error(status.error || t('core.gitClient.readCommitContextFailed'))
    if (!status.files || status.isRepo === false || status.truncated || status.truncatedReason ||
        status.transientTruncation || status.phase === 'tracked' ||
        (status.untrackedMode && status.untrackedMode !== 'all')) {
      return { success: false, error: t('core.gitClient.incompleteStatusForCommit') }
    }
    const stagedFiles = status.files.filter(file => file.stagedChange || file.staged)
    const staged = stagedFiles.length > 0
    const candidates = staged ? stagedFiles : status.files
    // 旧引擎对干净工作区也返回 success + 兜底文案；这里与本地路径保持一致，
    // 没有改动就明确失败，不让 AI 或兜底文案假装能总结。
    if (candidates.length === 0)
      return { success: false, error: t('core.gitClient.noChangesToSummarize') }
    const diffs: CommitSample[] = []
    // 每次请求都会校验绑定并获取索引租约，串行限量读取，不提前排队。
    for (const change of sampleCommitFiles(candidates, staged)) {
      const preview = !staged && changeLabel(change) === 'untracked'
      const diff = await client.gitDiff(change.path, staged, undefined, preview)
      if (!diff.success || !diff.diff) throw new Error(diff.error || t('core.gitClient.readCommitDiffFailed'))
      diffs.push({ change, diff: summarizeDiff(change, diff.diff) })
    }
    return { ...result, aiContext: buildRemoteCommitAiContext(candidates, diffs, staged) }
  }

  const client = {
    gitCloneRepository: (url: string): Promise<GitCloneResult> =>
      target.route === 'session'
        ? gitAction<GitCloneResult>(target, 'clone', { url })
        : Promise.resolve({ success: false, error: t('core.gitClient.selectCloneDir') }),
    gitLeaseStatus: (): Promise<GitLeaseResult> =>
      target.route === 'session'
        ? gitRead<GitLeaseResult>(target, 'lease')
        : gitLocal(target, api => api.leaseStatus(target.cwd)),
    gitRecoverLease: (generation: string): Promise<GitLeaseResult> =>
      target.route === 'session'
        ? gitAction<GitLeaseResult>(target, 'recover-lease', { generation })
        : gitLocal(target, api => api.recoverLease(target.cwd, generation)),
    gitInit: (): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'init')
        : gitLocal(target, (api) => api.init(target.cwd)),
    supportsTrackedFastPath: (): boolean => true,
    gitStatus: (options?: { mode?: GitStatusMode; untrackedMode?: 'all' | 'normal' | 'no'; entryLimit?: number; signal?: AbortSignal; preempt?: boolean }): Promise<GitStatusResult> => {
      if (target.route === 'session') {
        return gitRead<GitStatusResult>(
          target,
          'status',
          {
            ...(options?.mode ? { mode: options.mode } : {}),
            ...(options?.untrackedMode ? { untrackedMode: options.untrackedMode } : {}),
            ...(options?.entryLimit !== undefined ? { entryLimit: String(options.entryLimit) } : {})
          },
          options?.signal
        )
      }
      return gitLocal(target, (api) => {
        const signal = options?.signal
        if (!signal) {
          return api.status(target.cwd, options ? {
            mode: options.mode,
            untrackedMode: options.untrackedMode,
            entryLimit: options.entryLimit,
            preempt: options.preempt
          } : undefined)
        }
        if (signal.aborted) {
          return Promise.reject(Object.assign(new Error(t('core.gitClient.requestCancelled')), { name: 'AbortError', code: 'ABORT_ERR' }))
        }
        const onAbort = (): void => {
          void api.cancelStatus?.(target.cwd).catch(() => undefined)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        return api.status(target.cwd, {
          mode: options?.mode,
          untrackedMode: options?.untrackedMode,
          entryLimit: options?.entryLimit,
          preempt: options?.preempt
        }).finally(() => {
          signal.removeEventListener('abort', onAbort)
        })
      })
    },
    gitDiff: (path: string, staged: boolean, base?: 'index' | 'head', includeContent?: boolean): Promise<GitDiffResult> =>
      target.route === 'session'
        ? gitRead<GitDiffResult>(target, 'diff', {
            path: gitFilePath(path),
            staged: String(staged),
            ...(base ? { base } : {}),
            ...(includeContent === false ? { includeContent: 'false' } : {})
          })
        : gitLocal(target, (api) => api.diff(target.cwd, path, staged, base, includeContent)),
    gitBranchInfo: (): Promise<GitBranchInfoResult> =>
      target.route === 'session'
        ? gitRead<GitBranchInfoResult>(target, 'branch-info')
        : gitLocal(target, (api) => api.branchInfo(target.cwd)),
    gitStage: (path: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'stage', { path })
        : gitLocal(target, (api) => api.stage(target.cwd, path)),
    gitUnstage: (path: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'unstage', { path })
        : gitLocal(target, (api) => api.unstage(target.cwd, path)),
    gitDiscardFile: (path: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'discard-file', { path })
        : gitLocal(target, (api) => api.discardFile(target.cwd, path)),
    gitDiscardWorktree: (path: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'discard-worktree', { path })
        : gitLocal(target, (api) => api.discardWorktree(target.cwd, path)),
    gitDiscardWorktreeFiles: (paths: string[]): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'discard-worktree-files', { paths })
        : gitLocal(target, (api) => api.discardWorktreeFiles(target.cwd, paths)),
    gitStageFiles: (paths: string[]): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'stage-files', { paths })
        : gitLocal(target, (api) => api.stageFiles(target.cwd, paths)),
    gitCheckIgnored: (paths: string[]): Promise<GitIgnoreCheckResult> =>
      target.route === 'session'
        ? gitAction(target, 'check-ignored', { paths })
        : gitLocal(target, (api) => api.checkIgnored(target.cwd, paths)),
    gitUnstageFiles: (paths: string[]): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'unstage-files', { paths })
        : gitLocal(target, (api) => api.unstageFiles(target.cwd, paths)),
    gitDiscardFiles: (paths: string[]): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'discard-files', { paths })
        : gitLocal(target, (api) => api.discardFiles(target.cwd, paths)),
    gitDiscardHunk: (path: string, hunkId: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'discard-hunk', { path, hunkId })
        : gitLocal(target, (api) => api.discardHunk(target.cwd, path, hunkId)),
    gitHeadFile: (path: string): Promise<GitHeadFileResult> =>
      target.route === 'session'
        ? gitRead<GitHeadFileResult>(target, 'head-file', { path: gitFilePath(path) })
        : gitLocal(target, (api) => api.headFile(target.cwd, path)),
    gitGetHeadFile: (path: string): Promise<GitHeadFileResult> =>
      target.route === 'session'
        ? gitRead<GitHeadFileResult>(target, 'head-file-content', { path: gitFilePath(path) })
        : gitLocal(target, (api) => api.getHeadFile(target.cwd, path)),
    gitCommit: (message: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'commit', { message })
        : gitLocal(target, (api) => api.commit(target.cwd, message)),
    gitStageAllAndCommit: (message: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'stage-all-commit', { message })
        : gitLocal(target, (api) => api.stageAllAndCommit(target.cwd, message)),
    gitAppendGitignore: (path: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'append-gitignore', { path })
        : gitLocal(target, (api) => api.appendGitignore(target.cwd, path)),
    gitCommitAmend: (): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'commit-amend')
        : gitLocal(target, (api) => api.commitAmend(target.cwd)),
    gitCommitAmendWithMessage: (message: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'commit-amend-message', { message })
        : gitLocal(target, (api) => api.commitAmendWithMessage(target.cwd, message)),
    gitUndoCommit: (): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'undo-commit')
        : gitLocal(target, (api) => api.undoCommit(target.cwd)),
    gitCommitEmpty: (message: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'commit-empty', { message })
        : gitLocal(target, (api) => api.commitEmpty(target.cwd, message)),
    gitFetch: (): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'fetch')
        : gitLocal(target, (api) => api.fetch(target.cwd)),
    gitPull: (): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'pull')
        : gitLocal(target, (api) => api.pull(target.cwd)),
    gitPush: async (): Promise<GitResult> => {
      if (target.route === 'local') return gitLocal(target, (api) => api.push(target.cwd))
      let result: GitResult
      try { result = await gitAction<GitResult>(target, 'push') }
      catch (error) { result = gitFailure(error) }
      if (result.success || !/no upstream|has no upstream|set-upstream/i.test(result.error || '')) return result
      const current = await gitRead<GitBranchInfoResult>(target, 'branch-info')
      if (!current.success) return current
      const branch = current.info?.branch.trim()
      if (!branch || branch === 'HEAD' || branch === '(detached)')
        return { success: false, executionDisposition: 'not_started', error: t('core.gitClient.notOnBranchPush') }
      return gitAction(target, 'publish-branch')
    },
    gitDivergence: (): Promise<GitDivergenceResult> =>
      target.route === 'session'
        ? gitRead<GitDivergenceResult>(target, 'divergence')
        : gitLocal(target, (api) => api.divergence(target.cwd)),
    gitPullMerge: (remember: boolean): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'pull-merge', { remember })
        : gitLocal(target, (api) => api.pullMerge(target.cwd, remember)),
    gitPullRebaseWithChoice: (remember: boolean): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'pull-rebase', { remember })
        : gitLocal(target, (api) => api.pullRebaseWithChoice(target.cwd, remember)),
    gitPullRebase: (): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'pull-rebase')
        : gitLocal(target, (api) => api.pullRebase(target.cwd)),
    gitSync: (): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'sync')
        : gitLocal(target, (api) => api.sync(target.cwd)),
    gitPushForce: (): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'push-force')
        : gitLocal(target, (api) => api.pushForce(target.cwd)),
    gitPushTags: (): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'push-tags')
        : gitLocal(target, (api) => api.pushTags(target.cwd)),
    gitPushTag: (name: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'push-tag', { name })
        : gitLocal(target, (api) => api.pushTag(target.cwd, name)),
    gitPullFrom: (remote: string, branch: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'pull-from', { remote, branch })
        : gitLocal(target, (api) => api.pullFrom(target.cwd, remote, branch)),
    gitPushTo: async (remote: string, branch?: string): Promise<GitResult> => {
      if (target.route === 'local') return gitLocal(target, (api) => api.pushTo(target.cwd, remote, branch))
      let selected = branch?.trim()
      if (!selected) {
        const current = await gitRead<GitBranchInfoResult>(target, 'branch-info')
        if (!current.success) return current
        selected = current.info?.branch.trim()
        if (!selected || selected === 'HEAD' || selected === '(detached)')
          return { success: false, executionDisposition: 'not_started', error: t('core.gitClient.notOnBranchPush') }
      }
      return gitAction(target, 'push-to', { remote, branch: selected })
    },
    gitPushToBranch: async (remote: string, dstBranch: string): Promise<GitResult> => {
      const destination = dstBranch.trim()
      if (!remote.trim() || !destination)
        return { success: false, executionDisposition: 'not_started', error: t('core.gitClient.remoteOrBranchEmpty') }
      const current = await client.gitBranchInfo()
      if (!current.success) return current
      const branch = current.info?.branch.trim()
      if (!branch || branch === 'HEAD' || branch === '(detached)')
        return { success: false, executionDisposition: 'not_started', error: t('core.gitClient.detachedHeadPush') }
      return target.route === 'session'
        ? gitAction(target, 'push-to-branch', { remote: remote.trim(), branch: destination })
        : gitLocal(target, api => api.pushTo(target.cwd, remote.trim(), `HEAD:refs/heads/${destination}`))
    },
    gitListRemoteBranches: async (): Promise<GitRemoteBranchListResult> => {
      if (target.route === 'local') return gitLocal(target, api => api.listRemoteBranches(target.cwd))
      const result = await gitRead<GitRemoteBranchListResult>(target, 'list-remote-branches')
      // Older for-each-ref responses also include symbolic remote HEAD, often
      // abbreviated to just the remote name; neither is an actionable branch.
      const branches = result.branches?.filter(name => name.includes('/') &&
        (!name.endsWith('/HEAD') || result.infos?.some(info => info.name === name)))
      return withBranchMetadata({ ...result, branches }, 'remotes',
        (refs, limit) => gitRead<GitLogResult>(target, 'log', { refs, limit: String(limit) }),
        () => gitRead<GitBranchListResult>(target, 'list-branches'))
    },
    gitDeleteRemoteBranch: (remote: string, branch: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'delete-remote-branch', { remote, branch })
        : gitLocal(target, (api) => api.deleteRemoteBranch(target.cwd, remote, branch)),
    gitDeleteRemoteTag: (name: string, remote?: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'delete-remote-tag', { name, remote })
        : gitLocal(target, (api) => api.deleteRemoteTag(target.cwd, name, remote)),
    gitListRemotes: (): Promise<GitRemoteListResult> =>
      target.route === 'session'
        ? gitRead<GitRemoteListResult>(target, 'list-remotes')
        : gitLocal(target, (api) => api.listRemotes(target.cwd)),
    gitAddRemote: (name: string, url: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'add-remote', { name, url })
        : gitLocal(target, (api) => api.addRemote(target.cwd, name, url)),
    gitRemoveRemote: (name: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'remove-remote', { name })
        : gitLocal(target, (api) => api.removeRemote(target.cwd, name)),
    gitListBranches: async (): Promise<GitBranchListResult> =>
      target.route === 'session'
        ? withBranchMetadata(await gitRead<GitBranchListResult>(target, 'list-branches'), 'heads',
            (refs, limit) => gitRead<GitLogResult>(target, 'log', { refs, limit: String(limit) }),
            () => gitRead<GitRemoteBranchListResult>(target, 'list-remote-branches'))
        : gitLocal(target, (api) => api.listBranches(target.cwd)),
    gitCheckout: async (branch: string): Promise<GitResult> => {
      if (target.route === 'local') return gitLocal(target, (api) => api.checkout(target.cwd, branch))
      if (branch.includes('/')) {
        const remote = await gitRead<GitRemoteBranchListResult>(target, 'list-remote-branches')
        if (!remote.success) return remote
        if (remote.branches?.includes(branch)) {
          const localName = branch.split('/').slice(1).join('/')
          if (!localName || localName === 'HEAD')
            return { success: false, executionDisposition: 'not_started', error: t('core.gitClient.selectRemoteBranch') }
          const local = await gitRead<GitBranchListResult>(target, 'list-branches')
          if (!local.success) return local
          if (!Array.isArray(local.branches)) return { success: false, error: t('core.gitClient.missingLocalBranches') }
          // Checking out a remote ref directly detaches HEAD. Use a local tracking branch.
          if (!local.branches.includes(localName)) return client.gitCreateBranch(localName, branch)
          return gitAction(target, 'checkout', { branch: localName })
        }
      }
      return gitAction(target, 'checkout', { branch })
    },
    gitCreateBranch: async (name: string, startPoint?: string): Promise<GitResult> => {
      if (target.route === 'local')
        return gitLocal(target, (api) => api.createBranch(target.cwd, name, startPoint))
      const created = await gitAction<GitResult>(target, 'create-branch', { branch: name, ref: startPoint })
      if (!created.success) return created
      // The engine creates the ref; the shared panel promises to also switch to
      // it. Both steps keep this frozen binding, and a partial success must not
      // authorize replaying branch creation after a checkout admission failure.
      let failure: GitResult
      try {
        const checkedOut = await gitAction<GitResult>(target, 'checkout', { branch: name })
        if (checkedOut.success) return checkedOut
        failure = checkedOut
      } catch (error) {
        failure = gitFailure(error)
      }
      return {
        ...failure,
        success: false,
        executionDisposition: 'may_have_effects',
        error: t('core.gitClient.branchCreatedSwitchFailed', { name, error: failure.error || t('core.gitClient.verifyBranchFallback') })
      }
    },
    gitDeleteBranch: (name: string, force?: boolean): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'delete-branch', { branch: name, force })
        : gitLocal(target, (api) => api.deleteBranch(target.cwd, name, force)),
    gitRenameBranch: (oldName: string, newName: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'rename-branch', { oldName, newName })
        : gitLocal(target, (api) => api.renameBranch(target.cwd, oldName, newName)),
    gitPublishBranch: (): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'publish-branch')
        : gitLocal(target, (api) => api.publishBranch(target.cwd)),
    gitMerge: (ref: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'merge', { ref })
        : gitLocal(target, (api) => api.merge(target.cwd, ref)),
    gitMergeAbort: (): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'merge-abort')
        : gitLocal(target, (api) => api.mergeAbort(target.cwd)),
    gitRebase: (ref: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'rebase', { ref })
        : gitLocal(target, (api) => api.rebase(target.cwd, ref)),
    gitRebaseAbort: (): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'rebase-abort')
        : gitLocal(target, (api) => api.rebaseAbort(target.cwd)),
    gitCherryPick: (hash: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'cherry-pick', { hash })
        : gitLocal(target, (api) => api.cherryPick(target.cwd, hash)),
    gitCherryPickAbort: (): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'cherry-pick-abort')
        : gitLocal(target, (api) => api.cherryPickAbort(target.cwd)),
    gitRevertCommit: (hash: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'revert-commit', { hash })
        : gitLocal(target, (api) => api.revertCommit(target.cwd, hash)),
    gitListStashes: (): Promise<GitStashListResult> =>
      target.route === 'session'
        ? gitRead<GitStashListResult>(target, 'list-stashes')
        : gitLocal(target, (api) => api.listStashes(target.cwd)),
    gitStashPush: (message?: string, includeUntracked?: boolean): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'stash-push', { message, includeUntracked })
        : gitLocal(target, (api) => api.stashPush(target.cwd, message, includeUntracked)),
    gitStashPushStaged: (message?: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'stash-push-staged', { message })
        : gitLocal(target, (api) => api.stashPushStaged(target.cwd, message)),
    gitStashPop: (index?: number): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'stash-pop', { index })
        : gitLocal(target, (api) => api.stashPop(target.cwd, index)),
    gitStashApply: (index?: number): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'stash-apply', { index })
        : gitLocal(target, (api) => api.stashApply(target.cwd, index)),
    gitStashDrop: (index: number): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'stash-drop', { index })
        : gitLocal(target, (api) => api.stashDrop(target.cwd, index)),
    gitStashDropBatch: (indexes: number[]): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'stash-drop-batch', { indexes: [...new Set(indexes)].sort((a, b) => b - a) })
        : gitLocal(target, (api) => api.stashDropBatch(target.cwd, indexes)),
    gitStashClear: (): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'stash-clear')
        : gitLocal(target, (api) => api.stashClear(target.cwd)),
    gitStashShow: (index: number): Promise<GitHeadFileResult> =>
      target.route === 'session'
        ? gitRead<GitHeadFileResult>(target, 'stash-show', { index: String(index) })
        : gitLocal(target, (api) => api.stashShow(target.cwd, index)),
    gitStashShowFiles: (index: number): Promise<GitHeadFileResult> =>
      target.route === 'session'
        ? gitRead<GitHeadFileResult>(target, 'stash-show-files', { index: String(index) })
        : gitLocal(target, (api) => api.stashShowFiles(target.cwd, index)),
    gitListTags: (): Promise<GitTagListResult> =>
      target.route === 'session'
        ? gitRead<GitTagListResult>(target, 'list-tags')
        : gitLocal(target, (api) => api.listTags(target.cwd)),
    gitCreateTag: (name: string, message?: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'create-tag', { name, message })
        : gitLocal(target, (api) => api.createTag(target.cwd, name, message)),
    gitDeleteTag: (name: string): Promise<GitResult> =>
      target.route === 'session'
        ? gitAction(target, 'delete-tag', { name })
        : gitLocal(target, (api) => api.deleteTag(target.cwd, name)),
    gitLog: async (limit?: number, skip?: number, query?: GitLogQuery): Promise<GitLogResult> =>
      normalizeLogIdentities(await (target.route === 'session'
        ? gitRead<GitLogResult>(target, 'log', {
            limit: limit === undefined ? undefined : String(limit),
            skip: skip === undefined ? undefined : String(skip),
            search: query?.search,
            author: query?.author,
            refs:
              query?.refs?.length === 1
                ? query.refs[0]
                : query?.refs?.includes('all')
                  ? 'all'
                  : undefined
          })
        : gitLocal(target, (api) => api.log(target.cwd, limit, skip, query)))),
    gitIncoming: async (limit?: number): Promise<GitLogResult> =>
      normalizeLogIdentities(await (target.route === 'session'
        ? gitRead<GitLogResult>(target, 'incoming', {
            limit: limit === undefined ? undefined : String(limit)
          })
        : gitLocal(target, (api) => api.incoming(target.cwd, limit)))),
    gitCommitShow: (hash: string): Promise<GitCommitInfoResult> =>
      target.route === 'session'
        ? gitRead<GitCommitInfoResult>(target, 'commit-show', { hash })
        : gitLocal(target, (api) => api.commitShow(target.cwd, hash)),
    gitShowCommitFile: async (hash: string, path: string): Promise<GitHeadFileResult> => {
      if (target.route !== 'session') {
        return gitLocal(target, (api) => api.showCommitFile(target.cwd, hash, path))
      }
      const normalizedPath = gitFilePath(path)
      try {
        return await gitRead<GitHeadFileResult>(target, 'show-commit-file', {
          hash,
          path: normalizedPath
        })
      } catch (error) {
        const msg =
          error instanceof GitRequestError
            ? error.failure.error || error.message
            : error instanceof Error
              ? error.message
              : String(error)
        if (hash === 'HEAD' && /hash\s*无效/i.test(msg)) {
          return gitRead<GitHeadFileResult>(target, 'head-file-content', { path: normalizedPath })
        }
        throw error
      }
    },
    gitCompareBranch: async (baseRef: string): Promise<GitBranchCompareResult> => {
      if (target.route !== 'session') {
        return gitLocal(target, (api) => api.compareBranch(target.cwd, baseRef))
      }
      try {
        return await gitRead<GitBranchCompareResult>(target, 'compare-branch', { baseRef })
      } catch (error) {
        const msg =
          error instanceof GitRequestError
            ? error.failure.error || error.message
            : error instanceof Error
              ? error.message
              : String(error)
        if (!/不支持的 Git 查询:\s*compare-branch/i.test(msg)) throw error
        if (!isRemoteEngine()) {
          return gitLocalFallback(target, (api, localCwd) => api.compareBranch(localCwd, baseRef))
        }
        return {
          success: false,
          error: t('core.gitClient.compareBranchUnsupported')
        }
      }
    },
    gitFileHistory: (
      path: string,
      limit?: number,
      cursor?: string
    ): Promise<GitFileHistoryResult> =>
      target.route === 'session'
        ? gitRead<GitFileHistoryResult>(target, 'file-history', {
            path: gitFilePath(path),
            limit: limit === undefined ? undefined : String(limit)
          })
        : gitLocal(target, (api) => api.fileHistory(target.cwd, path, limit, cursor)),
    gitBlame: (path: string): Promise<GitBlameResult> =>
      target.route === 'session'
        ? gitRead<GitBlameResult>(target, 'blame', { path: gitFilePath(path) })
        : gitLocal(target, (api) => api.blame(target.cwd, path)),
    gitGetUserName: (): Promise<GitUserResult> =>
      target.route === 'session'
        ? gitRead<GitUserResult>(target, 'user-name')
        : gitLocal(target, (api) => api.getUserName(target.cwd)),
    gitListAuthors: (): Promise<GitUserListResult> =>
      target.route === 'session'
        ? gitRead<GitUserListResult>(target, 'list-authors')
        : gitLocal(target, (api) => api.listAuthors(target.cwd)),
    gitConflictAuthors: (path: string, incomingRef?: string): Promise<GitConflictAuthorsResult> =>
      target.route === 'session'
        ? gitRead<GitConflictAuthorsResult>(target, 'conflict-authors', {
            path: gitFilePath(path),
            ...(incomingRef ? { ref: incomingRef } : {})
          })
        : gitLocal(target, (api) => api.conflictAuthors(target.cwd, path, incomingRef)),
    gitSuggestCommitMessage
  }
  return Object.freeze(client)
}
export type ScopedGitClient = ReturnType<typeof createGitClient>
async function withCode<T>(
  cwd: string,
  action: (client: ScopedGitClient) => Promise<T>
): Promise<T> {
  return action(createGitClient(await captureWorkspaceGitTarget(cwd)))
}
export const gitInit = (cwd: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitInit())
export const gitStatus = (cwd: string): Promise<GitStatusResult> =>
  withCode(cwd, (client) => client.gitStatus())
export const gitDiff = (
  cwd: string,
  path: string,
  staged: boolean,
  base?: 'index' | 'head',
  includeContent?: boolean
): Promise<GitDiffResult> => withCode(cwd, (client) => client.gitDiff(path, staged, base, includeContent))
export const gitBranchInfo = (cwd: string): Promise<GitBranchInfoResult> =>
  withCode(cwd, (client) => client.gitBranchInfo())
export const gitStage = (cwd: string, path: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitStage(path))
export const gitUnstage = (cwd: string, path: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitUnstage(path))
export const gitDiscardFile = (cwd: string, path: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitDiscardFile(path))
export const gitDiscardWorktree = (cwd: string, path: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitDiscardWorktree(path))
export const gitDiscardWorktreeFiles = (cwd: string, paths: string[]): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitDiscardWorktreeFiles(paths))
export const gitStageFiles = (cwd: string, paths: string[]): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitStageFiles(paths))
export const gitCheckIgnored = (cwd: string, paths: string[]): Promise<GitIgnoreCheckResult> =>
  withCode(cwd, (client) => client.gitCheckIgnored(paths))
export const gitUnstageFiles = (cwd: string, paths: string[]): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitUnstageFiles(paths))
export const gitDiscardFiles = (cwd: string, paths: string[]): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitDiscardFiles(paths))
export const gitDiscardHunk = (cwd: string, path: string, hunkId: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitDiscardHunk(path, hunkId))
export const gitHeadFile = (cwd: string, path: string): Promise<GitHeadFileResult> =>
  withCode(cwd, (client) => client.gitHeadFile(path))
export const gitGetHeadFile = (cwd: string, path: string): Promise<GitHeadFileResult> =>
  withCode(cwd, (client) => client.gitGetHeadFile(path))
export const gitCommit = (cwd: string, message: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitCommit(message))
export const gitStageAllAndCommit = (cwd: string, message: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitStageAllAndCommit(message))
export const gitAppendGitignore = (cwd: string, path: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitAppendGitignore(path))
export const gitCommitAmend = (cwd: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitCommitAmend())
export const gitCommitAmendWithMessage = (cwd: string, message: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitCommitAmendWithMessage(message))
export const gitUndoCommit = (cwd: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitUndoCommit())
export const gitCommitEmpty = (cwd: string, message: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitCommitEmpty(message))
export const gitFetch = (cwd: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitFetch())
export const gitPull = (cwd: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitPull())
export const gitPush = (cwd: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitPush())
export const gitDivergence = (cwd: string): Promise<GitDivergenceResult> =>
  withCode(cwd, (client) => client.gitDivergence())
export const gitPullMerge = (cwd: string, remember: boolean): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitPullMerge(remember))
export const gitPullRebaseWithChoice = (cwd: string, remember: boolean): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitPullRebaseWithChoice(remember))
export const gitPullRebase = (cwd: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitPullRebase())
export const gitSync = (cwd: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitSync())
export const gitPushForce = (cwd: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitPushForce())
export const gitPushTags = (cwd: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitPushTags())
export const gitPushTag = (cwd: string, name: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitPushTag(name))
export const gitPullFrom = (cwd: string, remote: string, branch: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitPullFrom(remote, branch))
export const gitPushTo = (cwd: string, remote: string, branch?: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitPushTo(remote, branch))
export const gitListRemoteBranches = (cwd: string): Promise<GitRemoteBranchListResult> =>
  withCode(cwd, (client) => client.gitListRemoteBranches())
export const gitDeleteRemoteBranch = (
  cwd: string,
  remote: string,
  branch: string
): Promise<GitResult> => withCode(cwd, (client) => client.gitDeleteRemoteBranch(remote, branch))
export const gitDeleteRemoteTag = (
  cwd: string,
  name: string,
  remote?: string
): Promise<GitResult> => withCode(cwd, (client) => client.gitDeleteRemoteTag(name, remote))
export const gitListRemotes = (cwd: string): Promise<GitRemoteListResult> =>
  withCode(cwd, (client) => client.gitListRemotes())
export const gitAddRemote = (cwd: string, name: string, url: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitAddRemote(name, url))
export const gitRemoveRemote = (cwd: string, name: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitRemoveRemote(name))
export const gitListBranches = (cwd: string): Promise<GitBranchListResult> =>
  withCode(cwd, (client) => client.gitListBranches())
export const gitCheckout = (cwd: string, branch: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitCheckout(branch))
export const gitCreateBranch = (
  cwd: string,
  name: string,
  startPoint?: string
): Promise<GitResult> => withCode(cwd, (client) => client.gitCreateBranch(name, startPoint))
export const gitDeleteBranch = (cwd: string, name: string, force?: boolean): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitDeleteBranch(name, force))
export const gitRenameBranch = (
  cwd: string,
  oldName: string,
  newName: string
): Promise<GitResult> => withCode(cwd, (client) => client.gitRenameBranch(oldName, newName))
export const gitPublishBranch = (cwd: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitPublishBranch())
export const gitMerge = (cwd: string, ref: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitMerge(ref))
export const gitMergeAbort = (cwd: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitMergeAbort())
export const gitRebase = (cwd: string, ref: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitRebase(ref))
export const gitRebaseAbort = (cwd: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitRebaseAbort())
export const gitCherryPick = (cwd: string, hash: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitCherryPick(hash))
export const gitCherryPickAbort = (cwd: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitCherryPickAbort())
export const gitRevertCommit = (cwd: string, hash: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitRevertCommit(hash))
export const gitListStashes = (cwd: string): Promise<GitStashListResult> =>
  withCode(cwd, (client) => client.gitListStashes())
export const gitStashPush = (
  cwd: string,
  message?: string,
  includeUntracked?: boolean
): Promise<GitResult> => withCode(cwd, (client) => client.gitStashPush(message, includeUntracked))
export const gitStashPushStaged = (cwd: string, message?: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitStashPushStaged(message))
export const gitStashPop = (cwd: string, index?: number): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitStashPop(index))
export const gitStashApply = (cwd: string, index?: number): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitStashApply(index))
export const gitStashDrop = (cwd: string, index: number): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitStashDrop(index))
export const gitStashDropBatch = (cwd: string, indexes: number[]): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitStashDropBatch(indexes))
export const gitStashClear = (cwd: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitStashClear())
export const gitStashShow = (cwd: string, index: number): Promise<GitHeadFileResult> =>
  withCode(cwd, (client) => client.gitStashShow(index))
export const gitStashShowFiles = (cwd: string, index: number): Promise<GitHeadFileResult> =>
  withCode(cwd, (client) => client.gitStashShowFiles(index))
export const gitListTags = (cwd: string): Promise<GitTagListResult> =>
  withCode(cwd, (client) => client.gitListTags())
export const gitCreateTag = (cwd: string, name: string, message?: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitCreateTag(name, message))
export const gitDeleteTag = (cwd: string, name: string): Promise<GitResult> =>
  withCode(cwd, (client) => client.gitDeleteTag(name))
export const gitLog = (
  cwd: string,
  limit?: number,
  skip?: number,
  query?: GitLogQuery
): Promise<GitLogResult> => withCode(cwd, (client) => client.gitLog(limit, skip, query))
export const gitIncoming = (cwd: string, limit?: number): Promise<GitLogResult> =>
  withCode(cwd, (client) => client.gitIncoming(limit))
export const gitCommitShow = (cwd: string, hash: string): Promise<GitCommitInfoResult> =>
  withCode(cwd, (client) => client.gitCommitShow(hash))
export const gitShowCommitFile = (
  cwd: string,
  hash: string,
  path: string
): Promise<GitHeadFileResult> => withCode(cwd, (client) => client.gitShowCommitFile(hash, path))
export const gitCompareBranch = (
  cwd: string,
  baseRef: string
): Promise<GitBranchCompareResult> => withCode(cwd, (client) => client.gitCompareBranch(baseRef))
export const gitFileHistory = (
  cwd: string,
  path: string,
  limit?: number,
  cursor?: string
): Promise<GitFileHistoryResult> =>
  withCode(cwd, (client) => client.gitFileHistory(path, limit, cursor))
export const gitBlame = (cwd: string, path: string): Promise<GitBlameResult> =>
  withCode(cwd, (client) => client.gitBlame(path))
export const gitGetUserName = (cwd: string): Promise<GitUserResult> =>
  withCode(cwd, (client) => client.gitGetUserName())
export const gitListAuthors = (cwd: string): Promise<GitUserListResult> =>
  withCode(cwd, (client) => client.gitListAuthors())
export const gitSuggestCommitMessage = (cwd: string): Promise<GitSuggestMessageResult> =>
  withCode(cwd, (client) => client.gitSuggestCommitMessage())
function bridge(): Window['aether'] {
  if (!window.aether) throw new Error(t('core.common.ipcNotReady'))
  return window.aether
}
export const gitAddSshKey = (passphrase: string): Promise<GitResult> =>
  bridge().git.addSshKey(passphrase)
export const gitClone = async (options: GitCloneOptions): Promise<GitCloneResult> => {
  if (!isRemoteEngine()) return bridge().git.clone(options)
  return gitAction<GitCloneResult>(await captureWorkspaceGitTarget(), 'clone', {
    url: options.url
  })
}
export const gitCancelClone = (cloneId: string): Promise<GitResult> =>
  isRemoteEngine()
    ? Promise.resolve({ success: false, error: t('core.gitClient.remoteCloneCancelUnsupported') })
    : bridge().git.cancelClone(cloneId)
export const onGitCloneProgress = (
  listener: (payload: GitCloneProgressPayload) => void
): (() => void) => (isRemoteEngine() ? () => undefined : bridge().git.onCloneProgress(listener))

const REMOTE_WORKTREE_UNSUPPORTED: GitResult = {
  success: false,
  get error() { return t('core.gitClient.remoteWorktreeUnsupported') }
}

export const gitWorktreeList = (cwd: string): Promise<GitWorktreeListResult> =>
  isRemoteEngine() ? Promise.resolve(REMOTE_WORKTREE_UNSUPPORTED) : bridge().git.worktreeList(cwd)
export const gitWorktreeAdd = (
  cwd: string,
  options: GitWorktreeAddOptions
): Promise<GitWorktreeAddResult> =>
  isRemoteEngine() ? Promise.resolve(REMOTE_WORKTREE_UNSUPPORTED) : bridge().git.worktreeAdd(cwd, options)
export const gitWorktreeRemove = (
  cwd: string,
  worktreePath: string,
  options?: GitWorktreeRemoveOptions
): Promise<GitResult> =>
  isRemoteEngine()
    ? Promise.resolve(REMOTE_WORKTREE_UNSUPPORTED)
    : bridge().git.worktreeRemove(cwd, worktreePath, options)
export const gitWorktreeLock = (
  cwd: string,
  worktreePath: string,
  reason?: string
): Promise<GitResult> =>
  isRemoteEngine()
    ? Promise.resolve(REMOTE_WORKTREE_UNSUPPORTED)
    : bridge().git.worktreeLock(cwd, worktreePath, reason)
export const gitWorktreeUnlock = (cwd: string, worktreePath: string): Promise<GitResult> =>
  isRemoteEngine()
    ? Promise.resolve(REMOTE_WORKTREE_UNSUPPORTED)
    : bridge().git.worktreeUnlock(cwd, worktreePath)
export const gitWorktreePrune = (cwd: string): Promise<GitResult> =>
  isRemoteEngine() ? Promise.resolve(REMOTE_WORKTREE_UNSUPPORTED) : bridge().git.worktreePrune(cwd)
