import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { t, useT } from '@renderer/core/i18n'
import { ErrorText } from '@renderer/ui/ErrorText'
import type { FsFileContent } from '@shared/ipc'
import type { ChatAttachment } from '@renderer/core/engine/useChat'
import { getEngineSource, isEngineReady, isRemoteEngine, subscribeEngineReadiness, subscribeEngineSource } from '@renderer/core/engine/source'
import { readFile, readLocalRecoveryFile, readSessionFile, readWorkspaceImageFile, workspaceRecoveryCandidates } from '@renderer/core/workspace/fs-client'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { TextPreview } from '@renderer/core/editor/TextPreview'
import { FilePreview } from '../editor/FilePreview'
import { fileContentUrl } from '@renderer/core/workspace/file-content-bytes'
import { DocumentMenuProvider, useDocumentContextMenu } from '@renderer/core/editor/useDocumentContextMenu'
import { resolveChatPath } from '../conversation/shared/chat-file-path'
import { peekAttachmentImageThumbnail } from '../conversation/shared/AttachmentChip'
import { subscribeSessionPreview, workspaceImageRevision } from '@renderer/core/workbench/preview-request'
import { ImageViewerDialog } from '../conversation/shared/ImageViewerDialog'

/** The task owns uploaded files even when the user has not opened a project. */
export function useSessionSourceFile(source: ChatAttachment, sessionId?: string, root?: string | null, enabled = true) {
  const epoch = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const ready = useSyncExternalStore(subscribeEngineReadiness, isEngineReady)
  const revision = useSyncExternalStore(subscribeSessionPreview, () => enabled && source.type.startsWith('image/')
    ? workspaceImageRevision(epoch, sessionId, source.path, root) : 0)
  const key = JSON.stringify([epoch, ready, sessionId, root, source.path, source.type, source.sha256, enabled, revision])
  const [attempt, retry] = useState(0)
  const [state, setState] = useState<{ key: string; file?: FsFileContent; error?: string }>({ key })
  useEffect(() => {
    let active = true
    setState({ key })
    if (!enabled || (sessionId && !ready)) return () => { active = false }
    const request = source.type.startsWith('image/') ? readWorkspaceImageFile(sessionId, source.path, root, { allowLegacyProjectCopy: true })
      : sessionId ? readSessionFile(sessionId, source.path, root).catch(async (reason: unknown) => {
        if (isRemoteEngine() || !root) throw reason
        const candidates = workspaceRecoveryCandidates(source.path, root)
        for (const candidate of candidates) {
          try { return await readLocalRecoveryFile(candidate) } catch { /* try the next bounded root */ }
        }
        throw reason
      })
      : root ? readFile(resolveChatPath(source.path, root)?.filePath ?? source.path)
        : Promise.reject(new Error(t('workspace.source.noAssociatedTask')))
    void request.then(file => {
      if (active && epoch === getEngineSource()) setState({ key, file })
    }).catch((reason: unknown) => {
      if (active && epoch === getEngineSource()) setState({ key, error: reason instanceof Error ? reason.message : String(reason) })
    })
    return () => { active = false }
  }, [key, epoch, ready, sessionId, root, source.path, source.type, enabled, attempt])
  return { ...(state.key === key ? state : { key }), retry: () => retry(value => value + 1) }
}

/** Inline references and attachment cards share the full image viewing and editing surface. */
export function SessionSourceImageDialog({ source, sessionId, root, onClose, onApply, images = [], onNavigate }: {
  source: ChatAttachment
  sessionId?: string
  root: string | null
  onClose: () => void
  onApply?: (file: File) => Promise<void>
  images?: ChatAttachment[]
  onNavigate?: (source: ChatAttachment) => void
}): JSX.Element {
  const t = useT()
  const { file, error, key } = useSessionSourceFile(source, sessionId, root)
  const placeholderSrc = peekAttachmentImageThumbnail(root, source, sessionId)
  const stableAssetKey = JSON.stringify(['session-source', key])
  const image = useMemo(() => {
    if (!file?.bytes?.byteLength || file.tooLarge) return null
    const buffer = file.bytes
    const url = URL.createObjectURL(new Blob([buffer], { type: source.type || 'image/png' }))
    return { url, buffer, revoke: () => URL.revokeObjectURL(url) }
  }, [file, source.type])
  const originalReference = useMemo(() => {
    if (!image || (!source.sourceImage && !source.sourceAttachment)) return undefined
    return {
      bytes: image.buffer,
      mimeType: source.type || 'image/png',
      ...(source.sourceImage ? { source: source.sourceImage } : {}),
      ...(source.sourceAttachment ? { sourceAttachment: source.sourceAttachment } : {})
    }
  }, [image, source.sourceImage, source.sourceAttachment, source.type])
  useEffect(() => () => image?.revoke(), [image])
  const index = images.findIndex(item => item.path === source.path)
  return <ImageViewerDialog src={image?.url ?? null} placeholderSrc={placeholderSrc} title={source.name} root={root} filePath={source.path}
    immutableAssetKey={stableAssetKey}
    loadError={error || (file?.tooLarge ? t('workspace.source.imageTooLarge') : file && !image ? t('workspace.source.imageUnreadable') : undefined)}
    originalReference={originalReference}
    onClose={onClose} onApply={onApply}
    positionLabel={images.length > 1 && index >= 0 ? `${index + 1} / ${images.length}` : undefined}
    onPrevious={onNavigate && images.length > 1 ? () => { if (index > 0) onNavigate(images[index - 1]) } : undefined}
    onNext={onNavigate && images.length > 1 ? () => { if (index >= 0 && index < images.length - 1) onNavigate(images[index + 1]) } : undefined}
    canPrevious={index > 0} canNext={index >= 0 && index < images.length - 1} />
}

interface SourcePreviewProps {
  source: ChatAttachment
  sessionId?: string
  root: string | null
  onAddFile?: () => void
  onAddSelection?: (text: string) => void
}

export function SourcePreview(props: SourcePreviewProps): JSX.Element {
  return <DocumentMenuProvider value={{ identity: `${props.sessionId}:${props.source.path}`, path: props.source.path,
    root: props.root, onAddFile: props.onAddFile, onAddSelection: props.onAddSelection }}>
    <SourcePreviewContent {...props} />
  </DocumentMenuProvider>
}

function SourcePreviewContent({ source, sessionId, root }: SourcePreviewProps): JSX.Element | null {
  const t = useT()
  const imageRef = useRef<HTMLImageElement>(null)
  const { menu } = useDocumentContextMenu(imageRef)
  const { file, error, retry } = useSessionSourceFile(source, sessionId, root)
  const isImage = source.type.startsWith('image/')
  const image = useMemo(() => file && isImage ? fileContentUrl(file, source.type) : null, [file, isImage, source.type])
  useEffect(() => () => image?.revoke(), [image])
  const unavailable = error || (file?.tooLarge ? t('workspace.source.fileTooLarge') : '') || (file?.isBinary && !file.base64 && !file.bytes && !file.streamUrl ? t('workspace.source.incompleteFile') : '')
  if (unavailable) return <div className="work-sources__preview-empty" role="alert">
    <Icon name="alert-circle" size={18} />
    <ErrorText message={unavailable} fallback={t('workspace.source.readFailedFallback')} />
    <button type="button" className="work-quiet-button" onClick={retry}>{t('workspace.source.retryRead')}</button>
  </div>
  if (!file) return <div className="work-sources__preview-empty" role="status">
    <Spinner size={16} /><span>{isImage ? t('workspace.source.loadingImage') : t('workspace.source.loadingFile')}</span>
  </div>
  if (isImage) return image ? <><img ref={imageRef} tabIndex={0} className="work-sources__preview-image" src={image.url} alt={source.name} />{menu}</> : null
  if (file.isBinary && (file.base64 || file.bytes || file.streamUrl)) return <FilePreview name={source.name} path={source.path} base64={file.base64} bytes={file.bytes} src={file.streamUrl} size={file.size} />
  const text = file.truncated ? `${file.content}\n\n${t('workspace.source.truncatedSuffix')}` : file.content
  return <div className="work-sources__preview-text"><TextPreview content={text} name={source.name} /></div>
}
