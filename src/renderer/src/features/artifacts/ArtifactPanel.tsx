import { lazy, memo, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { ErrorText } from '@renderer/ui/ErrorText'
import type { SessionArtifact } from '../sessions/state'
import { captureSessionFileTarget, isCleanAbsolutePath, isOutsideWorkspaceError, isWorkspaceRecoveryPath, openInSystem, paths, readFile, readLocalRecoveryFile, readSessionFile, readSessionMediaStream, saveSessionFile, workspaceRecoveryCandidates, writeExternalFile, writeFile, type SessionFileTarget } from '@renderer/core/workspace/fs-client'
import { openFileFromChat } from '@renderer/features/conversation/shared/open-file'
import { Markdown } from '@renderer/features/conversation/shared/Markdown'
import { Icon } from '@renderer/ui/icons'
import { DismissButton, useDismissedValue } from '@renderer/ui/InlineNotice'
import { Spinner } from '@renderer/ui/ui-primitives'
import { ActionMenu, type ActionMenuItem } from '@renderer/ui/ActionMenu'
import { useExtensionMenuItems } from '../extensions'
import { toast } from '@renderer/core/toast'
import { useT } from '@renderer/core/i18n'
import { getEngineSource, isEngineReady, isRemoteEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import { getChange } from '@renderer/core/engine/client'
import { resolveChangeContent } from './deferred-change'
import { sessionArtifactExportName, sessionArtifactReadFailure, sessionArtifactReadResult, type SessionArtifactContent } from './artifact-content'
import './artifact-panel.css'
import type { FsFileContent } from '@shared/ipc'
import { hasBinaryFileSignature, hasOfficeFileSignature, streamMediaMimeFor } from '@shared/file-signature'
import { FilePreview } from '../editor/FilePreview'
import { FileGlyph } from '../explorer/FileGlyph'
import { PreviewActions, PreviewHeaderTargets } from '../documents/preview-controls'
import { isMarkdownFile } from '../workspace/workspace-menu-contract'
import { registerWorkspacePreviewRefresh } from '../workspace/workspace-menu'
import type { Mention } from '../conversation/shared/mention-context'
import type { TextPreviewReveal } from '@renderer/core/editor/TextPreview'
import { invalidateSessionFileReadCachePaths, readSessionFileCached } from '../workspace/file-read-cache'
import { subscribeSessionPreview, sessionPreviewRevision } from '@renderer/core/workbench/preview-request'
import { observePreviewSelection } from '@renderer/features/documents/document-selection'
import { runHtmlFile } from '../editor/run-html'
import { browserAction } from '../browser/browser-store'
import { DocumentMenuProvider, useDocumentContextMenu, type DocumentMenuOptions } from '@renderer/core/editor/useDocumentContextMenu'

const CodePreview = lazy(() =>
  import('../workspace/CodePreview').then(m => ({ default: m.CodePreview }))
)

export interface ArtifactPanelProps {
  artifact: SessionArtifact | null
  workspaceRoot?: string | null
  sessionId?: string
  fileTarget?: SessionFileTarget
  pickedFileToken?: string
  onAddToConversation?: (artifact: SessionArtifact, selection?: string, selectionCoverage?: SessionArtifactContent['coverage'], reference?: Mention) => void
  onOpenFile?: (artifact: SessionArtifact) => void
  openFileLabel?: string
  onShowHistory?: () => void
  artifacts?: SessionArtifact[]
  onSelect?: (id: string) => void
  inResourceTab?: boolean
  showGitChanges?: boolean
  /** Retained Work previews stay mounted but stop background interaction work. */
  active?: boolean
  reveal?: TextPreviewReveal
  /** Browser-owned file supplied by a desktop drop. */
  externalFile?: File
  /** Local path from the bounded historical artifact recovery flow. */
  externalPath?: string
}

async function readArtifactFile(
  path: string,
  sessionId: string | undefined,
  workspaceRoot: string | null | undefined
): Promise<FsFileContent> {
  if (sessionId) {
    try { return await readSessionFile(sessionId, path, workspaceRoot) } catch (error) {
      // A local Work task may have been admitted with a project root that the
      // engine's authenticated workspace binder does not know yet (for
      // example a restored campaign root).  The root comes from the user's
      // task selection, so a read-only bounded fallback keeps previews usable
      // without turning a model-supplied path into an arbitrary disk read.
      if (!isRemoteEngine() && isWorkspaceRecoveryPath(path, workspaceRoot)) {
        try { return await readLocalRecoveryFile(path) } catch { /* retain the session error below */ }
      }
      throw error
    }
  }
  return readFile(path)
}

function externalArtifactCandidates(filePath: string, workspaceRoot?: string | null): string[] {
  return workspaceRecoveryCandidates(filePath, workspaceRoot)
}

/** Dragged-in images, audio and video stream from the browser File handle; other formats must fit in memory for parsing. */
const MAX_EXTERNAL_BYTES = 64 * 1024 * 1024
const MAX_EXTERNAL_TEXT_BYTES = 4 * 1024 * 1024

function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)))
  }
  return btoa(binary)
}

const objectUrls: string[] = []

/** Dragged-in media plays straight from the browser File handle; nothing is copied or size-capped. */
function externalMediaStream(file: File): FsFileContent | null {
  const mime = streamMediaMimeFor(file.name)
  if (!mime) return null
  const url = URL.createObjectURL(file)
  objectUrls.push(url)
  if (objectUrls.length > 16) URL.revokeObjectURL(objectUrls.shift()!)
  return { path: file.name, content: '', isBinary: true, size: file.size, truncated: false, streamUrl: url }
}

async function readExternalFile(file: File): Promise<FsFileContent> {
  const streamed = externalMediaStream(file)
  if (streamed) return streamed
  if (file.size > MAX_EXTERNAL_BYTES) return {
    path: file.name, content: '', isBinary: true, size: file.size, truncated: false, tooLarge: true
  }
  const bytes = new Uint8Array(await file.arrayBuffer())
  const sample = bytes.subarray(0, Math.min(8192, bytes.length))
  const isBinary = hasBinaryFileSignature(sample)
  if (isBinary) return {
    path: file.name, content: '',
    ...(hasOfficeFileSignature(sample, file.name) ? { bytes: bytes.buffer as ArrayBuffer } : { base64: encodeBase64(bytes) }),
    isBinary: true, size: file.size, truncated: false
  }
  const truncated = bytes.length > MAX_EXTERNAL_TEXT_BYTES
  const text = new TextDecoder().decode(truncated ? bytes.subarray(0, MAX_EXTERNAL_TEXT_BYTES) : bytes)
    .replace(/^\uFEFF/, '')
  return { path: file.name, content: text, isBinary: false, size: file.size, truncated }
}

/** Work's artifact surface is deliberately session-scoped: a receipt may be stale,
 * so preview reads the workspace before falling back to the receipt content. */
export const ArtifactPanel = memo(function ArtifactPanel(props: ArtifactPanelProps): JSX.Element {
  const epoch = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const inheritedHeader = useContext(PreviewHeaderTargets)
  const [previewToolbar, setPreviewToolbar] = useState<HTMLDivElement | null>(null)
  const [previewActions, setPreviewActions] = useState<HTMLDivElement | null>(null)
  const [previewTitle, setPreviewTitle] = useState<HTMLSpanElement | null>(null)
  // Remount at an identity change so old content and selections never become
  // actionable during the first render of another task or engine connection.
  const content = <ArtifactContent key={JSON.stringify([epoch, props.sessionId, props.workspaceRoot, props.fileTarget?.key, props.pickedFileToken, props.externalPath, props.externalFile?.name, props.artifact?.id, props.artifact?.path])} {...props} epoch={epoch} />
  if (inheritedHeader !== undefined || !props.artifact) return content
  const active = props.active !== false
  // Workspace and external-file tabs need the same title-row slots as the
  // change ledger. Providing them here also covers future ArtifactPanel hosts.
  return <PreviewHeaderTargets.Provider value={{ toolbar: active ? previewToolbar : null, title: active ? previewTitle : null, actions: active ? previewActions : null }}>
    <div className="work-artifact-panel-v2__layout">
      <header className="work-artifact-panel-v2__header">
        <div className="work-artifact-panel-v2__identity"><FileGlyph name={props.artifact.name} size={16} />
          <strong title={props.artifact.path}>{props.artifact.name}</strong><span ref={setPreviewTitle} className="file-preview-page-count" />
        </div>
        <div ref={setPreviewToolbar} className="file-preview-tools" />
        <div ref={setPreviewActions} className="file-preview-actions" />
      </header>
      {content}
    </div>
  </PreviewHeaderTargets.Provider>
})

function ArtifactContent({
  artifact,
  workspaceRoot,
  sessionId,
  fileTarget,
  pickedFileToken,
  onAddToConversation,
  onOpenFile,
  openFileLabel,
  onShowHistory,
  inResourceTab = false,
  showGitChanges = inResourceTab,
  active = true,
  reveal,
  externalFile,
  externalPath,
  epoch
}: ArtifactPanelProps & { epoch: number }): JSX.Element {
  const t = useT()
  const resolvedOpenFileLabel = openFileLabel ?? t('artifacts.panel.openInNewTab')
  const [fallbackPickedToken, setFallbackPickedToken] = useState<string | null>(null)
  const fallbackPickedTokenRef = useRef<string | null>(null)
  const [boundaryActionError, setBoundaryActionError] = useState('')
  const [openingInSystem, setOpeningInSystem] = useState(false)
  const effectivePickedToken = pickedFileToken ?? fallbackPickedToken ?? undefined
  const localResource = Boolean(externalFile || externalPath || effectivePickedToken)
  const [readVersion, setReadVersion] = useState(0)
  const previousReadVersion = useRef(-1)
  const requestRevision = useSyncExternalStore(subscribeSessionPreview, () => sessionPreviewRevision(epoch, sessionId, artifact?.path, workspaceRoot))
  const previousRequestRevision = useRef(0)
  const readKey = `${artifact?.deferredReceipt ? 'deferred' : 'inline'}:${artifact?.content ?? ''}:${effectivePickedToken ?? ''}:${readVersion}:${requestRevision}`
  const [read, setRead] = useState<{ receipt: string; value: SessionArtifactContent | null; path?: string }>({ receipt: readKey, value: null })
  // ArtifactContent remounts on file/session/workspace changes. Within one file,
  // retain the last valid preview while re-reading in the background so AI writes
  // or refreshes update CodePreview in place without destroying Monaco or jumping.
  const canRetainPreview = Boolean(read.value && read.value.coverage !== 'unavailable')
  const value = artifact && !artifact.path
    ? { content: null, coverage: 'unavailable' as const, notice: t('artifacts.panel.invalidPath') }
    : read.receipt === readKey || canRetainPreview ? read.value : null
  const content = value?.content ?? null
  const loading = Boolean(artifact && !value)
  const refreshing = Boolean(artifact && value && read.receipt !== readKey)
  const error = value?.coverage === 'unavailable' && !value.isBinary ? value.notice : ''
  const outsideWorkspace = Boolean(error && isOutsideWorkspaceError(error))
  const degradeNoticeText = value && value.coverage !== 'current' && value.coverage !== 'unavailable' ? value.notice ?? null : null
  const degradeNotice = useDismissedValue(degradeNoticeText, artifact ? `${artifact.id}:${artifact.path}` : null)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const savingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [running, setRunning] = useState(false)
  const runningRef = useRef(false)
  const mounted = useRef(true)
  const [mode, setMode] = useState<'preview' | 'source'>(reveal ? 'source' : 'preview')
  const [selection, setSelection] = useState('')
  const [codeSelections, setCodeSelections] = useState<Mention[]>([])
  // Markdown renders through the same incremental, viewport-deferred pipeline
  // as chat messages; file size alone must not silently force the source view.
  const sourcePreview = content !== null && !value?.isBinary && Boolean(artifact) &&
    (mode !== 'preview' || !isMarkdownFile(artifact!.name))
  const sectionRef = useRef<HTMLElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const refreshGuardRef = useRef({ active, loading, refreshing, epoch, path: artifact?.path, deleted: artifact?.status === 'deleted' })
  refreshGuardRef.current = { active, loading, refreshing, epoch, path: artifact?.path, deleted: artifact?.status === 'deleted' }
  useEffect(() => {
    const element = sectionRef.current
    if (!element || artifact?.status === 'deleted') return
    return registerWorkspacePreviewRefresh(element, () => {
      const current = refreshGuardRef.current
      if (!current.active || current.loading || current.refreshing || !current.path || current.deleted) return
      if (current.epoch !== getEngineSource()) return
      setReadVersion(version => version + 1)
    })
  }, [artifact?.id, artifact?.path, artifact?.status])
  const documentMenu: DocumentMenuOptions = {
    identity: `${epoch}:${sessionId}:${artifact?.id}`,
    path: read.path ?? artifact?.path, root: workspaceRoot,
    active: active && !loading && !error && artifact?.status !== 'deleted',
    onAddFile: onAddToConversation ? () => {
      if (artifact && active && epoch === getEngineSource()) onAddToConversation({ ...artifact, content: null })
    } : undefined,
    onAddSelection: onAddToConversation ? text => {
      if (artifact && active && epoch === getEngineSource()) onAddToConversation({ ...artifact, content: null }, text, value?.coverage)
    } : undefined
  }
  const { menu: documentContextMenu } = useDocumentContextMenu(previewRef, documentMenu)

  useEffect(() => {
    // A search hit refers to source coordinates. Only a new request changes
    // mode, so the user can still return to the rendered preview afterwards.
    if (reveal) setMode('source')
  }, [reveal?.revision])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (savingTimerRef.current) { clearTimeout(savingTimerRef.current); savingTimerRef.current = null }
      const token = fallbackPickedTokenRef.current
      fallbackPickedTokenRef.current = null
      if (token) void window.aether.fs.releasePickedFile(token).catch(() => {})
    }
  }, [])

  useEffect(() => {
    let active = true
    if (artifact?.status === 'deleted') return () => { active = false }
    if (!artifact || !artifact.path) {
      return () => {
        active = false
      }
    }
    const readWithRetry = async (reader: () => Promise<FsFileContent>): Promise<FsFileContent> => {
      let last: unknown
      // Files can be in the middle of an async write when a resource tab is
      // opened. Retry a couple of times so a transient read race never forces
      // the user to discover and press the refresh button themselves.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          return await reader()
        } catch (reason) {
          last = reason
          if (isOutsideWorkspaceError(reason)) throw reason
          if (attempt < 2) await new Promise<void>(resolve => setTimeout(resolve, 120 * (attempt + 1)))
          if (!active) throw reason
        }
      }
      throw last ?? new Error(t('artifacts.panel.readFailed'))
    }
    const cacheKey = fileTarget ? JSON.stringify(['workspace-file', fileTarget.key, artifact.path])
      : JSON.stringify([epoch, sessionId, workspaceRoot, externalPath, externalFile?.name, externalFile?.size, externalFile?.lastModified, artifact.id, artifact.path, artifact.content])
    const refresh = (readVersion > 0 && readVersion > previousReadVersion.current) || requestRevision > previousRequestRevision.current
    previousReadVersion.current = readVersion
    previousRequestRevision.current = requestRevision
    const load = async (): Promise<FsFileContent> => {
      if (effectivePickedToken) return window.aether.fs.readPickedFile(effectivePickedToken)
      if (externalFile) return readExternalFile(externalFile)
      if (fileTarget) return readFile(artifact.path, fileTarget)
      if (externalPath) return readLocalRecoveryFile(externalPath)
      // Local audio/video never needs its bytes in the renderer: ask the main process
      // for a window-bound stream URL and let <video>/<audio> read the disk directly.
      // This removes the preview size ceiling and the base64 copy for every local file.
      if (!externalFile && !effectivePickedToken && streamMediaMimeFor(artifact.name) && (isRemoteEngine() ? sessionId : true)) {
        // The engine streams bound-workspace media itself, so the same path works for
        // local and remote engines; local files outside any binding fall back below.
        try {
          return isRemoteEngine()
            ? await readSessionMediaStream(sessionId!, artifact.path, workspaceRoot)
            : await window.aether.fs.readMediaStream(isCleanAbsolutePath(artifact.path) || !workspaceRoot ? artifact.path : paths.join(workspaceRoot, artifact.path))
        } catch { /* fall back to the session read below */ }
      }
      // Historical receipts may need recovery; an exact file selection must not change paths.
      const candidates = new Set([artifact.path, ...externalArtifactCandidates(artifact.path, workspaceRoot)])
      let last: unknown
      for (const candidate of candidates) {
        try {
          return await readArtifactFile(candidate, sessionId, workspaceRoot)
        } catch (error) { last = error }
      }
      throw last ?? new Error(t('artifacts.panel.outsideWorkspaceHint'))
    }
    const reading = effectivePickedToken ? load() : readSessionFileCached(cacheKey, fileTarget ? load : () => readWithRetry(load), refresh)
    void reading.then((result) => {
        if (active && epoch === getEngineSource()) setRead({ receipt: readKey, value: sessionArtifactReadResult(result), path: result.path })
      })
      .catch(async (reason: unknown) => {
        if (!active || epoch !== getEngineSource()) return
        let receipt = artifact.content
        if (artifact.deferredReceipt && sessionId && !fileTarget && !localResource) {
          try {
            const detail = await resolveChangeContent(sessionId, artifact.deferredReceipt, getChange)
            receipt = detail.newContent
          } catch {
            reason = new Error(t('artifacts.panel.readAndReceiptFailed'))
          }
        }
        if (active && epoch === getEngineSource()) setRead({ receipt: readKey, value: sessionArtifactReadFailure(receipt, reason) })
      })
    return () => {
      active = false
    }
  }, [artifact?.id, artifact?.path, artifact?.content, Boolean(artifact?.deferredReceipt), artifact?.status, workspaceRoot, sessionId, fileTarget, effectivePickedToken, externalFile, externalPath, readVersion, requestRevision, epoch])

  const language = useMemo(
    () => artifact?.name.split('.').pop()?.toUpperCase() ?? 'TEXT',
    [artifact?.name]
  )

  useLayoutEffect(() => {
    setCodeSelections(previous => previous.length ? [] : previous)
  }, [artifact?.id, active, content, mode, sourcePreview])

  useEffect(() => {
    setSelection('')
    return active && !sourcePreview && previewRef.current ? observePreviewSelection(previewRef.current, setSelection) : undefined
  }, [artifact?.id, active, content, mode, sourcePreview])

  const codeCallbacksRef = useRef({
    active,
    epoch,
    artifact,
    coverage: value?.coverage,
    onAddToConversation,
    sessionId,
    workspaceRoot,
    fileTarget,
    readPath: read.path,
  })
  codeCallbacksRef.current = {
    active,
    epoch,
    artifact,
    coverage: value?.coverage,
    onAddToConversation,
    sessionId,
    workspaceRoot,
    fileTarget,
    readPath: read.path,
  }
  const addCodeReference = useCallback((reference?: Mention): void => {
    const current = codeCallbacksRef.current
    if (!current.active || !current.artifact || current.epoch !== getEngineSource()) return
    const suffix = current.coverage === 'receipt' ? t('artifacts.panel.receiptSuffix') : current.coverage === 'partial' ? t('artifacts.panel.partialSuffix') : ''
    const quoted = reference && suffix ? { ...reference, displayText: `${reference.displayText}${suffix}` } : reference
    current.onAddToConversation?.({ ...current.artifact, content: null }, reference?.content, reference ? current.coverage : undefined, quoted)
  }, [])
  const saveCodeContent = useCallback(async (nextContent: string, explicitPath?: string): Promise<void> => {
    const current = codeCallbacksRef.current
    const targetPath = explicitPath ?? current.readPath ?? current.artifact?.path
    if (!targetPath) return
    if (current.sessionId && current.workspaceRoot && paths.contains(current.workspaceRoot, targetPath)) {
      const target = current.fileTarget ?? await captureSessionFileTarget(current.sessionId, current.workspaceRoot)
      if (!paths.contains(target.root, targetPath)) {
        if (isRemoteEngine() || target.expectedEngine?.mode === 'remote') throw new Error(t('artifacts.panel.saveOutsideWorkspace'))
        await writeExternalFile(targetPath, nextContent)
      } else {
        await writeFile(targetPath, nextContent, target)
      }
    } else if (!isRemoteEngine() && current.fileTarget?.expectedEngine?.mode !== 'remote' && isCleanAbsolutePath(targetPath)) {
      await writeExternalFile(targetPath, nextContent)
    } else {
      throw new Error(t('artifacts.panel.saveOutsideWorkspace'))
    }
    invalidateSessionFileReadCachePaths([targetPath], current.workspaceRoot)
    if (targetPath === (current.readPath ?? current.artifact?.path)) {
      setRead(previous => previous.value ? { ...previous, value: { ...previous.value, content: nextContent } } : previous)
    }
    toast.success(t('artifacts.panel.saved'))
  }, [])

  if (!artifact)
    return (
      <div className="work-artifact-panel-v2 work-artifact-panel-v2--empty">
        <Icon name="file" size={22} />
        <strong>{t('artifacts.panel.emptyTitle')}</strong>
        <span>{t('artifacts.panel.emptyDescription')}</span>
      </div>
    )

  if (artifact.status === 'deleted') return (
    <section className="work-artifact-panel-v2 work-artifact-panel-v2--empty" aria-label={t('artifacts.panel.deletedAria')} data-document-session={sessionId} data-document-path={artifact.path}>
      <FileGlyph name={artifact.path || artifact.name} size={22} />
      <strong>{t('artifacts.panel.deletedTitle', { name: artifact.name })}</strong>
      <span>{t('artifacts.panel.deletedDescription')}</span>
    </section>
  )

  const copy = async (): Promise<void> => {
    if (content === null || epoch !== getEngineSource()) return
    try {
      if (!navigator.clipboard) throw new Error(t('artifacts.panel.clipboardUnsupported'))
      await navigator.clipboard.writeText(content)
      if (epoch === getEngineSource()) toast.success(value?.coverage === 'partial' ? t('artifacts.panel.copiedPartial') : value?.coverage === 'receipt' ? t('artifacts.panel.copiedReceipt') : t('artifacts.panel.copiedCurrent'))
    } catch (reason: unknown) {
      toast.error(reason instanceof Error ? reason.message : String(reason))
    }
  }
  const download = async (): Promise<void> => {
    if (savingRef.current || epoch !== getEngineSource()) return
    if (value?.isBinary && sessionId && !localResource) {
      savingRef.current = true
      if (savingTimerRef.current) clearTimeout(savingTimerRef.current)
      savingTimerRef.current = setTimeout(() => {
        savingTimerRef.current = null
        if (mounted.current) setSaving(true)
      }, 150)
      try {
        const saved = await saveSessionFile(sessionId, artifact.path, workspaceRoot, fileTarget)
        if (mounted.current && epoch === getEngineSource() && saved.saved) toast.success(t('artifacts.panel.originalSaved'))
      } catch (reason: unknown) {
        if (mounted.current && epoch === getEngineSource()) toast.error(reason instanceof Error ? reason.message : String(reason))
      } finally {
        if (savingTimerRef.current) { clearTimeout(savingTimerRef.current); savingTimerRef.current = null }
        savingRef.current = false
        if (mounted.current) setSaving(false)
      }
      return
    }
    if (value?.isBinary && localResource) {
      if (value.src?.startsWith('blob:')) {
        const link = document.createElement('a')
        link.href = value.src
        link.download = artifact.name
        document.body.append(link)
        link.click()
        link.remove()
        return
      }
      if (!value.base64 && !value.bytes) return
      const bytes = value.bytes ? new Uint8Array(value.bytes.slice(0)) : Uint8Array.from(atob(value.base64!), char => char.charCodeAt(0))
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }))
      const link = document.createElement('a')
      link.href = url
      link.download = artifact.name
      document.body.append(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      return
    }
    if (content === null || epoch !== getEngineSource()) return
    const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = sessionArtifactExportName(artifact.name, value?.coverage ?? 'unavailable')
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  const addReference = (): void => {
    if (!active || epoch !== getEngineSource()) return
    if (sourcePreview && codeSelections.length) {
      for (const reference of codeSelections) addCodeReference(reference)
      return
    }
    // A whole-file reference resolves its path at the next send. Never inject
    // the receipt bytes as though they were the successfully read version.
    onAddToConversation?.({ ...artifact, content: null }, sourcePreview ? undefined : selection || undefined, !sourcePreview && selection ? value?.coverage : undefined)
  }
  // Use the file that actually satisfied the preview read, including a bounded
  // local recovery, rather than the possibly stale path in a write receipt.
  const runPath = read.path
  const runRoot = runPath && workspaceRoot && paths.contains(workspaceRoot, runPath)
    ? workspaceRoot : runPath ? paths.dirname(runPath) : undefined
  const canRun = /\.html?$/i.test(artifact.name) && !externalFile && !effectivePickedToken && !isRemoteEngine()
  const referenceLabel = t('artifacts.panel.addToConversation')
  const copyLabel = value?.coverage === 'partial' ? t('artifacts.panel.copyPartial') : value?.coverage === 'receipt' ? t('artifacts.panel.copyReceipt') : t('artifacts.panel.copy')
  const saveLabel = saving ? t('artifacts.panel.saving') : value?.isBinary ? t('artifacts.panel.saveOriginal') : value?.coverage === 'partial' ? t('artifacts.panel.savePartial') : value?.coverage === 'receipt' ? t('artifacts.panel.saveReceipt') : t('artifacts.panel.saveCopy')
  const markdownFile = isMarkdownFile(artifact.name)
  const markdownModeLabel = mode === 'preview' ? t('artifacts.panel.viewMarkdownSource') : t('artifacts.panel.previewMarkdown')
  const pluginArtifactItems = useExtensionMenuItems('artifact.actions', {
    sessionId: sessionId ?? null,
    workspacePath: workspaceRoot ?? null,
    engineReady: isEngineReady(),
    filePath: artifact.path,
    artifactName: artifact.name,
  })
  const fileActions: ActionMenuItem[] = [
    ...(!inResourceTab || onOpenFile ? [{ id: 'open', label: resolvedOpenFileLabel, icon: 'file' as const, disabled: !artifact.path,
      onSelect: () => {
        if (epoch !== getEngineSource()) return
        if (onOpenFile) onOpenFile(artifact)
        else void openFileFromChat(artifact.path, sessionId ? { sessionId, workspaceRoot: workspaceRoot ?? undefined } : undefined)
          .catch((reason: unknown) => toast.error(reason instanceof Error ? reason.message : String(reason)))
      } }] : []),
    ...(onShowHistory ? [{ id: 'history', label: t('artifacts.panel.viewChangesInArtifacts'), icon: 'clock-outline' as const, onSelect: onShowHistory }] : []),
    { id: 'refresh', label: t('artifacts.panel.refreshPreview'), icon: 'refresh', disabled: loading || refreshing || !artifact.path,
      onSelect: () => { if (epoch === getEngineSource()) setReadVersion(version => version + 1) } },
    ...(content !== null ? [{ id: 'copy', label: copyLabel, icon: 'copy' as const, separatorBefore: true, onSelect: copy }] : []),
    { id: 'save', label: saveLabel, icon: 'download', separatorBefore: content === null, onSelect: download,
      disabled: saving || (content === null && !(value?.isBinary && (localResource ? Boolean(value.base64 || value.bytes) : Boolean(sessionId)))) },
    ...pluginArtifactItems.map((entry, index) => ({
      id: `plugin:${entry.id}`,
      label: entry.label,
      icon: 'puzzle' as const,
      disabled: entry.disabled,
      separatorBefore: index === 0,
      onSelect: entry.onSelect,
    })),
  ]
  return (
    <section ref={sectionRef} className="work-artifact-panel-v2" data-artifact-preview="true" aria-label={t('artifacts.panel.previewAria')} data-document-session={sessionId} data-document-path={artifact.path} data-document-active={active ? 'true' : 'false'} data-workbench-request={requestRevision} data-file-read-status={loading || refreshing ? 'loading' : value?.coverage ?? 'unavailable'} data-resource-tab={inResourceTab ? 'true' : 'false'} data-producer-child-session={artifact.producerChildSessionId} data-producer-run={artifact.producerRunId}>
      <PreviewActions><div className="work-artifact-panel-v2__actions" role="group" aria-label={t('artifacts.panel.previewActionsAria')}>
        {canRun ? <button type="button" className="work-artifact-panel-v2__action work-artifact-panel-v2__action--primary"
          aria-label={t('artifacts.panel.runInBrowserAria')} title={t('artifacts.panel.runInBrowserTitle')}
          disabled={!active || loading || running || !runPath || !runRoot || value?.coverage !== 'current'}
          onClick={() => browserAction(async () => {
            if (runningRef.current || !runPath || !runRoot || epoch !== getEngineSource()) return
            runningRef.current = true
            setRunning(true)
            try { await runHtmlFile({ path: runPath, root: runRoot,
              sessionId: !externalPath && isEngineReady() ? sessionId : undefined }) }
            finally { runningRef.current = false; if (mounted.current) setRunning(false) }
          })}>
          {running ? <Spinner size={14} /> : <Icon name="play" size={14} />}
        </button> : null}
        {markdownFile ? <button type="button" className="work-artifact-panel-v2__action"
          aria-label={markdownModeLabel} aria-pressed={mode === 'source'} title={markdownModeLabel}
          disabled={!active} onClick={() => setMode(current => current === 'preview' ? 'source' : 'preview')}>
          <Icon name={mode === 'preview' ? 'code' : 'eye-outline'} size={15} />
        </button> : null}
        <button type="button" className="work-artifact-panel-v2__action work-artifact-panel-v2__action--primary work-artifact-panel-v2__action--reference"
          aria-label={referenceLabel} title={referenceLabel}
          onPointerDown={event => { if (selection || codeSelections.length) event.preventDefault() }}
          onClick={addReference} disabled={!active || !onAddToConversation || !artifact.path}>
          <Icon name="chat-plus" size={15} />
        </button>
        <ActionMenu label={t('artifacts.panel.fileActions')} disabled={!active} items={fileActions} />
      </div></PreviewActions>
      {degradeNotice.visible ? (
        <div className="work-artifact-panel-v2__notice" role="status">
          <Icon name="warning" size={14} />
          <span>{degradeNotice.value}</span>
          <button type="button" className="work-quiet-button" onClick={() => setReadVersion(version => version + 1)}>{t('artifacts.panel.retryRead')}</button>
          <DismissButton onDismiss={degradeNotice.dismiss} />
        </div>
      ) : null}
      <DocumentMenuProvider value={documentMenu}><div className={`work-artifact-panel-v2__content work-artifact-preview${value?.base64 || value?.bytes ? ' work-artifact-panel-v2__content--document' : ''}`} ref={previewRef} tabIndex={0}>
        {loading ? (
          <div className="work-artifact-panel-v2__loading" role="status">
            <Spinner size={16} />
            {t('artifacts.panel.loadingFile')}
          </div>
        ) : error && outsideWorkspace ? (
          <div className="work-artifact-panel-v2__error work-artifact-panel-v2__error--boundary" role="alert">
            <strong>{t('artifacts.panel.outsideWorkspaceTitle')}</strong>
            <p className="work-artifact-panel-v2__error-detail">
              {t('artifacts.panel.outsideWorkspaceDetail')}
            </p>
            <div className="work-artifact-panel-v2__error-actions">
              <button
                type="button"
                className="work-artifact-panel-v2__error-action"
                onClick={() => {
                  setBoundaryActionError('')
                  void window.aether.fs.pickFile(artifact.path).then(picked => {
                    if (!picked) return
                    if (!mounted.current || epoch !== getEngineSource()) {
                      void window.aether.fs.releasePickedFile(picked.token).catch(() => {})
                      return
                    }
                    const previous = fallbackPickedTokenRef.current
                    fallbackPickedTokenRef.current = picked.token
                    if (previous) void window.aether.fs.releasePickedFile(previous).catch(() => {})
                    setFallbackPickedToken(picked.token)
                  }).catch(reason => {
                    if (mounted.current) {
                      setBoundaryActionError(reason instanceof Error ? reason.message : t('artifacts.panel.readOnlyPreviewError'))
                    }
                  })
                }}
              >
                {t('artifacts.panel.readOnlyPreview')}
              </button>
              <button
                type="button"
                className="work-artifact-panel-v2__error-action"
                disabled={openingInSystem}
                onClick={() => {
                  setBoundaryActionError('')
                  setOpeningInSystem(true)
                  void openInSystem(artifact.path).catch(reason => {
                    if (mounted.current) {
                      setBoundaryActionError(reason instanceof Error ? reason.message : t('artifacts.panel.openInSystemError'))
                    }
                  }).finally(() => {
                    if (mounted.current) setOpeningInSystem(false)
                  })
                }}
              >
                {t('artifacts.panel.openInSystem')}
              </button>
            </div>
            {boundaryActionError ? <span className="work-artifact-panel-v2__error-feedback">{boundaryActionError}</span> : null}
          </div>
        ) : error ? (
          <div className="work-artifact-panel-v2__error" role="alert">
            <ErrorText message={error} fallback={t('artifacts.panel.readErrorFallback')} />
            <button
              type="button"
              onClick={() => {
                setReadVersion((value) => value + 1)
              }}
            >
              {t('artifacts.common.retry')}
            </button>
          </div>
        ) : value?.isBinary && (value.base64 || value.bytes || value.src) ? (
          <FilePreview name={artifact.name} path={read.path ?? artifact.path} base64={value.base64} bytes={value.bytes} src={value.src} size={value.size ?? 0} active={active} />
        ) : value?.isBinary ? (
          <div className="work-artifact-panel-v2__empty" role="status">
            {t('artifacts.panel.binaryFileNotice', { language, notice: value.notice })}
          </div>
        ) : content === null ? (
          <div className="work-artifact-panel-v2__empty">
            {t('artifacts.panel.noReceiptAvailable')}
          </div>
        ) : mode === 'preview' && isMarkdownFile(artifact.name) ? (
          <div className="work-artifact-panel-v2__markdown">
            <Markdown
              text={content}
              fileContext={sessionId && !effectivePickedToken ? {
                sessionId, workspaceRoot: workspaceRoot ?? undefined,
                documentPath: localResource ? undefined : read.path ?? artifact.path
              } : undefined}
              readOnly={Boolean(effectivePickedToken)} renderImages={!effectivePickedToken}
            />
          </div>
        ) : (
          <Suspense fallback={<div className="document-preview-loading"><Spinner size={18} /></div>}>
          <CodePreview key={sessionId ?? 'local'} content={content} name={artifact.name}
            sessionId={sessionId} workspacePath={workspaceRoot} extensionAccess={!effectivePickedToken}
            showGitChanges={showGitChanges && !localResource && value?.coverage === 'current'}
            editable={Boolean(
              active && !externalFile && !effectivePickedToken && value?.coverage === 'current' && !value.isBinary && content.length <= 512 * 1024 && (read.path ?? artifact.path) && (
                (sessionId && workspaceRoot && paths.contains(workspaceRoot, read.path ?? artifact.path)) ||
                (!isRemoteEngine() && fileTarget?.expectedEngine?.mode !== 'remote' && isCleanAbsolutePath(read.path ?? artifact.path))
              )
            )}
            onSave={saveCodeContent}
            path={effectivePickedToken ? artifact.name : read.path ?? artifact.path} origin={inResourceTab ? 'workspace' : 'artifact'} reveal={reveal} active={active}
            onSelectionChange={setCodeSelections} onAddToConversation={onAddToConversation ? addCodeReference : undefined} />
          </Suspense>
        )}
      </div></DocumentMenuProvider>
      {documentContextMenu}
    </section>
  )
}
