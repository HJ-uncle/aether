import type { FsFileContent } from '@shared/ipc'
import { hasEncodedPathTraversal } from '@shared/path-safety'
import { assertSessionFileTarget, readFile, writeFile, type SessionFileTarget } from '../../core/workspace/fs-client'
import type { RemoteSearchTransport, RemoteWorkspaceItem } from './remote-search'
import { t } from '@renderer/core/i18n'

export interface SessionSearchDependencies {
  assertTarget(target: SessionFileTarget): void
  readFile(path: string, target: SessionFileTarget): Promise<FsFileContent>
  writeFile(path: string, content: string, target: SessionFileTarget): Promise<unknown>
}

const defaults: SessionSearchDependencies = { assertTarget: assertSessionFileTarget, readFile, writeFile }

function relativePath(value: string): string {
  const normalized = value.replace(/\\/g, '/')
  if (hasEncodedPathTraversal(value) || normalized.split('/').some(part =>
    !part || part === '.' || part === '..' || /[\u0000-\u001f\u007f:]/.test(part))) {
    throw new Error(t('search.transport.invalidFilePath'))
  }
  return normalized
}

/** Replacement reuses exactly the files that were present in its accepted preview. */
export function sessionSearchFileTree(files: readonly string[]): RemoteWorkspaceItem {
  const root: RemoteWorkspaceItem = { name: '', type: 'dir', children: [] }
  const nodes = new Map<string, RemoteWorkspaceItem>([['', root]])
  for (const value of files) {
    const parts = relativePath(value).split('/')
    let parent = root, path = ''
    for (let index = 0; index < parts.length; index++) {
      path = path ? `${path}/${parts[index]}` : parts[index]
      const type = index === parts.length - 1 ? 'file' : 'dir'
      let node = nodes.get(path)
      if (node && node.type !== type) throw new Error(t('search.transport.pathConflict'))
      if (!node) {
        node = { name: parts[index], type, ...(type === 'dir' ? { children: [] } : {}) }
        parent.children!.push(node)
        nodes.set(path, node)
      }
      parent = node
    }
  }
  return root
}

/** Task search uses the session sandbox on both local and remote engines. */
export function createSessionSearchTransport(target: SessionFileTarget, current: () => boolean,
  files: readonly string[], deps: SessionSearchDependencies = defaults): RemoteSearchTransport {
  const root = target.root.replace(/\\/g, '/').replace(/\/+$/, '')
  const windows = /^(?:[A-Za-z]:|\/\/)/.test(root)
  const identity = (path: string): string => windows ? path.toLowerCase() : path
  const absolute = (path: string): string => `${root}/${relativePath(path)}`
  const tree = sessionSearchFileTree(files)
  const allowedFiles = new Set(files.map(file => identity(absolute(file))))
  const completeReads = new Set<string>()
  const assertCurrent = (): void => {
    if (!current()) throw new Error(t('search.transport.cancelled'))
    deps.assertTarget(target)
  }
  return {
    assertCurrent,
    // The server already selected these files; preview never enumerates directories.
    async listFiles() { assertCurrent(); return tree },
    async readFile(path) {
      assertCurrent()
      const fullPath = absolute(path), key = identity(fullPath)
      if (!allowedFiles.has(key)) throw new Error(t('search.transport.fileNotInResults'))
      completeReads.delete(key)
      const file = await deps.readFile(fullPath, target)
      assertCurrent()
      // A preview is never a safe replacement source, even when its notice makes it look complete.
      if (file.truncated || file.tooLarge) throw new Error(t('search.transport.fileTruncatedOrTooLarge'))
      if (!file.isBinary && !file.content.includes('\0')) completeReads.add(key)
      return { content: file.content, isBinary: file.isBinary, totalSize: file.size, originalLength: file.content.length }
    },
    async writeFile(path, content) {
      assertCurrent()
      const fullPath = absolute(path), key = identity(fullPath)
      if (!allowedFiles.has(key)) throw new Error(t('search.transport.fileNotInResults'))
      if (!completeReads.has(key)) throw new Error(t('search.transport.fileIncompleteRead'))
      completeReads.delete(key)
      await deps.writeFile(fullPath, content, target)
      // The replacer records this completed write before checking cancellation;
      // throwing here would hide a real disk change from Work preview refreshes.
    }
  }
}
