import type { FsEntry } from '@shared/ipc'
import { t } from '@renderer/core/i18n'
import { paths } from '@renderer/core/workspace/fs-client'
import { fileTreePathKey } from '@renderer/core/workspace/file-tree-memory'

/** Names remain single entries so a typo cannot create or move another branch. */
export function validateSessionEntryName(name: string): string | null {
  if (!name.trim()) return t('workspace.actions.nameEmpty')
  if (/[\\/]/.test(name)) return t('workspace.actions.nameSeparator')
  if (name === '.' || name === '..' || /[<>:"|?*\u0000-\u001f]/.test(name)) return t('workspace.actions.nameInvalidChars')
  if (/[. ]$/.test(name)) return t('workspace.actions.nameTrailingDotOrSpace')
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) return t('workspace.actions.nameReserved')
  return null
}

/** An ancestor already owns its descendants; never mutate the same tree twice. */
export function sessionOperationPaths(input: readonly string[], root: string): string[] {
  const unique = [...new Map(input.filter(path => paths.contains(root, path) && fileTreePathKey(path) !== fileTreePathKey(root))
    .map(path => [fileTreePathKey(path), path])).values()]
  return unique.filter(path => !unique.some(parent => parent !== path && paths.contains(parent, path)))
}

export function sessionCopyName(name: string, isDirectory: boolean, entries: readonly FsEntry[]): string {
  const occupied = new Set(entries.map(entry => entry.name.toLocaleLowerCase()))
  if (!occupied.has(name.toLocaleLowerCase())) return name
  const dot = isDirectory ? -1 : name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name, suffix = dot > 0 ? name.slice(dot) : ''
  for (let index = 1; index < 10_000; index++) {
    const candidate = index === 1
      ? t('workspace.actions.copyNameFirst', { stem, suffix })
      : t('workspace.actions.copyNameIndexed', { stem, index, suffix })
    if (!occupied.has(candidate.toLocaleLowerCase())) return candidate
  }
  throw new Error(t('workspace.actions.tooManyCopies'))
}
