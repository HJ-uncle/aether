import { useEffect, useState, type JSX } from 'react'
import type { ImageBatch, ImageBatchFrame, ImageFrameState } from '@shared/root-run'
import { Icon } from '@renderer/ui/icons'
import { ImagePlaceholder } from '@renderer/ui/ImagePlaceholder'
import { t, useT } from '@renderer/core/i18n'
import { useImagePartialPreview } from '@renderer/core/engine/image-partial-preview'
import { formatElapsedDuration } from '../conversation/shared/usage'

export interface ImageBatchProgressProps {
  batch: ImageBatch
  /** Aspect ratio (width / height) borrowed from the latest reference/output image when available. */
  referenceAspect?: number
  /** Run start timestamp (ms) used to display a live elapsed badge while a frame is running. */
  startedAt?: number
}

const DEFAULT_PLACEHOLDER_ASPECT = 4 / 3

function clampAspect(value?: number): number | undefined {
  if (!value || !Number.isFinite(value) || value <= 0) return undefined
  return Math.min(2.5, Math.max(0.5, value))
}

export function formatRatioLabel(aspect: number): string {
  const candidates: Array<[number, string]> = [
    [16 / 9, '16:9'],
    [9 / 16, '9:16'],
    [4 / 3, '4:3'],
    [3 / 4, '3:4'],
    [3 / 2, '3:2'],
    [2 / 3, '2:3'],
    [1, '1:1']
  ]
  for (const [ratio, label] of candidates) {
    if (Math.abs(aspect - ratio) <= 0.08) return label
  }
  return aspect >= 1 ? `${aspect.toFixed(1)}:1` : `1:${(1 / aspect).toFixed(1)}`
}

export function imageFrameStateLabel(state: ImageFrameState): string {
  switch (state) {
    case 'succeeded':
      return t('artifacts.image.state.succeeded')
    case 'running':
      return t('artifacts.image.state.running')
    case 'queued':
      return t('artifacts.image.state.queued')
    case 'failed':
      return t('artifacts.image.state.failed')
    case 'cancelled':
      return t('artifacts.image.state.cancelled')
    case 'skipped':
      return t('artifacts.image.state.skipped')
  }
}

function formatStoppedSummary(stopped: readonly ImageBatchFrame[]): string {
  return stopped
    .map((f) =>
      f.state === 'skipped'
        ? t('artifacts.image.frameSkipped', { index: f.index })
        : f.state === 'cancelled'
          ? t('artifacts.image.frameCancelled', { index: f.index })
          : t('artifacts.image.frameFailed', { index: f.index })
    )
    .join(t('artifacts.common.commaSeparator'))
}

export function summarizeImageBatch(batch: ImageBatch): {
  done: number
  total: number
  running?: ImageBatchFrame
  runningFrames: ImageBatchFrame[]
  waiting: number
  stopped: ImageBatchFrame[]
  isActive: boolean
  isErrorState: boolean
  statusText: string
} {
  const { frames } = batch
  const done = frames.filter((f) => f.state === 'succeeded').length
  const runningFrames = frames.filter((f) => f.state === 'running')
  const running = runningFrames[0]
  const waiting = frames.filter((f) => f.state === 'queued').length
  const stopped = frames.filter((f) => ['failed', 'cancelled', 'skipped'].includes(f.state))
  const isActive = Boolean(running || waiting > 0)
  const isErrorState = !isActive && stopped.length > 0
  const primaryLabel = runningFrames.length > 1
    ? t('artifacts.image.generatingParallel', { count: runningFrames.length })
    : running
      ? frames.length === 1
        ? t('artifacts.image.generatingSingle')
        : t('artifacts.image.generatingFrame', { index: running.index })
      : waiting
        ? t('artifacts.image.waitingToGenerate')
        : t('artifacts.image.batchFinished')
  const countSuffix = frames.length > 1 ? t('artifacts.image.completedCountSuffix', { done, total: frames.length }) : ''
  const stoppedText = stopped.length > 0 ? formatStoppedSummary(stopped) : ''
  return {
    done,
    total: frames.length,
    running,
    runningFrames,
    waiting,
    stopped,
    isActive,
    isErrorState,
    statusText: `${primaryLabel}${countSuffix}${stoppedText}`
  }
}

export function useImageBatchElapsed(active: boolean, startedAt?: number): string | undefined {
  const validStart =
    typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt > 0
      ? startedAt
      : undefined
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active || !validStart) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active, validStart])
  if (!active || !validStart) return undefined
  return formatElapsedDuration(Math.max(0, now - validStart)) ?? undefined
}

/** Quiet single-ring spinner tuned for dark/light placeholder canvases. */
export function QuietRingSpinner({ size = 14 }: { size?: number }): JSX.Element {
  return (
    <span
      className="work-image-batch__ring"
      style={{ width: size, height: size }}
      aria-hidden="true"
    />
  )
}

/**
 * Single placeholder stage shared by standalone `0/N` image generation and
 * pending frame selection inside `GeneratedImageGallery` (`1/N` unified rail).
 */
export function ImageBatchFrameStage({
  frame,
  batch,
  referenceAspect,
  startedAt,
  fillStage = false,
  statusInStage = false
}: {
  frame: ImageBatchFrame
  batch: ImageBatch
  referenceAspect?: number
  startedAt?: number
  /** When embedded inside `DeliveryGallery` batch stage, fill the parent stage box height. */
  fillStage?: boolean
  /** Render the accessible `role="status" aria-label="图片生成进度"` node inside this stage. */
  statusInStage?: boolean
}): JSX.Element {
  const t = useT()
  const summary = summarizeImageBatch(batch)
  const isRunning = frame.state === 'running'
  const isError = ['failed', 'cancelled', 'skipped'].includes(frame.state)
  const partialPreview = useImagePartialPreview(frame.index, isRunning)
  const hasPartialPixels = Boolean(isRunning && partialPreview?.dataUrl)
  const elapsed = useImageBatchElapsed(isRunning, startedAt)
  const validRef = clampAspect(referenceAspect)
  const displayAspect = validRef ?? DEFAULT_PLACEHOLDER_ASPECT
  const badgeText = [
    validRef ? t('artifacts.image.badgeRefRatio', { ratio: formatRatioLabel(validRef) }) : t('artifacts.image.badgeDefaultRatio'),
    summary.total > 1 ? t('artifacts.image.badgeFrameOfTotal', { index: frame.index, total: summary.total }) : ''
  ]
    .filter(Boolean)
    .join(' · ')

  const titleText =
    frame.state === 'running'
      ? hasPartialPixels && partialPreview
        ? t('artifacts.image.partialPreviewStage', { step: partialPreview.partialIndex + 1 })
        : summary.statusText
      : frame.state === 'queued'
        ? t('artifacts.image.frameQueued', { index: frame.index })
        : frame.state === 'failed'
          ? t('artifacts.image.frameFailed', { index: frame.index })
          : frame.state === 'cancelled'
            ? t('artifacts.image.frameCancelled', { index: frame.index })
            : t('artifacts.image.frameSkipped', { index: frame.index })

  const progressPct =
    summary.total > 1
      ? Math.max(
          (summary.done / summary.total) * 100,
          summary.runningFrames.length > 0
            ? Math.min(92, ((summary.done + summary.runningFrames.length * 0.4) / summary.total) * 100)
            : 0
        )
      : isRunning
        ? 45
        : 0

  return (
    <div
      className={`work-image-batch__main${fillStage ? ' is-fill' : ''}${isRunning ? ' is-generating' : ''}${hasPartialPixels ? ' has-partial-preview' : ''}${isError ? ' is-error' : ''}`}
      style={fillStage ? undefined : { aspectRatio: String(displayAspect) }}
    >
      {hasPartialPixels && partialPreview?.dataUrl ? (
        <img
          className="work-image-batch__partial"
          src={partialPreview.dataUrl}
          alt=""
          aria-hidden="true"
          decoding="async"
        />
      ) : null}
      <span className="work-image-batch__badge" aria-hidden="true">
        {badgeText}
      </span>
      {elapsed ? (
        <span className="work-image-batch__time" aria-hidden="true">
          {elapsed}
        </span>
      ) : null}
      <div className="work-image-batch__overlay">
        {isRunning ? <ImagePlaceholder generating /> : <div className={`work-image-batch__icon${isError ? ' is-error' : ''}`} aria-hidden="true">
          <Icon name={isError ? 'warning' : 'image'} size={18} />
        </div>}
        <div className="work-image-batch__title">
          {statusInStage ? (
            <span
              className="work-image-batch__status"
              role="status"
              aria-live="polite"
              aria-label={t('artifacts.image.progressAria')}
            >
              {titleText}
            </span>
          ) : (
            <span className="work-image-batch__status">{titleText}</span>
          )}
        </div>
        {frame.state === 'failed' && frame.error ? (
          <p className="work-image-batch__prompt work-image-batch__prompt--error">{frame.error}</p>
        ) : (
          <p className="work-image-batch__prompt" title={frame.prompt}>
            {frame.prompt}
          </p>
        )}
      </div>
      {summary.isActive ? (
        <div className="work-image-batch__bar" aria-hidden="true">
          <i style={{ width: `${progressPct}%` }} />
        </div>
      ) : null}
    </div>
  )
}

/**
 * Quiet placeholder block shown before any generated image exists (`0/N`) or
 * as a fallback when mixed media galleries own the stage.
 *
 * Uses the exact same grid + right-side thumbnail rail geometry as
 * `DeliveryGallery` so `0/N → 1/N → N/N` transitions without layout shifts.
 */
export function ImageBatchProgress({
  batch,
  referenceAspect,
  startedAt
}: ImageBatchProgressProps): JSX.Element | null {
  const t = useT()
  const frames = batch.frames.filter(frame => frame.state === 'running' || frame.state === 'queued')
  const summary = summarizeImageBatch(batch)
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null)

  if (!frames.length) return null

  const activeFrame =
    (selectedIndex !== null ? frames.find((f) => f.index === selectedIndex) : undefined) ??
    summary.running ??
    frames[0]

  return (
    <div
      className="work-image-batch"
      data-image-batch-layout="hero"
    >
      <div className={`work-image-batch__layout${frames.length === 1 ? ' is-single' : ''}`}>
        <ImageBatchFrameStage
          frame={activeFrame}
          batch={batch}
          referenceAspect={referenceAspect}
          startedAt={startedAt}
          statusInStage
        />
        {frames.length > 1 ? (
          <div className="work-image-batch__rail" role="group" aria-label={t('artifacts.image.frameSlotsAria')}>
            {frames.map((frame) => {
              const selected = activeFrame.index === frame.index
              const stateLabel = imageFrameStateLabel(frame.state)
              return (
                <button
                  key={frame.index}
                  type="button"
                  className={`work-image-batch__slot work-image-batch__slot--${frame.state}`}
                  aria-pressed={selected}
                  aria-label={t('artifacts.image.viewFrameAria', { index: frame.index, state: stateLabel })}
                  title={t('artifacts.image.frameTitle', { index: frame.index, state: stateLabel })}
                  onClick={() => setSelectedIndex(frame.index)}
                >
                  {frame.state === 'running' ? (
                    <Icon name="sparkles" size={15} />
                  ) : frame.state === 'succeeded' ? (
                    <Icon name="check" size={14} />
                  ) : (
                    <span>{stateLabel}</span>
                  )}
                  <small aria-hidden="true">{frame.index}</small>
                </button>
              )
            })}
          </div>
        ) : null}
      </div>
      <div className="work-image-batch__caption" aria-hidden="true">
        <span>
          {activeFrame.state === 'queued' && activeFrame.index !== summary.running?.index
              ? t('artifacts.image.captionQueuedPreview', { index: activeFrame.index })
              : t('artifacts.image.captionAutoReplace')}
        </span>
        {frames.length > 1 ? (
          <span className="work-image-batch__caption-hint">{t('artifacts.image.captionHint')}</span>
        ) : null}
      </div>
    </div>
  )
}
