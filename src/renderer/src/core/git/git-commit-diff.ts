import type { GitCommitFileChange, GitFileDiff } from '@shared/git-types'
import type { ScopedGitClient } from './git-client'
import { t } from '../i18n'

type CommitDiffClient = Pick<ScopedGitClient, 'gitCommitShow' | 'gitShowCommitFile'>

/** Historical previews compare immutable commits; a failed read must never look like an empty file. */
export async function loadGitCommitDiff(
  client: CommitDiffClient,
  hash: string,
  file: GitCommitFileChange
): Promise<GitFileDiff> {
  if (!hash.trim() || !file.path.trim()) throw new Error(t('core.gitCommitDiff.invalidArg'))
  const detail = await client.gitCommitShow(hash)
  if (!detail.success) throw new Error(detail.error || t('core.gitCommitDiff.readDetailFailed'))
  if (!detail.commit || !Array.isArray(detail.commit.parents))
    throw new Error(t('core.gitCommitDiff.missingParent'))

  const parent = detail.commit.parents[0]
  const code = file.code.toUpperCase().charAt(0)
  const added = code === 'A' || !parent
  const deleted = code === 'D'
  const read = async (revision: string, path: string) => {
    const result = await client.gitShowCommitFile(revision, path)
    if (!result.success)
      throw new Error(result.error || t('core.gitCommitDiff.readFileFailed', { rev: revision.slice(0, 8) }))
    if (typeof result.content !== 'string') throw new Error(t('core.gitCommitDiff.missingHistoryContent'))
    return { content: result.content, snapshot: result.snapshot }
  }

  // Reads remain serial because a task engine can hold an exclusive Git lease.
  // Renames compare the parent-side name; older engines without oldPath retain
  // their supplied path instead of guessing one from a display string.
  const { content: oldContent, snapshot: before } = added ? { content: '' } : await read(parent, file.oldPath || file.path)
  const { content: newContent, snapshot: after } = deleted ? { content: '' } : await read(hash, file.path)
  return {
    path: file.path,
    oldPath: file.oldPath,
    changeType: deleted
      ? 'deleted'
      : added
        ? 'added'
        : code === 'R'
          ? 'renamed'
          : code === 'C'
            ? 'copied'
            : 'modified',
    before,
    after,
    binary: Boolean(before || after) || oldContent.includes('\0') || newContent.includes('\0'),
    oldContent,
    newContent,
    // Monaco computes the historical presentation; these are not actionable
    // worktree hunks and must not expose stage/discard operations.
    hunks: []
  }
}
