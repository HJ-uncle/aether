import { useEffect, useRef, useState, type JSX, type RefObject } from 'react'
import { ErrorText } from '@renderer/ui/ErrorText'
import type { FinalResult, FinalResultItem } from '@shared/final-result'
import type { ImageBatch, ImageBatchFrame } from '@shared/root-run'
import { formatSize } from '@renderer/core/editor/preview'
import { useT } from '@renderer/core/i18n'
import { CanvasImageViewer } from '../canvas/CanvasImageViewer'
import { useSessionCanvas } from '../canvas/CanvasSessionProvider'
import { Icon } from '@renderer/ui/icons'
import { PreviewImage } from '@renderer/ui/ImagePlaceholder'
import { imageMiniatures } from '@renderer/core/workbench/image-miniature'
import { ImageViewerDialog } from '../conversation/shared/ImageViewerDialog'
import { formatElapsedDuration } from '../conversation/shared/usage'
import { DeliveryCaption, DeliveryGallery, DeliveryStage, DeliveryThumbnail } from './DeliveryGallery'
import { formatRatioLabel, ImageBatchFrameStage, imageFrameStateLabel, summarizeImageBatch } from './ImageBatchProgress'
import { MAX_INLINE_ORIGINAL_BYTES, useFinalAssetUrl, useFinalResultAsset, useFinalResultThumbnail, useProgressiveOriginalUrl } from './useFinalResultAsset'

type Size = { width: number; height: number }
interface Props { result: FinalResult; item: FinalResultItem; active: boolean; deliveryItems?: FinalResultItem[] }

/** Build concise display label and full tooltip for the actual image generation model. */
export function formatGeneratedImageModelMeta(
  imageModel?: FinalResult['imageModel']
): { label: string; title: string } | undefined {
  const modelId = imageModel?.modelId?.trim()
  if (!modelId) return undefined
  const displayName = imageModel?.displayName?.trim()
  const hostModel = imageModel?.imageHostModel?.trim()
  const label = displayName || modelId
  const parts = [displayName && displayName !== modelId ? `${displayName} (${modelId})` : modelId]
  if (hostModel) parts.push(`via ${hostModel}`)
  return { label, title: parts.join(' · ') }
}

function useImageInView(target: RefObject<HTMLElement | null>, active: boolean, rootMargin = '0px'): boolean | undefined {
  const [visible, setVisible] = useState<boolean>()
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
  live,
  startedAt,
  referenceAspect
}: {
  result: FinalResult
  items: FinalResultItem[]
  active: boolean
  imageBatch?: ImageBatch
  live: boolean
  startedAt?: number
  referenceAspect?: number
}): JSX.Element | null {
  const t = useT()
  const [selectedKey, setSelectedKey] = useState<string>()
  // Restored/cancelled runs can retain an old in-progress snapshot. Never revive its placeholders.
  const pendingFrames = live && imageBatch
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
  // With gaps, show only the original number: “2 / 2” can look like a completion count.
  const totalCount = Math.max(slots.length, imageBatch?.frames.length ?? 0, slots.at(-1)?.index ?? 0)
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
                  <Icon name="sparkles" size={15} />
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
            batch={slots.length > 1}
            live={live}
            selectedIndex={selected.doneOffset}
            position={totalCount > 1 ? { index: selected.index, total: slots.length === totalCount ? totalCount : undefined } : undefined}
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
  const { url: src, current } = useFinalResultThumbnail(result, item, !!visible)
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

function GeneratedImage({ result, item, active, deliveryItems, selectedIndex = 0, position, batch, live }: Props & {
  selectedIndex?: number; position?: { index: number; total?: number }; batch: boolean; live: boolean
}): JSX.Element {
  const t = useT()
  const canvas = useSessionCanvas()
  const frame = useRef<HTMLElement>(null)
  const near = useImageInView(frame, active, '320px')
  const [focused, setFocused] = useState(false)
  const itemKey = JSON.stringify([result.sessionId, result.runId, item.assetId, item.sha256])
  const [expandedKey, setExpandedKey] = useState('')
  const [failedState, setFailedState] = useState<{ key: string; url: string }>()
  const expanded = expandedKey === itemKey
  const failed = failedState?.key === itemKey ? failedState.url : ''
  const visible = active && (near || focused)
  // Lease authorized hits before the first observation, but never fetch an offscreen original.
  const { url: src, width, height, current, error, retry, instant, previewKey } = useFinalResultThumbnail(result, item, visible, near === undefined)
  const miniature = previewKey && !src ? imageMiniatures.peek(previewKey) : undefined
  const knownWidth = width ?? item.width ?? miniature?.width, knownHeight = height ?? item.height ?? miniature?.height
  const size: Size | undefined = knownWidth && knownHeight ? { width: knownWidth, height: knownHeight } : undefined
  const eligibleOriginal = visible && current && Boolean(src) && item.size > 0 && item.size <= MAX_INLINE_ORIGINAL_BYTES
  const originalSrc = useProgressiveOriginalUrl(result, item, eligibleOriginal)
  const displaySrc = originalSrc ?? src
  const showingOriginal = Boolean(originalSrc)
  const box = !batch && size ? {
    width: `min(${size.width}px, 100cqw, ${480 * size.width / size.height}px, ${60 * size.width / size.height}vh)`,
    aspectRatio: `${size.width} / ${size.height}`, minHeight: 0
  } : undefined
  const frameDuration = formatElapsedDuration(item.imageFrame?.durationMs)
  const modelMeta = formatGeneratedImageModelMeta(result.imageModel)
  const ratioLabel = size ? formatRatioLabel(size.width / size.height) : undefined
  const failure = error || (src && failed === src ? t('artifacts.image.thumbnailError') : '')
  const openOriginal = (): void => {
    if (!current) return
    setExpandedKey(itemKey)
  }
  const retryThumbnail = (): void => {
    if (!current) return
    setFailedState(undefined)
    retry()
  }
  const format = item.mimeType === 'image/jpeg' ? 'JPEG' : item.mimeType === 'image/webp' ? 'WebP' : item.mimeType.slice('image/'.length).toUpperCase()
  return <figure ref={frame} className="work-delivery-gallery__figure work-generated-image" data-final-result-item={item.id} data-final-result-kind="image" data-frame-index={item.imageFrame?.index}>
    <DeliveryStage>
      {active ? (failure ? <div className="work-generated-image__open work-generated-image__open--failed" style={box} role="status">
        <div className="work-generated-image__state">
          <ErrorText message={failure} fallback={t('artifacts.image.thumbnailErrorFallback')} />
          {current ? <span className="work-generated-image__actions">
            <button type="button" className="work-generated-image__retry" onClick={retryThumbnail}>{t('artifacts.image.reloadImage')}</button>
            <button type="button" className="work-generated-image__retry" onClick={openOriginal}>{t('artifacts.image.viewOriginal')}</button>
          </span> : null}
        </div>
      </div> : <button type="button" className="work-generated-image__open" style={box} data-sized={!!box || undefined}
        disabled={!current} aria-busy={!displaySrc} title={t('artifacts.image.viewOriginal')}
        aria-label={t('artifacts.image.viewOriginalNamedAria', { name: item.name })}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onClick={openOriginal}>
        {!displaySrc && !box && !batch && <span className="work-generated-image__space" />}
        <PreviewImage key={itemKey} src={displaySrc} cacheKey={previewKey} size={size}
          publishing={live} quiet={near === false && !focused} instant={instant || showingOriginal}
          alt={t('artifacts.image.generatedImageAlt', { name: item.name })} data-image-quality={showingOriginal ? 'original' : 'thumbnail'}
          onError={() => { if (!showingOriginal && src) setFailedState({ key: itemKey, url: src }) }} />
      </button>) : <span className="work-generated-image__space" style={box} />}
    </DeliveryStage>
    <DeliveryCaption title={item.path} canvasAction={active && current && canvas?.sessionId === result.sessionId ? {
      title: t('artifacts.image.locateInCanvasTitle'), onClick: () => canvas.pin(result, item, size)
    } : undefined}>
      <span>{t('artifacts.delivery.originalImageTag', { format })}</span>
      {size ? <span>{size.width} × {size.height}{ratioLabel ? ` · ${ratioLabel}` : ''}</span> : null}
      {position && (position.total
        ? <span aria-label={t('artifacts.image.imagePositionAria', { index: position.index, total: position.total })}>{position.index} / {position.total}</span>
        : <span>{t('artifacts.image.originalIndex', { index: position.index })}</span>)}
      <span title={t('artifacts.image.originalSizeTitle', { bytes: item.size.toLocaleString() })}>{formatSize(item.size)}</span>
      {frameDuration ? <span title={t('artifacts.image.durationTitle')}>{t('artifacts.image.durationLabel', { duration: frameDuration })}</span> : null}
      {modelMeta ? <span className="work-generated-image__model" title={t('artifacts.image.modelMetaTitle', { model: modelMeta.title })}>{modelMeta.label}</span> : null}
    </DeliveryCaption>
    {expanded && active && current && canvas?.sessionId === result.sessionId ? <CanvasImageViewer board={canvas.board} sessionId={result.sessionId}
      initialRef={{ runId: result.runId, assetId: item.assetId }}
      delivery={deliveryItems ? { result, items: deliveryItems, selectedIndex } : undefined}
      onClose={() => setExpandedKey('')} />
      : expanded && active && current ? <StandaloneOriginalViewer result={result} item={item}
        deliveryItems={deliveryItems} selectedIndex={selectedIndex} placeholderSrc={src} onClose={() => setExpandedKey('')} /> : null}
  </figure>
}

