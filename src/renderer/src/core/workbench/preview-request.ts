import { fileTreePathKey } from '../workspace/file-tree-memory'
import { subscribeFileMutations } from '../workspace/file-mutation-events'
import { clearSessionFileReadCache, invalidateSessionFileReadCachePaths } from '@renderer/features/workspace/file-read-cache'

/** Explicit opens and file decisions request a fresh read; tab switching and
 * background ledger polls retain their cache. */
const revisions = new Map<string, number>()
const sessionRevisions = new Map<string, number>()
const treeRevisions = new Map<string, number>()
const bindings = new Map<string, { root: string; epoch?: string }>()
// Dropping the last revision for a session must not resurrect its revision-zero URLs.
let retiredThrough = 0
const MAX_REVISIONS = 128
const listeners = new Set<() => void>()
let nextRevision = 0
const sessionKey = (source: number, sessionId: string | undefined) => JSON.stringify([source, sessionId])

function rememberSessionRevision(source: number, sessionId: string, revision: number): void {
  const id = sessionKey(source, sessionId)
  const next = Math.max(sessionRevisions.get(id) ?? 0, revision)
  sessionRevisions.delete(id)
  sessionRevisions.set(id, next)
  if (sessionRevisions.size > MAX_REVISIONS) {
    const oldest = sessionRevisions.keys().next().value!
    retiredThrough = Math.max(retiredThrough, sessionRevisions.get(oldest)!)
    sessionRevisions.delete(oldest)
  }
}

function rememberTreeRevision(source: number, sessionId: string, revision: number): void {
  const id = sessionKey(source, sessionId)
  const next = Math.max(treeRevisions.get(id) ?? 0, revision)
  treeRevisions.delete(id)
  treeRevisions.set(id, next)
  if (treeRevisions.size > MAX_REVISIONS) treeRevisions.delete(treeRevisions.keys().next().value!)
}

function previewPath(path: string | undefined, workspaceRoot?: string | null): string | undefined {
  if (!path) return path
  let value = path.replace(/\\/g, '/')
  if (!/^(?:[a-z]:\/|\/)/i.test(value) && workspaceRoot) value = `${workspaceRoot.replace(/\\/g, '/')}/${value}`
  const prefix = value.startsWith('//') ? '//' : value.startsWith('/') ? '/' : ''
  const parts: string[] = []
  for (const part of value.split('/')) {
    if (!part || part === '.') continue
    if (part === '..' && parts.length && parts.at(-1) !== '..' && !/^[a-z]:$/i.test(parts.at(-1)!)) parts.pop()
    else if (part !== '..' || !prefix) parts.push(part)
  }
  return fileTreePathKey(prefix + parts.join('/'))
}

const key = (source: number, sessionId: string | undefined, path: string | undefined, workspaceRoot?: string | null) =>
  JSON.stringify([source, sessionId, previewPath(path, workspaceRoot)])

/** One completion may affect several paths; publish one revision so retained
 * previews reread once even when receipts use different spellings of a path. */
export function requestSessionPreviews(source: number, sessionId: string, paths: readonly string[], workspaceRoot?: string | null): number {
  const targets = paths.filter(Boolean)
  // Tool receipts often omit the root. Use only a verified binding, so a write
  // to a text file need not reload every visible image in the conversation.
  workspaceRoot ??= bindings.get(sessionKey(source, sessionId))?.root
  const ids = new Set(targets.map(path => key(source, sessionId, path, workspaceRoot)))
  if (!ids.size) return nextRevision
  const revision = ++nextRevision
  rememberTreeRevision(source, sessionId, revision)
  invalidateSessionFileReadCachePaths(targets, workspaceRoot)
  // Private workspaces may report relative receipts before their root is
  // known. A bounded session revision also covers batches larger than the
  // per-path cache, without refreshing unrelated tasks or engine sources.
  if (ids.size > MAX_REVISIONS || !workspaceRoot && targets.some(path => !/^(?:[a-z]:[\\/]|[\\/])/i.test(path))) {
    rememberSessionRevision(source, sessionId, revision)
  } else {
    for (const id of ids) {
      revisions.delete(id)
      revisions.set(id, revision)
      if (revisions.size > MAX_REVISIONS) {
        const oldest = revisions.keys().next().value!
        const [oldSource, oldSession] = JSON.parse(oldest) as [number, string, string]
        rememberSessionRevision(oldSource, oldSession, revisions.get(oldest)!)
        revisions.delete(oldest)
      }
    }
  }
  for (const listener of listeners) listener()
  return revision
}
export function requestSessionPreview(source: number, sessionId: string, path: string, workspaceRoot?: string | null): number {
  return requestSessionPreviews(source, sessionId, [path], workspaceRoot)
}
/** Rollback can affect files not mounted in the tree and command-created
 * directories. Invalidate the entire owning session, including retained tabs. */
export function requestSessionRefresh(source: number, sessionId: string): number {
  const revision = ++nextRevision
  rememberSessionRevision(source, sessionId, revision)
  rememberTreeRevision(source, sessionId, revision)
  clearSessionFileReadCache()
  for (const listener of listeners) listener()
  return revision
}
export function sessionPreviewRevision(source: number, sessionId: string | undefined, path: string | undefined, workspaceRoot?: string | null): number {
  // Existing callers may issue an unrooted request; retain its exact-path
  // lookup while also matching relative receipts to absolute file previews.
  if (path === undefined) {
    return Math.max(sessionRevisions.get(sessionKey(source, sessionId)) ?? 0,
      treeRevisions.get(sessionKey(source, sessionId)) ?? 0)
  }
  workspaceRoot ??= bindings.get(sessionKey(source, sessionId))?.root
  return Math.max(retiredThrough, sessionRevisions.get(sessionKey(source, sessionId)) ?? 0,
    revisions.get(key(source, sessionId, path)) ?? 0, revisions.get(key(source, sessionId, path, workspaceRoot)) ?? 0)
}

/** No lookup or bind: observe already verified directory/thumbnail receipts.
 * A changed epoch (including A → B → A) advances every preview in that session. */
export function observePreviewBinding(source: number, sessionId: string, binding: { root: string; epoch?: string }): void {
  const id = sessionKey(source, sessionId)
  const previous = bindings.get(id)
  if (previous?.root === binding.root && previous.epoch === binding.epoch) return
  bindings.delete(id)
  bindings.set(id, { root: binding.root, epoch: binding.epoch })
  if (previous) requestSessionRefresh(source, sessionId)
  if (bindings.size > MAX_REVISIONS) {
    const oldest = bindings.keys().next().value!
    bindings.delete(oldest)
    const [oldSource, oldSession] = JSON.parse(oldest) as [number, string]
    rememberSessionRevision(oldSource, oldSession, ++nextRevision)
    for (const listener of listeners) listener()
  }
}

export function workspaceImageRevision(source: number, sessionId: string | undefined, path: string, root?: string | null): number {
  // A private workspace can have no saved project path. Absolute file receipts
  // must still match relative Markdown links in the verified session root.
  const actualRoot = sessionId ? bindings.get(sessionKey(source, sessionId))?.root : undefined
  return sessionPreviewRevision(source, sessionId, path, actualRoot ?? root)
}

// Editor mutations can arrive while chat previews are unmounted. A transfer
// or deletion may include a whole directory. Reverts already refresh the session.
subscribeFileMutations(({ source, sessionId, path, operation, workspacePath }) => {
  if (operation === 'revert') return
  if (operation === 'write' || operation === 'create' || operation === 'mkdir') requestSessionPreview(source, sessionId, path, workspacePath)
  else requestSessionRefresh(source, sessionId)
})

export function subscribeSessionPreview(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
