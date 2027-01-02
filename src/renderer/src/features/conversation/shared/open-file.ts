import { runHtmlFile } from '../../editor/run-html'
import { t } from '@renderer/core/i18n'
import { getSnapshot } from '@renderer/core/engine/client'
import { assertEngineSource, getEngineSource, getEngineStorageKey, isEngineReady, isRemoteEngine } from '@renderer/core/engine/source'
import { isCleanAbsolutePath, paths, readExternalFile, readLocalRecoveryFile, resolveSessionFilePath, workspaceRecoveryCandidates } from '@renderer/core/workspace/fs-client'
import { type ChatFileContext, type ChatLinkTarget } from './chat-link'
import { openExternalSessionPathResource, openSessionFileResource } from '../../workspace/resource-store'
import { getSessionState } from '../../sessions/state'

/** Message links keep the authenticated session target and never activate a legacy editor view. */
export async function openFileFromChat(rawPath: string, context?: ChatFileContext, intent: 'file' | 'preview' = 'file'): Promise<void> {
  const source = getEngineSource()
  const state = getSessionState(getEngineStorageKey())
  const sessionId = context?.sessionId ?? state.activeTaskId ?? state.homeSessionId
  if (!sessionId) throw new Error(t('conversation.s2.openFile.selectSessionFirst'))
  const workspaceRoot = context?.workspaceRoot ?? (state.activeTaskId
    ? state.tasks.find(task => task.id === state.activeTaskId)?.workspacePath : state.homeWorkspacePath)
  const assertOpeningContext = (): void => {
    if (source !== getEngineSource()) throw new Error(t('conversation.s2.openFile.engineChanged'))
    if (isRemoteEngine()) assertEngineSource(source)
    const current = getSessionState(getEngineStorageKey())
    if ((current.activeTaskId ?? current.homeSessionId) !== sessionId)
      throw new Error(t('conversation.s2.openFile.sessionSwitched'))
  }
  const snapshot = await getSnapshot()
  assertOpeningContext()
  const remote = snapshot.mode === 'remote' || isRemoteEngine()
  const match = /:(\d+)(?::(\d+))?$/.exec(rawPath.trim())
  const pathText = (match ? rawPath.trim().slice(0, match.index) : rawPath).trim()
    .replace(/^[`'"<]+|[`'">]+$/g, '').replace(/^path:/i, '')
  if (!pathText) return
  const reveal = match ? { line: Number(match[1]), column: match[2] ? Number(match[2]) : undefined, revision: Date.now() } : undefined
  const tryPreview = async (path: string, root: string, external = false): Promise<boolean> => {
    try {
      await runHtmlFile({ path, root, sessionId: external ? undefined : sessionId })
      return true
    } catch (error) {
      console.warn(t('conversation.s2.openFile.htmlPreviewFallbackWarn'), error)
      // A stale task must not open the fallback editor in the new task.
      assertOpeningContext()
      return false
    }
  }
  const preview = intent === 'preview' && !remote && !reveal && /\.html?$/i.test(pathText)
  const openRecovered = async (path: string): Promise<void> => {
    if (preview && await tryPreview(path, paths.dirname(path), true)) return
    openExternalSessionPathResource(path, sessionId, reveal)
  }
  let resolved: Awaited<ReturnType<typeof resolveSessionFilePath>>
  try {
    resolved = await resolveSessionFilePath(sessionId, pathText, workspaceRoot)
  } catch (error) {
    if (remote) throw error
    assertOpeningContext()
    // Offline recovery reads only the owning task's known directory. It never
    // rebinds the session or writes a recovered path into another workspace.
    const offline = !isEngineReady()
    const recoveryRoot = offline
      ? state.tasks.find(task => task.id === sessionId)?.workspacePath ?? (!state.activeTaskId ? state.homeWorkspacePath : null)
      : workspaceRoot
    const candidates = workspaceRecoveryCandidates(pathText, recoveryRoot)
      .filter(candidate => !offline || Boolean(recoveryRoot && paths.contains(recoveryRoot, candidate)))
    for (const candidate of candidates) {
      try {
        await readLocalRecoveryFile(candidate)
        assertOpeningContext()
        await openRecovered(candidate)
        return
      } catch { /* Try the next bounded candidate before surfacing the resolver error. */ }
    }
    // A clean local absolute path outside the task root is a file the user
    // clicked themselves; open it as an external resource instead of toasting a
    // boundary error. Remote engines keep strict isolation.
    if (!remote && isCleanAbsolutePath(pathText)) {
      try {
        await readExternalFile(pathText)
        assertOpeningContext()
        await openRecovered(pathText)
        return
      } catch { /* Surface the resolver error below. */ }
    }
    throw error
  }
  assertOpeningContext()
  // Completed output roots can outlive a private scratch root. Prefer an
  // existing local output while keeping the session resolver as the fallback.
  if (!remote && workspaceRoot && !paths.contains(workspaceRoot, resolved.path)) {
    for (const candidate of workspaceRecoveryCandidates(pathText, workspaceRoot)) {
      try {
        await readLocalRecoveryFile(candidate)
        assertOpeningContext()
        await openRecovered(candidate)
        return
      } catch { /* Preserve the authenticated session target as fallback. */ }
    }
  }
  assertOpeningContext()
  if (preview && await tryPreview(resolved.path, resolved.root)) return
  openSessionFileResource(resolved.path, resolved.target, reveal ? { reveal } : undefined)
}

/** A download URL names a session artifact, not a local path or a navigation URL. */
export async function openArtifactFromChat(target: Extract<ChatLinkTarget, { kind: 'artifact' }>, context: ChatFileContext): Promise<void> {
  if (target.sessionId !== context.sessionId) throw new Error(t('conversation.s2.openFile.notCurrentSession'))
  await openFileFromChat(target.path, context, 'preview')
}
