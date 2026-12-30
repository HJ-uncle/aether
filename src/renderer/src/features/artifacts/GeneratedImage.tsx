import { useEffect, useLayoutEffect, useRef, useState, type JSX, type RefObject } from 'react'
import { ErrorText } from '@renderer/ui/ErrorText'
import type { FinalResult, FinalResultItem } from '@shared/final-result'
import type { ImageBatch, ImageBatchFrame } from '@shared/root-run'
import { formatSize } from '@renderer/core/editor/preview'
import { useT } from '@renderer/core/i18n'
import { CanvasImageViewer } from '../canvas/CanvasImageViewer'
import { useSessionCanvas } from '../canvas/CanvasSessionProvider'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { ImageViewerDialog } from '../conversation/shared/ImageViewerDialog'
import { formatElapsedDuration } from '../conversation/shared/usage'
import { DeliveryCaption, DeliveryGallery, DeliveryStage, DeliveryThumbnail } from './DeliveryGallery'
import { ImageBatchFrameStage, QuietRingSpinner, imageFrameStateLabel, summarizeImageBatch } from './ImageBatchProgress'
import { MAX_INLINE_ORIGINAL_BYTES, acquireCachedThumbnail, useFinalAssetUrl, useFinalResultAsset, useFinalResultThumbnail, useProgressiveOriginalUrl } from './useFinalResultAsset'

type Size = { width: number; height: number }
interface Props { result: FinalResult; item: FinalResultItem; active: boolean; deliveryItems?: FinalResultItem[] }

function useImageInView(target: RefObject<HTMLElement | null>, active: boolean, rootMargin = '0px'): boolean {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!active || !target.current) return
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { rootMargin })
    observer.observe(target.current)
    return () => observer.disconnect()
  }, [active, rootMargin, target])
  return active && visible
}

type GallerySlot =
  | { kind: 'done'; key: string; index: number; item: FinalResultItem; doneOffset: number }
  | { kind: 'pending'; key: string; index: number; frame: ImageBatchFrame }

export function GeneratedImageGallery({
  result,
  items,
  active,
  imageBatch,
  startedAt,
  referenceAspect
}: {
  result: FinalResult
  items: FinalResultItem[]
  active: boolean
  imageBatch?: ImageBatch
  startedAt?: number
  referenceAspect?: number
}): JSX.Element | null {
  const t = useT()
  const [selectedKey, setSelectedKey] = useState<string>()
  const pendingFrames = imageBatch
    ? imageBatch.frames.filter(frame => {
        if (frame.state !== 'running' && frame.state !== 'queued') return false
        return !items.some(item => item.imageFrame?.index === frame.index)
      })
    : []
  const slots: GallerySlot[] = [
    ...items.map((item, offset) => ({
      kind: 'done' as const,
      key: `done:${item.assetId}`,
      index: item.imageFrame?.index ?? offset + 1,
      item,
      doneOffset: offset
    })),
    ...pendingFrames.map(frame => ({
      kind: 'pending' as const,
      key: `pending:${frame.index}`,
      index: frame.index,
      frame
    }))
  ].sort((a, b) => a.index - b.index)

  const defaultSlot = [...slots].reverse().find(slot => slot.kind === 'done') ?? slots[slots.length - 1]
  const selectedIndex = slots.findIndex(slot => slot.key === selectedKey)
  const slotIndex = selectedIndex < 0 ? slots.findIndex(slot => slot.key === defaultSlot?.key) : selectedIndex
  const selected = slots[slotIndex]
  if (!selected) return null
  const select = (next: number): void => {
    const target = slots[next]
    if (target) setSelectedKey(target.key)
  }
  const hasPending = pendingFrames.length > 0 && Boolean(imageBatch)
  const batchSummary = hasPending && imageBatch ? summarizeImageBatch(imageBatch) : undefined
  const totalCount = Math.max(slots.length, imageBatch?.frames.length ?? 0)
  return (
    <>
      <DeliveryGallery
        count={slots.length}
        selectedIndex={slotIndex}
        active={active}
        label={t('artifacts.image.batchThumbnailsAria')}
        onSelect={select}
        thumbnails={
          slots.length > 1 &&
          slots.map((slot, offset) =>
            slot.kind === 'done' ? (
              <GalleryThumbnail
                key={JSON.stringify([slot.item.assetId, slot.item.sha256])}
                result={result}
                item={slot.item}
                active={active}
                index={slot.index}
                selected={offset === slotIndex}
                onSelect={() => select(offset)}
              />
            ) : (
              <DeliveryThumbnail
                key={slot.key}
                index={slot.index}
                label={t('artifacts.image.viewFrameAria', { index: slot.index, state: imageFrameStateLabel(slot.frame.state) })}
                name={t('artifacts.image.frameTitle', { index: slot.index, state: imageFrameStateLabel(slot.frame.state) })}
                selected={offset === slotIndex}
                onSelect={() => select(offset)}
              >
                {slot.frame.state === 'running' ? (
                  <QuietRingSpinner size={15} />
                ) : (
                  <span className="work-image-batch__slot-label">{imageFrameStateLabel(slot.frame.state)}</span>
                )}
              </DeliveryThumbnail>
            )
          )
        }
      >
        {selected.kind === 'done' ? (
          <GeneratedImage
            result={result}
            item={selected.item}
            active={active}
            deliveryItems={items}
            selectedIndex={selected.doneOffset}
            position={totalCount > 1 ? `${selected.index} / ${totalCount}` : undefined}
          />
        ) : (
          <figure className="work-delivery-gallery__figure work-generated-image" data-frame-index={selected.index}>
            <DeliveryStage>
              <ImageBatchFrameStage
                frame={selected.frame}
                batch={imageBatch!}
                referenceAspect={referenceAspect}
                startedAt={startedAt}
                fillStage
              />
            </DeliveryStage>
            <DeliveryCaption title={selected.frame.prompt}>
              <span>{selected.frame.state === 'running' ? t('artifacts.media.generating') : imageFrameStateLabel(selected.frame.state)}</span>
              {totalCount > 1 ? <span aria-label={t('artifacts.image.framePositionAria', { index: selected.index, total: totalCount })}>{selected.index} / {totalCount}</span> : null}
            </DeliveryCaption>
          </figure>
        )}
      </DeliveryGallery>
      {batchSummary ? (
        <span className="sr-only" role="status" aria-live="polite" aria-label={t('artifacts.image.progressAria')}>
          {batchSummary.statusText}
        </span>
      ) : null}
    </>
  )
}

function GalleryThumbnail({ result, item, active, index, selected, onSelect }: Props & { index: number; selected: boolean; onSelect: () => void }): JSX.Element {
  const t = useT()
  const button = useRef<HTMLButtonElement>(null)
  const visible = useImageInView(button, active)
  const { url: src, current } = useFinalResultThumbnail(result, item, visible)
  const [failed, setFailed] = useState('')
  return <DeliveryThumbnail buttonRef={button} index={index} label={t('artifacts.image.viewThumbAria', { index, name: item.name })}
    name={item.name} selected={selected} disabled={!active || !current} onSelect={onSelect}>
    {src && src !== failed ? <img src={src} draggable={false} alt="" decoding="async" onError={() => setFailed(src)} /> : <Icon name="image" size={20} />}
  </DeliveryThumbnail>
}

function StandaloneOriginalViewer({ result, item, deliveryItems = [item], selectedIndex = 0, placeholderSrc, onClose }: {
  result: FinalResult
  item: FinalResultItem
  deliveryItems?: FinalResultItem[]
  selectedIndex?: number
  placeholderSrc?: string
  onClose: () => void
}): JSX.Element {
  const [index, setIndex] = useState(selectedIndex)
  item = deliveryItems[index] ?? item
  const { asset, error, retry, current } = useFinalResultAsset(result, item, true)
  const src = useFinalAssetUrl(asset)
  const cached = useFinalResultThumbnail(result, item, false, true)
  return <ImageViewerDialog
    src={src ?? null}
    placeholderSrc={cached.url ?? (index === selectedIndex ? placeholderSrc : null)}
    originalSize={cached.width && cached.height ? { width: cached.width, height: cached.height } : undefined}
    title={item.name}
    filePath={item.path}
    immutableAssetKey={JSON.stringify([result.sessionId, result.runId, item.assetId, item.sha256])}
    imageIdentity={`${result.sessionId}:${result.runId}:${item.assetId}`}
    loadError={error}
    onRetry={current && error ? retry : undefined}
    originalReference={asset && current ? { bytes: asset.bytes, mimeType: asset.mimeType, source: { runId: result.runId, assetId: item.assetId } } : undefined}
    canPrevious={index > 0}
    canNext={index + 1 < deliveryItems.length}
    onPrevious={deliveryItems.length > 1 ? () => { if (index > 0) setIndex(index - 1) } : undefined}
    onNext={deliveryItems.length > 1 ? () => { if (index + 1 < deliveryItems.length) setIndex(index + 1) } : undefined}
    positionLabel={deliveryItems.length > 1 ? `${index + 1} / ${deliveryItems.length}` : undefined}
    onClose={onClose}
  />
}

function GeneratedImage({ result, item, active, deliveryItems, selectedIndex = 0, position }: Props & { selectedIndex?: number; position?: string }): JSX.Element {
  const t = useT()
  const canvas = useSessionCanvas()
  const frame = useRef<HTMLElement>(null)
  const near = useImageInView(frame, active, '320px')
  const [focused, setFocused] = useState(false)
  const scopeKey = JSON.stringify([result.sessionId, result.runId])
  const itemKey = JSON.stringify([result.sessionId, result.runId, item.assetId, item.sha256])
  const [expandedKey, setExpandedKey] = useState('')
  const [failedState, setFailedState] = useState<{ key: string; url: string }>()
  const lastHold = useRef<{ scopeKey: string; url: string; release: () => void } | null>(null)
  const expanded = expandedKey === itemKey
  const failed = failedState?.key === itemKey ? failedState.url : ''
  const visible = active && (near || focused)
  const { url: src, width, height, current, error, retry, source } = useFinalResultThumbnail(result, item, visible)
  const size: Size | undefined = width && height ? { width, height } : undefined
  const eligibleOriginal = visible && current && Boolean(src) && item.size > 0 && item.size <= MAX_INLINE_ORIGINAL_BYTES
  const originalSrc = useProgressiveOriginalUrl(result, item, eligibleOriginal)
  const displaySrc = originalSrc ?? src
  const showingOriginal = Boolean(originalSrc)
  const isSingle = !deliveryItems || deliveryItems.length <= 1
  const frameDuration = formatElapsedDuration(item.imageFrame?.durationMs)
  const failure = error || (src && failed === src ? t('artifacts.image.thumbnailError') : '')
  useLayoutEffect(() => {
    if (!active || !current || !src) return
    const next = acquireCachedThumbnail(result, item, source)
    if (!next) return
    const previous = lastHold.current
    lastHold.current = { scopeKey, url: next.url, release: next.release }
    previous?.release()
  }, [active, current, src, result, item, source, scopeKey])
  useEffect(() => () => {
    lastHold.current?.release()
    lastHold.current = null
  }, [scopeKey, active, current])
  const heldUrl = !displaySrc && !failure && active && current && lastHold.current?.scopeKey === scopeKey ? lastHold.current.url : undefined
  const renderSrc = displaySrc ?? heldUrl
  const isHoldingPrevious = !displaySrc && Boolean(heldUrl)
  const openOriginal = (): void => {
    if (!current) return
    setExpandedKey(itemKey)
  }
  const retryThumbnail = (): void => {
    if (!current) return
    setFailedState(undefined)
    retry()
  }
  const positionParts = position?.split(' / ')
  const format = item.mimeType === 'image/jpeg' ? 'JPEG' : item.mimeType === 'image/webp' ? 'WebP' : item.mimeType.slice('image/'.length).toUpperCase()
  return <figure ref={frame} className="work-delivery-gallery__figure work-generated-image" data-final-result-item={item.id} data-final-result-kind="image" data-frame-index={item.imageFrame?.index}>
    <DeliveryStage>
      {active ? (failure ? <div className="work-generated-image__open work-generated-image__open--failed" role="status">
        <div className="work-generated-image__state">
          <ErrorText message={failure} fallback={t('artifacts.image.thumbnailErrorFallback')} />
          {current ? <span className="work-generated-image__actions">
            <button type="button" className="work-generated-image__retry" onClick={retryThumbnail}>{t('artifacts.image.reloadImage')}</button>
            <button type="button" className="work-generated-image__retry" onClick={openOriginal}>{t('artifacts.image.viewOriginal')}</button>
          </span> : null}
        </div>
      </div> : <button type="button" className="work-generated-image__open" disabled={!current} title={t('artifacts.image.viewOriginal')}
        aria-label={t('artifacts.image.viewOriginalNamedAria', { name: item.name })}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onClick={openOriginal}>
        {renderSrc ? <img src={renderSrc} alt={t('artifacts.image.generatedImageAlt', { name: item.name })} data-image-quality={showingOriginal ? 'original' : 'thumbnail'} decoding={isSingle ? 'async' : 'sync'}
          style={isSingle && size ? {
            width: `min(${size.width}px, 100cqw, ${480 * size.width / size.height}px, ${60 * size.width / size.height}vh)`,
            aspectRatio: `${size.width} / ${size.height}`
          } : undefined}
          onError={() => { if (!isHoldingPrevious && !showingOriginal && src) setFailedState({ key: itemKey, url: src }) }} />
          : <ImageSpace size={size} loading={visible} />}
      </button>) : <ImageSpace size={size} />}
    </DeliveryStage>
    <DeliveryCaption title={item.path} canvasAction={active && current && canvas?.sessionId === result.sessionId ? {
      title: t('artifacts.image.locateInCanvasTitle'), onClick: () => canvas.pin(result, item, size)
    } : undefined}>
      <span>{t('artifacts.delivery.originalImageTag', { format })}</span>
      {size ? <span>{size.width} × {size.height}</span> : null}
      {position ? <span aria-label={positionParts?.length === 2 ? t('artifacts.image.imagePositionAria', { index: positionParts[0], total: positionParts[1] }) : position}>{position}</span> : null}
      <span title={t('artifacts.image.originalSizeTitle', { bytes: item.size.toLocaleString() })}>{formatSize(item.size)}</span>
      {frameDuration ? <span title={t('artifacts.image.durationTitle')}>{t('artifacts.image.durationLabel', { duration: frameDuration })}</span> : null}
    </DeliveryCaption>
    {expanded && active && current && canvas?.sessionId === result.sessionId ? <CanvasImageViewer board={canvas.board} sessionId={result.sessionId}
      initialRef={{ runId: result.runId, assetId: item.assetId }}
      delivery={deliveryItems ? { result, items: deliveryItems, selectedIndex } : undefined}
      onClose={() => setExpandedKey('')} />
      : expanded && active && current ? <StandaloneOriginalViewer result={result} item={item}
        deliveryItems={deliveryItems} selectedIndex={selectedIndex} placeholderSrc={src} onClose={() => setExpandedKey('')} /> : null}
  </figure>
}

function ImageSpace({ size, loading }: { size?: Size; loading?: boolean }): JSX.Element {
  const t = useT()
  return <span className="work-generated-image__state" style={size ? {
    width: `min(${size.width}px, 100cqw, ${480 * size.width / size.height}px, ${60 * size.width / size.height}vh)`,
    aspectRatio: `${size.width}/${size.height}`, minHeight: 0
  } : undefined}>{loading ? <><Spinner size={16} />{t('artifacts.result.loadingImage')}</> : null}</span>
}
