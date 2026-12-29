import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from 'react'
import { useT } from '@renderer/core/i18n'
import { OPEN_WITH_APP_IDS, type OpenWithApp, type OpenWithAppId } from '@shared/ipc'
import { getEngineSource, getExpectedEngine, isRemoteEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import { assertSessionFileTarget, readSessionFile, resolveExistingSessionFilePath, resolveSessionFilePath, saveSessionFile } from '@renderer/core/workspace/fs-client'
import { copyFilePaths, revealFile } from '@renderer/core/editor/file-context-actions'
import { writeClipboardText } from '@renderer/core/clipboard'
import { ipcErrorMessage } from '@renderer/core/ipc-error'
import { toast } from '@renderer/core/toast'
import { ContextMenu, type ContextMenuItem } from '@renderer/ui/ContextMenu'
import { Icon } from '@renderer/ui/icons'
import type { ChatFileContext } from './shared/chat-link'
import { conversationFileLink } from './file-link-target'
import { getLastOpenWithApp, recordLastOpenWithApp, sortOpenWithApps } from '../workspace/open-with-preference'

interface FileMenuRequest {
  id: number
  scope: string
  anchor: HTMLAnchorElement
  path: string
  line?: number
  column?: number
  x: number
  y: number
}

const supportedApps = new Set<string>(OPEN_WITH_APP_IDS)

export function useFileLinkMenu(context: ChatFileContext, active: boolean, openFile: (path: string) => void) {
  const t = useT()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const scope = JSON.stringify([source, context.sessionId, context.workspaceRoot, active])
  const scopeRef = useRef(scope)
  scopeRef.current = scope
  const sequence = useRef(0)
  const [request, setRequest] = useState<FileMenuRequest | null>(null)
  useEffect(() => { setRequest(null) }, [scope])

  const show = useCallback((event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, keyboard: boolean): void => {
    if (!active || event.defaultPrevented) return
    const link = conversationFileLink(event.target, context.sessionId, getExpectedEngine().baseUrl)
    if (!link || (link.target.kind !== 'file' && link.target.kind !== 'artifact')) return
    // A nested child transcript owns its own session, never the parent's menu.
    if (link.anchor.closest('.work-message') !== event.currentTarget) return
    event.preventDefault()
    event.stopPropagation()
    const bounds = link.anchor.getBoundingClientRect()
    const mouse = event as MouseEvent<HTMLElement>
    setRequest({ id: ++sequence.current, scope, anchor: link.anchor, path: link.target.path,
      line: link.line, column: link.column,
      x: keyboard ? bounds.left : mouse.clientX, y: keyboard ? bounds.bottom : mouse.clientY })
  }, [active, context.sessionId, scope])
  const onContextMenu = useCallback((event: MouseEvent<HTMLElement>): void => show(event, event.detail === 0 && event.clientX === 0 && event.clientY === 0), [show])
  const onKeyDown = useCallback((event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) show(event, true)
  }, [show])
  const assertCurrent = (captured: FileMenuRequest): void => {
    if (scopeRef.current !== captured.scope || source !== getEngineSource() || !captured.anchor.isConnected)
      throw new Error(t('conversation.core.fileMenu.linkChanged'))
  }
  return {
    onContextMenu, onKeyDown,
    menu: request?.scope === scope && active ? <FileLinkMenu key={request.id} request={request} context={context}
      assertCurrent={() => assertCurrent(request)} openFile={openFile} onClose={() => setRequest(current => current?.id === request.id ? null : current)} /> : null
  }
}

function FileLinkMenu({ request, context, assertCurrent, openFile, onClose }: {
  request: FileMenuRequest
  context: ChatFileContext
  assertCurrent: () => void
  openFile: (path: string) => void
  onClose: () => void
}) {
  const t = useT()
  const remote = isRemoteEngine()
  const [catalog, setCatalog] = useState<{ apps?: OpenWithApp[]; error?: string }>({})
  const detecting = useRef(false)
  const busy = useRef(false)
  const run = (action: () => Promise<void> | void): void => {
    if (busy.current) return
    busy.current = true
    void (async () => { assertCurrent(); await action() })().catch((error: unknown) => {
      toast.error(ipcErrorMessage(error) || t('conversation.core.fileMenu.opFailed'))
    }).finally(() => { busy.current = false })
  }
  const resolve = async () => {
    assertCurrent()
    const resolved = await resolveSessionFilePath(context.sessionId, request.path, context.workspaceRoot)
    assertCurrent()
    assertSessionFileTarget(resolved.target)
    return resolved
  }
  const localAction = async (app?: OpenWithAppId): Promise<void> => {
    if (isRemoteEngine()) throw new Error(t('conversation.core.fileMenu.remoteCannotOpenLocal'))
    assertCurrent()
    let resolved
    try {
      resolved = await resolveExistingSessionFilePath(context.sessionId, request.path, context.workspaceRoot)
    } catch {
      // If the file was deleted/moved, resolve its nominal path so main process can fall back to the parent directory.
      resolved = await resolveSessionFilePath(context.sessionId, request.path, context.workspaceRoot)
    }
    assertCurrent()
    assertSessionFileTarget(resolved.target)
    if (!app) {
      await revealFile(resolved.path)
      return
    }
    await window.aether.fs.allowRoot(resolved.root)
    assertCurrent()
    assertSessionFileTarget(resolved.target)
    if (isRemoteEngine()) throw new Error(t('conversation.core.fileMenu.workspaceConnectionChanged'))
    const options = request.line ? { line: request.line, ...(request.column ? { column: request.column } : {}) } : undefined
    await window.aether.system.openWith(resolved.path, app, options)
    recordLastOpenWithApp(app)
  }
  const loadApps = (): void => {
    if (remote || detecting.current || catalog.apps) return
    detecting.current = true
    void window.aether.system.getOpenWithApps().then(apps => {
      assertCurrent()
      setCatalog({ apps: apps.filter(app => app.available && app.id !== 'file-explorer' && supportedApps.has(app.id)) })
    }).catch((error: unknown) => setCatalog({ error: error instanceof Error ? error.message : t('conversation.core.fileMenu.detectAppsFailed') }))
      .finally(() => { detecting.current = false })
  }
  const { apps: sortedApps, lastUsedId } = sortOpenWithApps(catalog.apps ?? [], getLastOpenWithApp())
  const applications: ContextMenuItem[] = sortedApps.map((app, index) => ({
    id: `open-with-${app.id}`,
    label: app.label,
    hint: app.id === lastUsedId ? t('conversation.core.fileMenu.lastUsed') : undefined,
    separatorBefore: index > 0 && app.id !== lastUsedId && sortedApps[index - 1]?.category !== app.category && sortedApps[index - 1]?.id !== lastUsedId,
    onSelect: () => run(() => localAction(app.id))
  }))
  const items: ContextMenuItem[] = [
    { id: 'open-file', label: t('conversation.core.fileMenu.openFile'), icon: <Icon name="file" size={14} />, onSelect: () => run(() => openFile(request.path)) },
    { id: 'open-with', label: t('conversation.core.fileMenu.openWith'), icon: <Icon name="open-in-new" size={14} />, disabled: remote,
      title: remote ? t('conversation.core.fileMenu.remoteCannotOpenLocalTitle') : undefined, onSelect: () => {}, onOpen: loadApps,
      children: applications.length ? applications : [{ id: 'open-with-empty', disabled: true,
        label: catalog.error ? t('conversation.core.fileMenu.detectAppsFailed') : catalog.apps ? t('conversation.core.fileMenu.noAppsFound') : t('conversation.core.fileMenu.detectingApps'), title: catalog.error, onSelect: () => {} }] },
    { id: 'save-file', label: t('conversation.core.fileMenu.saveAs'), icon: <Icon name="download" size={14} />, onSelect: () => run(async () => {
      await resolve()
      const result = await saveSessionFile(context.sessionId, request.path, context.workspaceRoot)
      if (result.saved) toast.success(t('conversation.core.fileMenu.fileSaved'))
    }) },
    { id: 'copy-file-path', label: t('conversation.core.fileMenu.copyPath'), icon: <Icon name="copy" size={14} />, separatorBefore: true,
      onSelect: () => run(async () => { const resolved = await resolve(); await copyFilePaths([resolved.path]) }) },
    { id: 'copy-file-content', label: t('conversation.core.fileMenu.copyContent'), icon: <Icon name="content-copy" size={14} />, onSelect: () => run(async () => {
      const file = await readSessionFile(context.sessionId, request.path, context.workspaceRoot)
      assertCurrent()
      if (file.isBinary) throw new Error(t('conversation.core.fileMenu.binaryCannotCopy'))
      if (file.truncated || file.tooLarge) throw new Error(t('conversation.core.fileMenu.tooLargeSaveAs'))
      await writeClipboardText(file.content)
      toast.success(t('conversation.core.fileMenu.contentCopied'))
    }) },
    { id: 'reveal-file', label: t('conversation.core.fileMenu.revealInExplorer'), icon: <Icon name="folder-outline" size={14} />, separatorBefore: true,
      disabled: remote, title: remote ? t('conversation.core.fileMenu.remoteCannotReveal') : undefined, onSelect: () => run(() => localAction()) }
  ]
  return <ContextMenu x={request.x} y={request.y} anchor={request.anchor} closeOnAnchorPointerDown items={items} onClose={onClose} />
}
