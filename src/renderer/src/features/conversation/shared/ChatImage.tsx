import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { useApp } from '@renderer/core/app-context'
import { assertEngineSource, getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { readWorkspaceImageFile } from '@renderer/core/workspace/fs-client'
import { ImagePlaceholder, PreviewImage } from '@renderer/ui/ImagePlaceholder'
import { ImageViewerDialog } from './ImageViewerDialog'
import { inlinePngSize } from './tool-image'
import { classifyChatImage, chatImageFileBlob } from './chat-image-source'
import { useAttachmentImageThumbnail } from './AttachmentChip'
import { observeAttachmentThumbnailPriority } from './attachment-thumbnail-store'
import type { ChatFileContext } from './chat-link'
import type { ThumbnailPriority } from '@renderer/features/artifacts/thumbnail-priority-queue'
import './chat-image.css'

const THUMBNAIL_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp)$/i

/** A reply image keeps the same session and engine as the text around it.
 * Only the session file API may resolve model-supplied paths; never fall back
 * to the active editor or the unrestricted external-file picker. */
export function ChatImage({ href, alt, title, context, fallback }: {
  href: string; alt: string; title?: string | null; context?: ChatFileContext; fallback?: JSX.Element
}): JSX.Element {
  const t = useT()
  const { engine } = useApp()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [ownerSource] = useState(getEngineSource)
  const sessionId = context?.sessionId, workspaceRoot = context?.workspaceRoot
  const target = useMemo(() => classifyChatImage(href, sessionId, engine.snapshot.baseUrl), [href, sessionId, engine.snapshot.baseUrl])
  const useThumbnail = target.kind === 'file' && Boolean(sessionId) && THUMBNAIL_EXT_RE.test(target.path)
  const hostRef = useRef<HTMLSpanElement>(null)
  const [priority, setPriority] = useState<ThumbnailPriority | 'observing' | null>('observing')
  const [originalLoaded, setOriginalLoaded] = useState<{ request: typeof request; src?: string; error?: string }>()
  const [fullLoaded, setFullLoaded] = useState<{ request: typeof request; src?: string; error?: string }>()
  const [attempt, setAttempt] = useState(0)
  const [fullAttempt, setFullAttempt] = useState(0)
  const [failedSource, setFailedSource] = useState('')
  const [expanded, setExpanded] = useState(false)
  const label = alt.trim() || title?.trim() || t('conversation.s1.chatImage.defaultAlt')
  const current = ownerSource === source

  useEffect(() => {
    if (target.kind !== 'file' || !hostRef.current) return
    return observeAttachmentThumbnailPriority(hostRef.current, '280px', setPriority)
  }, [target.kind])

  const thumbnailFile = useMemo(() => ({
    path: target.kind === 'file' ? target.path : href,
    name: label,
    type: 'image/png',
    size: 0
  }), [target, href, label])
  const sessionFile = target.kind === 'file' && current
  const thumbnail = useAttachmentImageThumbnail(sessionFile ? workspaceRoot ?? null : null, thumbnailFile, sessionFile ? sessionId : undefined,
    useThumbnail && current ? (expanded ? 'visible' : priority) : null, { allowLegacyProjectCopy: false, inline: true })
  // The lightbox and original-only formats must also drop the previous file revision.
  const previewKey = thumbnail.previewKey
  const slot = useMemo(() => ({ target, sessionId, workspaceRoot, source }), [target, sessionId, workspaceRoot, source])
  const request = useMemo(() => ({ slot, previewKey }), [slot, previewKey])

  // Keep only the geometry when a failed or revoked preview drops its pixels.
  const [dimensions, setDimensions] = useState<{ slot: typeof slot; width: number; height: number } | undefined>(() => {
    const known = target.kind === 'data' ? inlinePngSize(target.src) : thumbnail.cachedSize
    return known && { slot, width: known.width, height: known.height }
  })

  // Non-thumbnail formats retain their original-only path; scrolling away drops
  // the URL and its element reference just like the shared thumbnail store.
  const loadOriginal = !useThumbnail && current && (expanded || priority === 'visible' || priority === 'near')
  useEffect(() => {
    if (target.kind !== 'file' || !loadOriginal) return
    let active = true
    let objectUrl: string | null = null
    void (async () => {
      try {
        assertEngineSource(ownerSource)
        if (!sessionId) throw new Error(t('conversation.s1.chatImage.missingSession'))
        const file = await readWorkspaceImageFile(sessionId, target.path, workspaceRoot)
        assertEngineSource(ownerSource)
        if (!active) return
        objectUrl = URL.createObjectURL(chatImageFileBlob(file))
        setOriginalLoaded({ request, src: objectUrl })
      } catch (error) {
        if (active) setOriginalLoaded({ request, error: error instanceof Error ? error.message : t('conversation.s1.chatImage.loadUnavailable') })
      }
    })()
    return () => {
      active = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
      setOriginalLoaded(undefined)
    }
  }, [request, target, sessionId, workspaceRoot, ownerSource, attempt, loadOriginal])

  // Load full-resolution bytes on demand only while the lightbox is open, and drop them on close.
  useEffect(() => {
    if (!expanded || !useThumbnail || target.kind !== 'file' || !current) return
    let active = true, objectUrl: string | undefined
    void (async () => {
      try {
        assertEngineSource(ownerSource)
        if (!sessionId) throw new Error(t('conversation.s1.chatImage.missingSession'))
        const file = await readWorkspaceImageFile(sessionId, target.path, workspaceRoot)
        assertEngineSource(ownerSource)
        if (!active) return
        objectUrl = URL.createObjectURL(chatImageFileBlob(file))
        setFullLoaded({ request, src: objectUrl })
      } catch (error) {
        if (active) setFullLoaded({ request, error: error instanceof Error ? error.message : t('conversation.s1.chatImage.originalLoadFailed') })
      }
    })()
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [expanded, useThumbnail, target, current, ownerSource, sessionId, workspaceRoot, request, fullAttempt])

  const result = useThumbnail
    ? { src: thumbnail.src ?? undefined, error: thumbnail.error }
    : loadOriginal && originalLoaded?.request === request ? originalLoaded : undefined
  const fullResult = expanded && current && fullLoaded?.request === request ? fullLoaded : undefined
  const src = target.kind === 'data' ? target.src : current ? result?.src : undefined
  const error = target.kind === 'unavailable' ? target.message
    : target.kind === 'file' && !current ? t('conversation.s1.chatImage.connectionChanged')
      : result?.error ?? (src && failedSource === src ? t('conversation.s1.chatImage.decodeFailed') : undefined)
  const ready = !!src && !error
  // Releasing a lease must not move the observed box across its own visibility threshold.
  const size = (useThumbnail && current ? thumbnail.cachedSize : undefined) ?? (dimensions?.slot === slot ? dimensions : undefined)
  const measuring = ready && !size
  const previewSize = size ? {
    width: target.kind === 'data' ? Math.min(size.width, 480, 320 * size.width / size.height)
      : Math.min(size.width, 720, 540 * size.width / size.height),
    aspectRatio: `${size.width} / ${size.height}`
  } : undefined
  const viewerSrc = useThumbnail ? (fullResult?.src ?? null) : (src ?? null)
  const viewerPlaceholder = useThumbnail ? (src ?? null) : null
  // Portal clicks still bubble through React ancestors. Keep preview controls
  // from activating a Markdown link that also contains surrounding text.
  const showPreview = !error && (ready || (!!size && !!priority))
  return <span ref={hostRef} className="md-image" data-sized={!!size || undefined} style={previewSize} onClick={event => { event.preventDefault(); event.stopPropagation() }}>
    {showPreview && <button type="button" className="md-image__preview" aria-label={t('conversation.s1.chatImage.zoomTitle', { label })}
      disabled={!ready || measuring} aria-busy={!ready} aria-hidden={measuring} data-measuring={measuring || undefined} data-sized={!!size || undefined}
      title={title ?? undefined} onClick={event => { event.preventDefault(); event.stopPropagation(); setExpanded(true) }}>
      <PreviewImage key={previewKey} src={src} alt={label} size={size} instant={thumbnail.instant}
        cacheKey={useThumbnail ? previewKey : undefined} data-image-quality={useThumbnail ? 'thumbnail' : undefined}
        loading={target.kind === 'file' ? 'eager' : 'lazy'} onError={() => { if (src) setFailedSource(src) }}
        onLoad={event => {
          const { naturalWidth: width, naturalHeight: height } = event.currentTarget
          // Remember dimensions locally as well: a long scroll can evict the
          // shared Blob while this message is still in the conversation window.
          if (width && height && (dimensions?.slot !== slot || width !== dimensions.width || height !== dimensions.height)) {
            setDimensions({ slot, width, height })
          }
        }} />
    </button>}
    {!error && (measuring || !showPreview) && <span className="md-image__space" role="img" aria-busy="true"
      aria-label={`${label} · ${t('conversation.s1.chatImage.loading')}`}><ImagePlaceholder /></span>}
    {error && <span className="md-image__status" role="status" aria-label={label}>
      {fallback ?? <span>{label}</span>}
      <span className="md-image__hint">{error}</span>
      {sessionFile ? <button type="button" className="md-image__retry" onClick={() => {
        if (useThumbnail) thumbnail.retry()
        else { setOriginalLoaded(undefined); setAttempt(value => value + 1) }
        setFailedSource('')
      }}>{t('conversation.s1.chatImage.reload')}</button> : null}
    </span>}
    <ImageViewerDialog
      src={viewerSrc}
      placeholderSrc={viewerPlaceholder}
      originalSize={thumbnail.originalSize}
      title={label}
      loadError={useThumbnail ? fullResult?.error : undefined}
      onRetry={useThumbnail && fullResult?.error ? () => { setFullLoaded(undefined); setFullAttempt(v => v + 1) } : undefined}
      open={expanded && ready}
      onClose={() => { setExpanded(false); setFullLoaded(undefined) }}
    />
  </span>
}
