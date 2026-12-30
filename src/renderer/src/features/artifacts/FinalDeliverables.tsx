import { useEffect, useId, useRef, useState, useSyncExternalStore, type DragEvent, type JSX } from 'react'
import { ErrorText } from '@renderer/ui/ErrorText'
import { isGeneratedImageOutput, type FinalResult, type FinalResultItem } from '@shared/final-result'
import type { ImageBatch } from '@shared/root-run'
import { extensionOf, formatSize } from '@renderer/core/editor/preview'
import { useT } from '@renderer/core/i18n'
import { Dialog } from '@renderer/ui/Dialog'
import { ActionMenu } from '@renderer/ui/ActionMenu'
import { Icon } from '@renderer/ui/icons'
import { useExtensionContext, useExtensionMenuItems } from '../extensions'
import { Spinner } from '@renderer/ui/ui-primitives'
import { PreviewImage } from '@renderer/ui/ImagePlaceholder'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { FileGlyph } from '../explorer/FileGlyph'
import { DeliveryCaption, DeliveryGallery, DeliveryStage, DeliveryThumbnail } from './DeliveryGallery'
import { GeneratedImageGallery } from './GeneratedImage'
import { FinalResult as FinalResultPreview } from './FinalResult'
import { MediaAssetPlayer } from './MediaAssetPlayer'
import { VideoBatchFrameStage } from './MediaBatchProgress'
import { QuietRingSpinner } from './ImageBatchProgress'
import { mediaToolStateLabel, type MediaToolProgressItem } from './media-tool-progress'
import { finalResultPreviewFormat, isDeliverableCardFile, publishedMediaFormat, streamMediaDeliverableKind } from './final-result-preview-format'
import { VideoThumbnail, useVideoFrames } from './VideoThumbnail'
import type { MediaAssetRecord } from '@renderer/core/engine/media'
import { useSessionCanvas } from '../canvas/CanvasSessionProvider'
import { downloadFinalResultAsset, readFinalResultAsset, useFinalResultThumbnail } from './useFinalResultAsset'
import './final-result.css'
import { useDocumentContextMenu, type DocumentMenuOptions } from '@renderer/core/editor/useDocumentContextMenu'

export interface FinalDeliverablesProps {
  result: FinalResult
  taskResult?: boolean
  active?: boolean
  live?: boolean
  onOpenItem?: (result: FinalResult, item: FinalResultItem) => void
  positions?: Map<string, number>
  imageBatch?: ImageBatch
  imageBatchStartedAt?: number
  imageBatchReferenceAspect?: number
  videoToolItems?: readonly MediaToolProgressItem[]
  pendingVideoItems?: readonly MediaToolProgressItem[]
  videoReferenceAspect?: number
}

function toStreamMediaAsset(result: FinalResult, item: FinalResultItem, kind: 'video' | 'audio'): MediaAssetRecord {
  return {
    assetId: item.mediaAssetId!,
    tenantId: '',
    sessionId: result.sessionId,
    kind,
    role: 'generated',
    name: item.name,
    mimeType: item.mimeType,
    sizeBytes: item.size,
    sha256: item.sha256,
    ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
    ...(item.width !== undefined ? { width: item.width } : {}),
    ...(item.height !== undefined ? { height: item.height } : {}),
    ...(item.mediaJobId ? { sourceJobId: item.mediaJobId } : {}),
    createdAt: result.publishedAt
  }
}

function mediaThumbnailKey(source: number, item: FinalResultItem): string {
  return JSON.stringify([source, item.mediaAssetId, item.sha256])
}

type StreamGallerySlot =
  | { kind: 'done'; key: string; index: number; item: FinalResultItem; doneOffset: number }
  | { kind: 'pending'; key: string; index: number; pending: MediaToolProgressItem }

function StreamMediaGallery({
  result,
  items,
  active,
  positions,
  videoToolItems,
  pendingVideoItems,
  videoReferenceAspect
}: {
  result: FinalResult
  items: FinalResultItem[]
  active: boolean
  positions?: Map<string, number>
  videoToolItems?: readonly MediaToolProgressItem[]
  pendingVideoItems?: readonly MediaToolProgressItem[]
  videoReferenceAspect?: number
}): JSX.Element | null {
  const t = useT()
  const canvas = useSessionCanvas()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const localPositions = useRef(new Map<string, number>()).current
  const [selectedKey, setSelectedKey] = useState<string>()
  const pending = pendingVideoItems ?? []
  const slots: StreamGallerySlot[] = [
    ...items.map((candidate, offset) => ({
      kind: 'done' as const,
      key: `done:${candidate.assetId}`,
      index: offset + 1,
      item: candidate,
      doneOffset: offset
    })),
    ...pending.map((entry, offset) => ({
      kind: 'pending' as const,
      key: `pending:${entry.id}`,
      index: items.length + offset + 1,
      pending: entry
    }))
  ]
  const defaultSlot = [...slots].reverse().find(slot => slot.kind === 'done') ?? slots[slots.length - 1]
  const explicitIndex = slots.findIndex(slot => slot.key === selectedKey)
  const index = explicitIndex === -1 ? slots.findIndex(slot => slot.key === defaultSlot?.key) : explicitIndex
  const selected = slots[index]
  const doneItem = selected?.kind === 'done' ? selected.item : undefined
  const key = doneItem ? mediaThumbnailKey(source, doneItem) : ''
  const { frames, capture, remember } = useVideoFrames(source, result.sessionId, items, doneItem)
  if (!selected) return null
  const totalCount = slots.length
  const select = (next: number): void => {
    const target = slots[next]
    setSelectedKey(target && target.key !== defaultSlot?.key ? target.key : undefined)
  }
  const activeVideoSummaryItems = videoToolItems?.length ? videoToolItems : pending
  return <>
    <DeliveryGallery count={totalCount} selectedIndex={index} active={active} label={t('artifacts.delivery.streamMediaThumbnailsAria')} onSelect={select}
      thumbnails={totalCount > 1 && slots.map((slot, offset) => {
        if (slot.kind === 'done') {
          const candidate = slot.item
          const frame = frames.get(candidate.assetId)
          return <DeliveryThumbnail key={slot.key} index={slot.index} label={t('artifacts.delivery.viewItemThumbAria', { index: slot.index, name: candidate.name })}
            name={candidate.name} selected={index === offset} disabled={!active} onSelect={() => select(offset)}>
            {frame ? <img src={frame} alt="" decoding="async" draggable={false} />
              : streamMediaDeliverableKind(candidate) === 'audio' ? <Icon name="music" size={20} />
                : <VideoThumbnail source={source} sessionId={result.sessionId} item={candidate} active={active && index !== offset} remember={remember} />}
          </DeliveryThumbnail>
        }
        const stateLabel = mediaToolStateLabel(slot.pending.state)
        return <DeliveryThumbnail key={slot.key} index={slot.index}
          label={t('artifacts.media.viewVideoSegmentAria', { index: slot.index, state: stateLabel })}
          name={t('artifacts.media.videoSegmentTitle', { index: slot.index, state: stateLabel })}
          selected={index === offset} disabled={!active} onSelect={() => select(offset)}>
          {slot.pending.state === 'running'
            ? <QuietRingSpinner size={15} />
            : <span className="work-image-batch__slot-label">{stateLabel}</span>}
        </DeliveryThumbnail>
      })}>
      {selected.kind === 'done' ? (() => {
        const item = selected.item
        const kind = streamMediaDeliverableKind(item)!
        return <figure className="work-delivery-gallery__figure work-final-deliverables__media" data-final-result-item={item.id}>
          <DeliveryStage>
            <MediaAssetPlayer key={key} className="work-delivery-gallery__player" sessionId={result.sessionId} asset={toStreamMediaAsset(result, item, kind)}
              active={active} positions={positions ?? localPositions} presentation="conversation"
              onVideoFrame={active && items.length > 1 && kind === 'video' && !frames.has(item.assetId) ? capture : undefined} />
          </DeliveryStage>
          <DeliveryCaption title={item.path} canvasAction={canvas?.sessionId === result.sessionId ? {
            label: t('artifacts.delivery.viewInCanvasNamed', { name: item.name }), title: t('artifacts.delivery.locateMediaInCanvasTitle'),
            disabled: !active, onClick: () => canvas.revealMedia(result, item)
          } : undefined}>
            <span>{t('artifacts.delivery.originalFileTag', { format: extensionOf(finalResultPreviewFormat(item)).toUpperCase() })}</span>
            {totalCount > 1 && <span aria-label={t('artifacts.delivery.itemPositionAria', { index: selected.index, total: totalCount })}>{selected.index} / {totalCount}</span>}
            <span title={t('artifacts.delivery.originalFileSizeTitle', { bytes: item.size.toLocaleString() })}>{formatSize(item.size)}</span>
          </DeliveryCaption>
        </figure>
      })() : (
        <figure className="work-delivery-gallery__figure work-final-deliverables__media" data-video-segment-index={selected.index}>
          <DeliveryStage>
            <VideoBatchFrameStage
              item={selected.pending}
              items={activeVideoSummaryItems}
              referenceAspect={videoReferenceAspect}
              fillStage
            />
          </DeliveryStage>
          <DeliveryCaption title={selected.pending.prompt}>
            <span>{selected.pending.state === 'running' ? t('artifacts.media.generating') : mediaToolStateLabel(selected.pending.state)}</span>
            {totalCount > 1 && <span aria-label={t('artifacts.media.videoSegmentPositionAria', { index: selected.index, total: totalCount })}>{selected.index} / {totalCount}</span>}
          </DeliveryCaption>
        </figure>
      )}
    </DeliveryGallery>
    {pending.length > 0 ? (
      <span className="sr-only" role="status" aria-live="polite" aria-label={t('artifacts.media.videoProgressAria')}>
        {pending.some(entry => entry.state === 'running')
          ? t('artifacts.media.videoProgressRunning', { index: pending.find(entry => entry.state === 'running')!.index, done: items.length, total: totalCount })
          : t('artifacts.media.videoProgressIncomplete', { done: items.length, total: totalCount })}
      </span>
    ) : null}
  </>
}

type MediaFilterKind = 'all' | 'image' | 'video' | 'audio'

function deliverableMediaKind(result: FinalResult, item: FinalResultItem): 'image' | 'video' | 'audio' | undefined {
  if (isGeneratedImageOutput(result, item)) return 'image'
  return streamMediaDeliverableKind(item)
}

function UnifiedImageThumb({ result, item, active }: { result: FinalResult; item: FinalResultItem; active: boolean }): JSX.Element {
  const { url } = useFinalResultThumbnail(result, item, active)
  return url ? <img src={url} alt="" decoding="async" draggable={false} /> : <Icon name="image" size={20} />
}

function UnifiedImageStage({ result, item, active, live }: { result: FinalResult; item: FinalResultItem; active: boolean; live: boolean }): JSX.Element {
  const t = useT()
  const { url, width, height, instant, previewKey, error, retry } = useFinalResultThumbnail(result, item, active)
  const [failed, setFailed] = useState<string>()
  if (error || (url && url === failed)) return <div className="work-final-deliverable__placeholder" role="status"><span>{t('artifacts.delivery.imageLoadFailed')}</span>
    <button type="button" onClick={() => { setFailed(undefined); retry() }}>{t('artifacts.common.retry')}</button></div>
  const w = width ?? item.width, h = height ?? item.height
  return <PreviewImage className="work-delivery-gallery__image" src={url} alt={item.name} draggable={false}
    size={w && h ? { width: w, height: h } : undefined} instant={instant} cacheKey={previewKey} publishing={live} quiet={!active} onError={() => setFailed(url)} />
}

function UnifiedMediaGallery({ result, items, active, positions, live }: { result: FinalResult; items: FinalResultItem[]; active: boolean; positions?: Map<string, number>; live: boolean }): JSX.Element | null {
  const t = useT()
  const canvas = useSessionCanvas()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const localPositions = useRef(new Map<string, number>()).current
  const [filter, setFilter] = useState<MediaFilterKind>('all')
  const [selectedId, setSelectedId] = useState<string>()
  const counts = { image: 0, video: 0, audio: 0 }
  for (const item of items) {
    const k = deliverableMediaKind(result, item)
    if (k) counts[k]++
  }
  const visible = filter === 'all' ? items : items.filter(item => deliverableMediaKind(result, item) === filter)
  const explicitIndex = visible.findIndex(candidate => candidate.assetId === selectedId)
  const index = explicitIndex === -1 ? visible.length - 1 : explicitIndex
  const item = visible[index]
  const key = item ? mediaThumbnailKey(source, item) : ''
  const { frames, capture, remember } = useVideoFrames(source, result.sessionId, items, item)
  if (!item) return null
  const kind = deliverableMediaKind(result, item)!
  const select = (next: number): void => setSelectedId(next === visible.length - 1 ? undefined : visible[next].assetId)
  const filters: Array<{ id: MediaFilterKind; label: string }> = [
    { id: 'all', label: t('artifacts.delivery.filterAll', { count: items.length }) },
    ...(counts.image > 0 ? [{ id: 'image' as const, label: t('artifacts.delivery.filterImage', { count: counts.image }) }] : []),
    ...(counts.video > 0 ? [{ id: 'video' as const, label: t('artifacts.delivery.filterVideo', { count: counts.video }) }] : []),
    ...(counts.audio > 0 ? [{ id: 'audio' as const, label: t('artifacts.delivery.filterAudio', { count: counts.audio }) }] : [])
  ]
  return <div className="work-media-unified">
    <div className="work-media-filter" role="tablist" aria-label={t('artifacts.delivery.mediaFilterAria')}>
      {filters.map(entry => (
        <button key={entry.id} type="button" role="tab" aria-selected={filter === entry.id}
          className={`work-media-filter__btn${filter === entry.id ? ' work-media-filter__btn--active' : ''}`}
          onClick={() => { setFilter(entry.id); setSelectedId(undefined) }}>
          {entry.label}
        </button>
      ))}
    </div>
    <DeliveryGallery count={visible.length} selectedIndex={index} active={active} label={t('artifacts.delivery.unifiedMediaThumbnailsAria')} onSelect={select}
      thumbnails={visible.length > 1 && visible.map((candidate, offset) => {
        const candidateKind = deliverableMediaKind(result, candidate)
        const frame = frames.get(candidate.assetId)
        return <DeliveryThumbnail key={candidate.assetId} index={offset + 1} label={t('artifacts.delivery.viewItemThumbAria', { index: offset + 1, name: candidate.name })}
          name={candidate.name} selected={index === offset} disabled={!active} onSelect={() => select(offset)}>
          {candidateKind === 'image' ? <UnifiedImageThumb result={result} item={candidate} active={active} />
            : frame ? <img src={frame} alt="" decoding="async" draggable={false} />
              : streamMediaDeliverableKind(candidate) === 'audio' ? <Icon name="music" size={20} />
            : <VideoThumbnail source={source} sessionId={result.sessionId} item={candidate} active={active && index !== offset} remember={remember} />}
        </DeliveryThumbnail>
      })}>
      <figure className="work-delivery-gallery__figure work-final-deliverables__media" data-final-result-item={item.id}>
        <DeliveryStage>
          {kind === 'image' ? <UnifiedImageStage key={item.assetId} result={result} item={item} active={active} live={live} />
            : <MediaAssetPlayer key={key} className="work-delivery-gallery__player" sessionId={result.sessionId} asset={toStreamMediaAsset(result, item, kind)}
              active={active} positions={positions ?? localPositions} presentation="conversation"
              onVideoFrame={active && visible.length > 1 && kind === 'video' && !frames.has(item.assetId) ? capture : undefined} />}
        </DeliveryStage>
        <DeliveryCaption title={item.path} canvasAction={canvas?.sessionId === result.sessionId ? {
          label: t('artifacts.delivery.viewInCanvasNamed', { name: item.name }), title: t('artifacts.delivery.locateMediaInCanvasTitle'),
          disabled: !active, onClick: () => canvas.revealMedia(result, item)
        } : undefined}>
          <span>{t(kind === 'image' ? 'artifacts.delivery.originalImageTag' : 'artifacts.delivery.originalFileTag', { format: extensionOf(finalResultPreviewFormat(item)).toUpperCase() })}</span>
          {visible.length > 1 && <span aria-label={t('artifacts.delivery.itemPositionAria', { index: index + 1, total: visible.length })}>{index + 1} / {visible.length}</span>}
          <span title={t('artifacts.delivery.originalFileSizeTitle', { bytes: item.size.toLocaleString() })}>{formatSize(item.size)}</span>
        </DeliveryCaption>
      </figure>
    </DeliveryGallery>
  </div>
}

export function FinalDeliverables({
  result,
  taskResult = false,
  active = true,
  live = false,
  onOpenItem,
  positions,
  imageBatch,
  imageBatchStartedAt,
  imageBatchReferenceAspect,
  videoToolItems,
  pendingVideoItems,
  videoReferenceAspect
}: FinalDeliverablesProps): JSX.Element | null {
  const t = useT()
  const images = result.items.filter(item => isGeneratedImageOutput(result, item))
  const streamMedia = result.items.filter(item => !isGeneratedImageOutput(result, item) && Boolean(streamMediaDeliverableKind(item)))
  const files = result.items.filter(item => !isGeneratedImageOutput(result, item) && !streamMediaDeliverableKind(item) && isDeliverableCardFile(item))
  if (!images.length && !streamMedia.length && !files.length) return null
  const mediaItems = result.items.filter(item => Boolean(deliverableMediaKind(result, item)))
  const mediaKinds = new Set(mediaItems.map(item => deliverableMediaKind(result, item)))
  const useUnifiedMedia = mediaKinds.size >= 2
  return <section className="work-final-deliverables" aria-label={t('artifacts.delivery.sectionAria')} data-final-result-session={result.sessionId} data-final-result-run={result.runId} data-live-media={live && (images.length > 0 || streamMedia.length > 0) ? [...images, ...streamMedia].map(item => item.assetId).join(' ') : undefined}>
    <div className="work-final-deliverables__grid">
      {useUnifiedMedia ? <UnifiedMediaGallery key={JSON.stringify([result.sessionId, result.runId, 'unified'])}
        result={result} items={mediaItems} active={active} positions={positions} live={live} /> : <>
        {images.length ? <GeneratedImageGallery key={JSON.stringify([result.sessionId, result.runId])}
          result={result} items={images} active={active} live={live}
          imageBatch={imageBatch} startedAt={imageBatchStartedAt} referenceAspect={imageBatchReferenceAspect} /> : null}
        {streamMedia.length ? <StreamMediaGallery key={JSON.stringify([result.sessionId, result.runId])}
          result={result} items={streamMedia} active={active} positions={positions}
          videoToolItems={videoToolItems} pendingVideoItems={pendingVideoItems} videoReferenceAspect={videoReferenceAspect} /> : null}
      </>}
      {files.map(item => <FinalDeliverable key={JSON.stringify([result.sessionId, result.runId, item.id, item.assetId])}
        result={result} item={item} active={active} taskResult={taskResult} onOpenItem={onOpenItem} />)}
    </div>
  </section>
}

function FinalDeliverable({ result, item, active, taskResult, onOpenItem }: { result: FinalResult; item: FinalResultItem; active: boolean; taskResult: boolean; onOpenItem?: FinalDeliverablesProps['onOpenItem'] }): JSX.Element {
  const t = useT()
  const image = item.kind === 'image'
  const canvas = useSessionCanvas()
  const cardRef = useRef<HTMLElement>(null)
  const [inView, setInView] = useState(false)
  useEffect(() => {
    if (!active || !image || !cardRef.current) return
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting), { rootMargin: '240px' })
    observer.observe(cardRef.current)
    return () => observer.disconnect()
  }, [active, image])
  const { url: src, width, height, error, loading, retry, current, source } = useFinalResultThumbnail(result, item, active && image && inView)
  const [failedSource, setFailedSource] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [actionError, setActionError] = useState('')
  const infoRef = useRef<HTMLDivElement>(null)
  const metadataId = useId()
  const format = extensionOf(finalResultPreviewFormat(item)).toUpperCase()
  const dimensions = width && height && failedSource !== src ? `${width} × ${height}` : ''
  const failure = (image ? error : '') || actionError || (src && failedSource === src ? t('artifacts.delivery.imageDecodeFailed') : '')
  const metadata = `${format === 'BIN' ? t('artifacts.delivery.fileKind') : format} · ${formatSize(item.size)}${dimensions ? ` · ${dimensions}` : ''}${item.producerChildSessionId ? t('artifacts.delivery.childSubmittedSuffix') : ''}`
  const download = async (): Promise<void> => {
    if (!active || !current || downloading) return
    setDownloading(true); setActionError('')
    try { downloadFinalResultAsset(item, await readFinalResultAsset(result, item, source), source) }
    catch (reason) { setActionError(reason instanceof Error ? reason.message : t('artifacts.delivery.downloadFailed')) }
    finally { setDownloading(false) }
  }
  const open = (): void => { if (onOpenItem) onOpenItem(result, item); else setExpanded(true) }
  const baseExtensionContext = useExtensionContext()
  const pluginArtifactItems = useExtensionMenuItems('artifact.actions', {
    ...baseExtensionContext,
    sessionId: result.sessionId || baseExtensionContext.sessionId,
    filePath: item.path,
    artifactName: item.name,
    mimeType: item.mimeType,
  })
  const documentMenu: DocumentMenuOptions = {
    identity: `${source}:${result.sessionId}:${result.runId}:${item.assetId}`, path: item.path,
    active: active && current, hasContent: false,
    getExtraItems: () => [{ id: 'download', label: t('artifacts.delivery.download'), disabled: downloading, onSelect: () => void download() }]
  }
  const { menu } = useDocumentContextMenu(infoRef, documentMenu)
  const dragOutPath = /^(?:[A-Za-z]:[\\/]|\/)/.test(item.path) ? item.path : null
  const handleNativeDragStart = dragOutPath
    ? (event: DragEvent<HTMLDivElement>): void => {
        event.preventDefault()
        void window.aether?.window?.startFileDrag?.(dragOutPath).catch(() => undefined)
      }
    : undefined
  return <article ref={cardRef} className={`work-final-deliverable${image ? ' work-final-deliverable--image' : ''}`} data-final-result-item={item.id} data-final-result-kind={item.kind} data-producer-child-session={item.producerChildSessionId} data-producer-run={item.producerRunId}>
    <div ref={infoRef} className="work-final-deliverable__info" tabIndex={active && current ? 0 : -1} role="group" aria-label={item.name} aria-describedby={metadataId} draggable={Boolean(dragOutPath)} onDragStart={handleNativeDragStart}>
        <span className={`work-final-deliverable__thumbnail${image ? ' work-final-deliverable__thumbnail--image' : ''}`} aria-hidden="true">
          {image && !failure && src ? <img src={src} alt="" decoding="async"
            onError={() => setFailedSource(src)} />
            : image && loading ? <Spinner size={18} /> : image ? <Icon name="image" size={24} /> : <FileGlyph name={finalResultPreviewFormat(item)} size={26} />}
        </span>
        <div className="work-final-deliverable__name">
          {taskResult && !failure && <span className="work-plan__result-status">{t('conversation.core.todo.status.done')}</span>}
          <strong title={item.name}>{item.name}</strong>
          {failure ? <div id={metadataId} className="work-final-deliverable__error" role="alert">
            <ErrorText message={failure} fallback={actionError ? t('artifacts.delivery.downloadFailed') : image ? t('artifacts.delivery.thumbnailUnavailable') : t('artifacts.delivery.fileUnavailable')} />
            {image && !actionError && current ? <button type="button" className="work-final-deliverable__retry" disabled={!active}
              aria-label={t('artifacts.delivery.reloadNamedAria', { name: item.name })} onClick={() => { setFailedSource(''); retry() }}>{t('artifacts.common.retry')}</button> : null}
          </div> : <span id={metadataId} title={metadata}>{metadata}</span>}
        </div>
    </div>
    <div className="work-final-deliverable__actions">
      <button type="button" className="work-final-deliverable__action" aria-label={t('artifacts.delivery.previewNamedAria', { name: item.name })} aria-describedby={metadataId}
        disabled={!active || !current} onClick={open}>{t('artifacts.delivery.preview')}</button>
      <button type="button" className="work-final-deliverable__action work-final-deliverable__download" aria-label={t('artifacts.delivery.downloadNamedAria', { name: item.name })}
        aria-busy={downloading} disabled={!active || !current || downloading} onClick={() => void download()}>
        {downloading ? <Spinner size={12} /> : null}{t('artifacts.delivery.download')}
      </button>
      {publishedMediaFormat(item) && canvas?.sessionId === result.sessionId ? <button type="button"
        className="work-final-deliverable__action" aria-label={t('artifacts.delivery.viewInCanvasNamed', { name: item.name })} title={t('artifacts.delivery.viewInCanvas')}
        disabled={!active || !current} onClick={() => canvas.revealMedia(result, item)}>{t('artifacts.delivery.canvasShort')}</button> : null}
      {pluginArtifactItems.length ? <ActionMenu label={t('artifacts.delivery.pluginActionsAria', { name: item.name })} disabled={!active || !current}
        items={pluginArtifactItems.map(entry => ({ id: entry.id, label: entry.label, icon: 'puzzle' as const, disabled: entry.disabled, onSelect: entry.onSelect }))} /> : null}
    </div>
    <Dialog title={item.name} width={960} className="modal--final-result-file"
      open={expanded && active && current} onClose={() => setExpanded(false)}>
      <FinalResultPreview result={result} itemId={item.id} active={expanded && active} />
    </Dialog>
    {menu}
  </article>
}
