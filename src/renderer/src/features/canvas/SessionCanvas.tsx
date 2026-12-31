import { errorSummary } from '@renderer/core/errors/localized-error'
import { formatInteger, t, useI18n, useT } from '@renderer/core/i18n'
import { ErrorText } from '@renderer/ui/ErrorText'
import { memo, useCallback, useEffect, useLayoutEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type JSX, type KeyboardEvent, type PointerEvent } from 'react'
import { isGeneratedImageOutput, type FinalResult, type FinalResultItem } from '@shared/final-result'
import { isImageReferenceMime } from '@shared/model-kind'
import { formatSize } from '@renderer/core/editor/preview'
import type { ChatMessage } from '@renderer/core/engine/useChat'
import { authorizeMediaStreamUrl, getMediaJob, type MediaJobRecord } from '@renderer/core/engine/media'
import { formatElapsedDuration, formatTimestamp } from '../conversation/shared/usage'
import { imageToolTiming, imageTurnDetails, imageUsedModel, mediaReceiptDetails, type CanvasModelCatalogEntry } from './legacy-image-prompts'
import { useModels } from '@renderer/core/engine/model-store'
import { ContextMenu } from '@renderer/ui/ContextMenu'
import { dismissOutsideOverlays, wasDismissedByOverlay } from '@renderer/ui/overlay'
import { CanvasImageViewer } from './CanvasImageViewer'
import { canvasInspectorPosition, CanvasPromptInspector, type ImageDetailRow } from './CanvasPromptInspector'
import { toast } from '@renderer/core/toast'
import { Icon } from '@renderer/ui/icons'
import { DismissButton, useDismissedValue } from '@renderer/ui/InlineNotice'
import { AudioPlayer } from '@renderer/ui/AudioPlayer'
import { Spinner } from '@renderer/ui/ui-primitives'
import { VideoPlayer } from '@renderer/ui/VideoPlayer'
import { MAX_INLINE_ORIGINAL_BYTES, useFinalAssetUrl, useFinalResultAsset, useFinalResultThumbnail, useProgressiveOriginalUrl } from '../artifacts/useFinalResultAsset'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { Dialog } from '@renderer/ui/Dialog'
import { FinalResult as FinalResultPreview } from '../artifacts/FinalResult'
import { canvasImageLinks, canvasLinksAfterMove, canvasReferenceTargets, imagePreviewReference, centerCamera, fitCamera, isRemovableImageFrame, isRemovableMediaFrame, isRemovableNode, MAX_CANVAS_NODES, MAX_NOTE_LENGTH, MAX_ZOOM, MIN_ZOOM, zoomCamera, type CanvasBoard, type CanvasCamera, type CanvasImage, type CanvasImageFrame, type CanvasMedia, type CanvasMediaFrame, type CanvasNode, type CanvasNote, type CanvasPoint } from './canvas-board'
import { canvasEdgePath } from './canvas-edge'
import { canvasCardViews, canvasVisibleLinks, type CanvasLod, type CardView } from './canvas-viewport'
import { CanvasNodeIndex, CanvasSpatialIndex, windowCanvasNodes } from './canvas-spatial-index'
import { CanvasOverview, shouldUseCanvasOverview } from './canvas-overview'
import { currentMaterialTarget, NO_PROJECT, requestCanvasMaterial, requestOpenMaterialLibrary, sameMaterialTarget, type MaterialTarget } from '../materials/material-ui-scope'
import { canvasShortcutTitles, isMacPlatform } from './canvas-shortcuts'
import { CanvasShortcutsPopover, type CanvasShortcutsCloseReason } from './CanvasShortcutsPopover'
import './session-canvas.css'

type Size = { width: number; height: number }
type MediaMeta = { width?: number; height?: number; durationSec?: number }
type CanvasPlayback = {
  request: () => number
  play: (element: HTMLMediaElement, ticket: number, failure: string) => void
}
type MarqueeRect = { left: number; top: number; width: number; height: number }
const imageKey = (node: CanvasImage): string => {
  const { assetId, sha256 } = node.result.items[0]
  return JSON.stringify([node.result.runId, assetId, sha256])
}
const mediaItemKey = (node: CanvasMedia): string => {
  const { assetId, mediaAssetId, sha256 } = node.result.items[0]
  return JSON.stringify([node.result.runId, assetId, mediaAssetId ?? '', sha256])
}
type Preview = { board: CanvasBoard } & (
  | { kind: 'camera'; camera: CanvasCamera }
  | { kind: 'nodes'; origins: ReadonlyMap<string, CanvasPoint>; delta: CanvasPoint }
  | { kind: 'marquee'; rect: MarqueeRect; camera: CanvasCamera; baseSelection: readonly string[] }
)

function previewPoint(node: CanvasNode, preview: Preview | null): CanvasPoint {
  const origin = preview?.kind === 'nodes' ? preview.origins.get(node.id) : undefined
  return origin && preview?.kind === 'nodes' ? { x: origin.x + preview.delta.x, y: origin.y + preview.delta.y } : node
}

function selectMarquee(preview: Extract<Preview, { kind: 'marquee' }>, spatial: CanvasSpatialIndex<CanvasNode>): void {
  const { board, rect, camera, baseSelection } = preview
  const left = (rect.left - camera.x) / camera.zoom, top = (rect.top - camera.y) / camera.zoom
  const right = left + rect.width / camera.zoom, bottom = top + rect.height / camera.zoom
  const hits = spatial.query({ x: left, y: top, width: right - left, height: bottom - top }).map(n => n.id)
  board.setSelection([...baseSelection, ...hits], hits.at(-1) ?? baseSelection.at(-1))
}
type CanvasMenu =
  | { board: CanvasBoard; kind: 'single'; node: CanvasImage | CanvasImageFrame | CanvasMediaFrame | CanvasMedia; materialTarget: MaterialTarget | null; x: number; y: number; anchor?: HTMLElement | null; seq: number }
  | { board: CanvasBoard; kind: 'multi'; x: number; y: number; seq: number }
interface Gesture {
  id: number
  capture: HTMLElement
  kind: 'pan' | 'nodes' | 'marquee'
  start: CanvasPoint
  viewportRect: { left: number; top: number }
  camera: CanvasCamera
  origins: ReadonlyMap<string, CanvasPoint>
  narrowOnClick?: string
  additive?: boolean
  baseSelection?: readonly string[]
  moved: boolean
  primary: boolean
}
const interactive = 'button, textarea, input, select, a[href], [contenteditable="true"], [data-canvas-interactive], [data-media-scrubber]'

const generatedImageName = /^图片-\d{4}-\d{2}-\d{2}-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.(?:png|jpg|webp)$/i

const OPERATION_LABEL_KEYS: Record<string, string> = {
  'image-to-video': 'canvas.operation.imageToVideo',
  'text-to-video': 'canvas.operation.textToVideo',
  'first-last-frame-to-video': 'canvas.operation.firstLastFrameToVideo',
  'text-to-speech': 'canvas.operation.textToSpeech',
  'audio-transcription': 'canvas.operation.audioTranscription',
  'text-to-music': 'canvas.operation.textToMusic',
  'video.image_to_video': 'canvas.operation.imageToVideo',
  'video.text_to_video': 'canvas.operation.textToVideo',
  'video.first_last_frame_to_video': 'canvas.operation.firstLastFrameToVideo',
  'audio.tts': 'canvas.operation.textToSpeech',
  'audio.transcription': 'canvas.operation.audioTranscription',
  'audio.music': 'canvas.operation.textToMusic',
}

const INPUT_PORT_LABEL_KEYS: Record<string, string> = {
  first_frame: 'canvas.port.firstFrame',
  last_frame: 'canvas.port.lastFrame',
  audio_source: 'canvas.port.audioSource',
}

const PARAM_LABEL_KEYS: Record<string, string> = {
  duration: 'canvas.param.duration',
  durationSec: 'canvas.param.durationSec',
  aspect_ratio: 'canvas.param.aspectRatio',
  aspectRatio: 'canvas.param.aspectRatio',
  resolution: 'canvas.param.resolution',
  voice_id: 'canvas.param.voiceId',
  voiceId: 'canvas.param.voiceId',
  output_format: 'canvas.param.outputFormat',
  language_code: 'canvas.param.languageCode',
  speed: 'canvas.param.speed',
  generate_audio: 'canvas.param.generateAudio',
  seed: 'canvas.param.seed',
}

function formatMediaDurationLabel(ms?: number): string | undefined {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return undefined
  const sec = ms / 1000
  if (sec < 60) return t('canvas.duration.seconds', { sec: sec.toFixed(1) })
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return t('canvas.duration.minutesSeconds', { min: m, sec: String(s).padStart(2, '0') })
}

function useCanvasMediaSource(node: CanvasMedia, visible: boolean, mediaReady: boolean): {
  src?: string
  loading: boolean
  error?: string
  current: boolean
  retry: () => void
} {
  const item = node.result.items[0]
  const streamAssetId = item.mediaAssetId
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [streamAttempt, setStreamAttempt] = useState(0)
  const [streamState, setStreamState] = useState<{ key: string; url?: string; error?: string }>()
  const key = JSON.stringify([source, node.result.sessionId, mediaItemKey(node)])
  const [activatedKey, setActivatedKey] = useState<string>()
  if (!mediaReady && (activatedKey || streamState)) {
    setActivatedKey(undefined)
    setStreamState(undefined)
  } else if (visible && mediaReady && activatedKey !== key) {
    setActivatedKey(key)
  }
  const activeEnabled = mediaReady && visible
  const streamKey = `${key}:${streamAttempt}`

  useEffect(() => {
    if (!activeEnabled || !streamAssetId) return
    let active = true
    void authorizeMediaStreamUrl(node.result.sessionId, streamAssetId)
      .then(url => {
        if (active && source === getEngineSource()) setStreamState({ key: streamKey, url })
      })
      .catch(err => {
        if (active && source === getEngineSource()) {
          setStreamState({ key: streamKey, error: err instanceof Error ? err.message : t('canvas.media.error.loadStream') })
        }
      })
    return () => { active = false }
  }, [activeEnabled, streamAssetId, node.result.sessionId, source, streamKey])

  const legacy = useFinalResultAsset(node.result, item, activeEnabled && !streamAssetId)
  const legacyUrl = useFinalAssetUrl(streamAssetId ? undefined : legacy.asset)

  if (streamAssetId) {
    const matched = streamState?.key === streamKey ? streamState : undefined
    return {
      src: activeEnabled ? matched?.url : undefined,
      loading: activeEnabled && !matched,
      error: matched?.error,
      current: true,
      retry: () => setStreamAttempt(v => v + 1)
    }
  }
  return {
    src: activeEnabled ? legacyUrl : undefined,
    loading: legacy.loading,
    error: legacy.error,
    current: legacy.current,
    retry: legacy.retry
  }
}

function imageCaption(node: CanvasImage): string {
  const { name } = node.result.items[0]
  // A user may upload a file with any name, including a copy of an older generation.
  if (!generatedImageName.test(name) || (node.input ? !node.upstream : node.result.presentation !== 'generated-image')) return name
  if (node.input) return t('canvas.caption.referenceOriginal')
  const frame = node.result.items[0].imageFrame
  if (frame && frame.index > 1) return t('canvas.caption.frameIndex', { index: frame.index })
  const count = node.result.imageInputs?.length ?? 0
  return count > 1 ? t('canvas.caption.compositeResult') : count === 1 ? t('canvas.caption.editResult') : t('canvas.caption.generatedOriginal')
}

function imageSourceDescription(node: CanvasImage): string | undefined {
  if (node.input) return node.upstream ? t('canvas.source.sessionRef') : t('canvas.source.uploadedRef')
  const inputs = node.result.imageInputs
  if (!inputs?.length) return undefined
  const names = inputs.map(item => item.sourceImage && generatedImageName.test(item.name) ? t('canvas.source.sessionOriginal') : item.name)
  return t(inputs.length > 1 ? 'canvas.source.compositeFrom' : 'canvas.source.editedFrom', {
    count: inputs.length,
    names: names.join(t('canvas.common.listSep'))
  })
}

type ImageDecoded = (node: CanvasImage, size: Size) => void

const NodeImage = memo(function NodeImage({ node, visible, lod, moving, fetchMissing, onDecode, onOpen }: {
  node: CanvasImage; visible: boolean; lod: CanvasLod; moving: boolean; fetchMissing: boolean; onDecode: ImageDecoded; onOpen: () => void
}): JSX.Element {
  const t = useT()
  const item = node.result.items[0]
  const thumbnail = useFinalResultThumbnail(node.result, item, fetchMissing, false, visible ? 'visible' : 'near')
  const [failedThumbnail, setFailedThumbnail] = useState<string>()
  const [slow, setSlow] = useState(false)
  const thumbnailFailed = Boolean(thumbnail.url && thumbnail.url === failedThumbnail)
  const src = !thumbnailFailed ? thumbnail.url : undefined
  const eligibleOriginal = visible && lod === 2 && thumbnail.current && Boolean(src) && item.size > 0 && item.size <= MAX_INLINE_ORIGINAL_BYTES
  const originalSrc = useProgressiveOriginalUrl(node.result, item, eligibleOriginal, moving)
  const displaySrc = originalSrc ?? src
  const showingOriginal = Boolean(originalSrc)
  useLayoutEffect(() => {
    if (thumbnail.width && thumbnail.height) onDecode(node, { width: thumbnail.width, height: thumbnail.height })
  }, [node, onDecode, thumbnail.width, thumbnail.height])
  useEffect(() => {
    if (src || thumbnail.error || !visible) return
    const timer = window.setTimeout(() => setSlow(true), 6000)
    return () => window.clearTimeout(timer)
  }, [src, thumbnail.error, visible, thumbnail.source])
  const failure = !src && (thumbnail.error || (thumbnailFailed && t('canvas.imageState.failedToDisplay')))
  return <div className="session-canvas__image-area">
    {failure ? <div className="session-canvas__image-state" role="status"><span>{failure}</span>
      {visible && thumbnail.current && <span className="session-canvas__image-actions"><button type="button" onClick={event => {
        retainCanvasCardFocus(event.currentTarget)
        setFailedThumbnail(undefined)
        thumbnail.retry()
      }}>{t('canvas.imageState.reload')}</button><button type="button" onClick={event => { retainCanvasCardFocus(event.currentTarget); onOpen() }}>{t('canvas.imageState.viewOriginal')}</button></span>}</div>
      : displaySrc ? <img alt={item.name} src={displaySrc} data-canvas-image-quality={showingOriginal ? 'original' : 'thumbnail'} draggable={false}
        decoding="async" onError={() => { if (!showingOriginal && src) setFailedThumbnail(src) }} />
      : <div className="session-canvas__image-state" role="status">{visible && <><Spinner size={16} /><span>{slow ? t('canvas.imageState.loadingBusy') : t('canvas.imageState.loading')}</span>{slow && thumbnail.current && <button type="button" onClick={event => { retainCanvasCardFocus(event.currentTarget); onOpen() }}>{t('canvas.imageState.viewOriginal')}</button>}</>}</div>}
  </div>
})

const frameLabel = (state: CanvasImageFrame['state']): string => t(`canvas.frameState.${state}`)

function ReferenceEntry({ owner, input, target, board, open }: {
  owner: CanvasImage; input: FinalResultItem; target?: CanvasImage; board: CanvasBoard; open: (id: string) => void
}): JSX.Element {
  const t = useT()
  const thumbnail = useFinalResultThumbnail(target?.result ?? owner.result, target?.result.items[0] ?? input, true, false, 'visible')
  const label = input.sourceImage ? t('canvas.detail.referenceSessionOriginal', { name: input.name }) : input.name
  const action = target ? t('canvas.detail.locateReference', { name: input.name }) : t('canvas.detail.placeReference', { name: input.name })
  return <li>
    <button type="button" title={label} aria-label={t('canvas.card.viewOriginalAria', { name: input.name })} onClick={() => {
      const image = imagePreviewReference(board.previewImages(), { runId: owner.result.runId, assetId: input.assetId })
      if (image) open(image.id)
      else toast.info(t('canvas.board.error.sourceUnknown'))
    }}>
      {thumbnail.url ? <img src={thumbnail.url} alt="" /> : <Icon name="image" size={16} />}
      <span>{label}</span>
    </button>
    <button type="button" title={action} aria-label={action} onClick={() => {
      try { board.revealReference(owner.id, input.assetId) }
      catch (error) { toast.info(error instanceof Error ? error.message : t('canvas.board.error.sourceUnknown')) }
    }}><Icon name={target ? 'locate' : 'plus'} size={15} /></button>
  </li>
}

function imageDetails(
  node: CanvasImage | CanvasImageFrame,
  size: Size | undefined,
  messages: readonly ChatMessage[],
  models: readonly CanvasModelCatalogEntry[],
  board: CanvasBoard,
  open: (id: string) => void,
  targets?: Map<string, CanvasImage>
): ImageDetailRow[] {
  if (node.kind === 'image-frame') return [
    { label: t('canvas.detail.frameIndex'), value: t('canvas.caption.frameIndex', { index: node.index }) },
    { label: t('canvas.detail.status'), value: frameLabel(node.state) },
    ...(node.error ? [{ label: t('canvas.detail.reason'), value: <ErrorText message={node.error} fallback={t('canvas.detail.imageGenFailed')} /> }] : [])
  ]
  const { result } = node
  const item = result.items[0], frame = item.imageFrame
  const format = item.mimeType === 'image/webp' ? 'WebP' : item.mimeType.slice('image/'.length).toUpperCase()
  const rows: ImageDetailRow[] = [
    { label: t('canvas.detail.fileName'), value: item.name },
    { label: t('canvas.detail.format'), value: <span title={item.mimeType}>{format}</span> },
    { label: t('canvas.detail.fileSize'), value: <span title={t('canvas.detail.bytesTitle', { bytes: formatInteger(item.size) })}>{formatSize(item.size)}</span> }
  ]
  if (size) rows.push({ label: t('canvas.detail.pixelSize'), value: `${size.width} × ${size.height}` })
  if (node.input) {
    rows.push({ label: t('canvas.detail.source'), value: node.upstream ? t('canvas.detail.sessionRefSnapshot') : t('canvas.detail.refSnapshot') })
    return rows
  }
  if (!isGeneratedImageOutput(result, item)) return rows
  const usedModel = imageUsedModel(result, messages, models)
  if (usedModel) rows.push({ label: t('canvas.detail.modelUsed'), value: usedModel.title ? <span title={usedModel.title}>{usedModel.label}</span> : usedModel.label })
  if (frame) rows.push({ label: t('canvas.detail.frameIndex'), value: t('canvas.caption.frameIndex', { index: frame.index }) }, { label: t('canvas.detail.status'), value: t('canvas.detail.generated') })
  const published = formatTimestamp(result.publishedAt)
  if (published) rows.push({ label: t('canvas.detail.updatedAt'), value: <span title={t('canvas.detail.updatedAtTitle')}>{published}</span> })
  const answer = messages.find(message => message.id === result.assistantMessageId && message.finalResult?.sessionId === result.sessionId)
  const tool = answer && imageToolTiming(answer, item)
  const toolDuration = formatElapsedDuration(tool?.durationMs)
  if (toolDuration) rows.push({ label: tool?.batch ? t('canvas.detail.batchDuration') : t('canvas.detail.imageDuration'), value: toolDuration })
  const frameDuration = formatElapsedDuration(item.imageFrame?.durationMs)
  if (frameDuration) rows.push({ label: t('canvas.detail.frameDuration'), value: <span title={t('canvas.detail.frameDurationTitle')}>{frameDuration}</span> })
  const turn = imageTurnDetails(messages, result), duration = formatElapsedDuration(turn.durationMs)
  if (duration) rows.push({ label: t('canvas.detail.turnDuration'), value: duration })
  if (turn.tokens !== undefined) rows.push({ label: t('canvas.detail.tokens'),
    value: <span title={t('canvas.detail.tokenTitleImage')}>{formatInteger(turn.tokens)}{turn.partialTokens ? t('canvas.detail.partialTokens') : ''}</span> })
  const inputs = result.imageInputs ?? []
  if (inputs.length) rows.push({ label: t('canvas.detail.references'), value: <ol className="session-canvas__references">{inputs.map(input =>
    <ReferenceEntry key={input.assetId} board={board} owner={node} input={input} target={targets?.get(input.assetId)} open={open} />)}</ol> })
  else if (frame) rows.push({ label: t('canvas.detail.references'), value: t('canvas.detail.unused') })
  return rows
}

function mediaDetails(
  node: CanvasMedia,
  meta: MediaMeta | undefined,
  job: MediaJobRecord | null | undefined,
  messages: readonly ChatMessage[],
  models: readonly CanvasModelCatalogEntry[]
): { rows: ImageDetailRow[]; prompt?: string; generated: boolean } {
  const { result } = node
  const item = result.items[0]
  const receipt = mediaReceiptDetails(messages, result, item, node.mediaKind, models)
  const snap = job?.snapshot
  const prompt = snap?.prompt?.trim() || receipt.prompt
  const generated = Boolean(item.mediaJobId || job || receipt.prompt || receipt.model || receipt.operation)

  const rows: ImageDetailRow[] = [
    { label: t('canvas.detail.fileName'), value: item.name },
    { label: t('canvas.detail.format'), value: <span title={item.mimeType}>{node.format.toUpperCase()}</span> },
    { label: t('canvas.detail.fileSize'), value: <span title={t('canvas.detail.bytesTitle', { bytes: formatInteger(item.size) })}>{formatSize(item.size)}</span> }
  ]

  const width = meta?.width ?? item.width ?? job?.outputAsset?.width
  const height = meta?.height ?? item.height ?? job?.outputAsset?.height
  if (node.mediaKind === 'video' && width && height) {
    rows.push({ label: t('canvas.detail.resolution'), value: `${width} × ${height}` })
  }

  const durationMs = meta?.durationSec !== undefined && Number.isFinite(meta.durationSec) && meta.durationSec > 0
    ? Math.round(meta.durationSec * 1000)
    : (item.durationMs ?? job?.outputAsset?.durationMs)
  const durationLabel = formatMediaDurationLabel(durationMs)
  if (durationLabel) rows.push({ label: t('canvas.detail.duration'), value: durationLabel })

  if (snap?.modelId) {
    const matched = models.find(m => m.id === snap.modelRecordId)
    const label = matched?.displayName?.trim() || snap.modelId
    const title = label !== snap.modelId ? t('canvas.model.id', { id: snap.modelId }) : undefined
    rows.push({ label: t('canvas.detail.modelUsed'), value: title ? <span title={title}>{label}</span> : label })
  } else if (receipt.model) {
    rows.push({ label: t('canvas.detail.modelUsed'), value: receipt.model.title ? <span title={receipt.model.title}>{receipt.model.label}</span> : receipt.model.label })
  }

  const op = snap?.operation ?? job?.operation ?? receipt.operation
  if (op) rows.push({ label: t('canvas.detail.operation'), value: OPERATION_LABEL_KEYS[op] ? t(OPERATION_LABEL_KEYS[op]) : op })

  const paramsSource = snap?.params && Object.keys(snap.params).length ? snap.params : receipt.params
  if (paramsSource) {
    const pairs = Object.entries(paramsSource)
      .filter(([k, v]) => k !== 'extraParams' && v !== undefined && v !== null && v !== '')
      .slice(0, 8)
      .map(([k, v]) => t('canvas.detail.paramPair', {
        label: PARAM_LABEL_KEYS[k] ? t(PARAM_LABEL_KEYS[k]) : k,
        value: typeof v === 'boolean' ? (v ? t('canvas.common.yes') : t('canvas.common.no')) : String(v)
      }))
    if (pairs.length) rows.push({ label: t('canvas.detail.params'), value: pairs.join(' · ') })
  }

  if (snap?.inputs?.length) {
    rows.push({
      label: t('canvas.detail.inputAssets', { count: snap.inputs.length }),
      value: <ol>{snap.inputs.map(input => <li key={`${input.port}:${input.assetId}`}>{INPUT_PORT_LABEL_KEYS[input.port] ? t(INPUT_PORT_LABEL_KEYS[input.port]) : input.port} · {input.name}</li>)}</ol>
    })
  }

  const published = formatTimestamp(result.publishedAt)
  if (published) rows.push({ label: t('canvas.detail.publishedAt'), value: published })

  const jobDurationMs = job?.finishedAt && job.createdAt && job.finishedAt >= job.createdAt
    ? job.finishedAt - job.createdAt
    : receipt.toolDurationMs
  const jobDuration = formatElapsedDuration(jobDurationMs)
  if (jobDuration) rows.push({ label: node.mediaKind === 'video' ? t('canvas.detail.videoDuration') : t('canvas.detail.audioDuration'), value: jobDuration })

  const turn = imageTurnDetails(messages, result)
  const turnDuration = formatElapsedDuration(turn.durationMs)
  if (turnDuration) rows.push({ label: t('canvas.detail.turnDuration'), value: turnDuration })
  if (turn.tokens !== undefined) {
    rows.push({
      label: t('canvas.detail.turnTokens'),
      value: <span title={t('canvas.detail.tokenTitleMedia')}>{formatInteger(turn.tokens)}{turn.partialTokens ? t('canvas.detail.partialTokens') : ''}</span>
    })
  }

  return { rows, prompt, generated }
}

const mediaFrameLabel = (state: CanvasMediaFrame['state']): string => t(`canvas.mediaFrameState.${state}`)
const mediaKindLabel = (kind: CanvasMediaFrame['mediaKind']): string => kind === 'video' ? t('canvas.kind.video') : t('canvas.kind.audio')

function mediaFrameDetails(node: CanvasMediaFrame): ImageDetailRow[] {
  return [
    { label: t('canvas.detail.type'), value: mediaKindLabel(node.mediaKind) },
    { label: t('canvas.detail.status'), value: mediaFrameLabel(node.state) },
    ...(node.error ? [{ label: t('canvas.detail.reason'), value: <ErrorText message={node.error} fallback={t('canvas.detail.mediaGenFailed')} /> }] : [])
  ]
}

function FrameContents({ node, visible, selected, onRemove }: { node: CanvasImageFrame; visible: boolean; selected: boolean; onRemove?: () => void }): JSX.Element {
  const t = useT()
  return <><div className="session-canvas__frame-body" title={node.error ? errorSummary(node.error, t('canvas.detail.imageGenFailed')) : undefined}>
    {node.state === 'running' || node.state === 'succeeded' ? <Spinner size={21}/> : <Icon name="image" size={22}/>}
    <span>{frameLabel(node.state)}</span>
  </div><div className="session-canvas__caption"><Icon name="image" size={14}/><span>{t('canvas.caption.frameIndex', { index: node.index })}</span>
    {visible && onRemove && <RemoveButton className={selected ? undefined : 'session-canvas__more'} onRemove={onRemove} />}</div></>
}

function MediaFrameContents({ node, visible, selected, onRemove }: { node: CanvasMediaFrame; visible: boolean; selected: boolean; onRemove?: () => void }): JSX.Element {
  const t = useT()
  const kind = mediaKindLabel(node.mediaKind), icon = node.mediaKind === 'video' ? 'video' : 'music'
  return <><div className="session-canvas__frame-body" title={node.error ? errorSummary(node.error, t('canvas.detail.mediaGenFailed')) : undefined}>
    {node.state === 'running' || node.state === 'succeeded' ? <Spinner size={21}/> : <Icon name={icon} size={22}/>}
    <span>{mediaFrameLabel(node.state)}</span>
  </div><div className="session-canvas__caption"><Icon name={icon} size={14}/><span>{kind} · {mediaFrameLabel(node.state)}</span>
    {visible && onRemove && <RemoveButton className={selected ? undefined : 'session-canvas__more'} onRemove={onRemove} />}</div></>
}

function RemoveButton({ onRemove, className }: { onRemove: () => void; className?: string }): JSX.Element {
  const t = useT()
  return <button type="button" className={className ? `session-canvas__node-action ${className}` : 'session-canvas__node-action'} aria-label={t('canvas.card.removeAria')} title={t('canvas.card.removeTitle')} onClick={onRemove}><Icon name="close" size={14} /></button>
}

function ImageContents({ node, visible, lod, prewarm, moving, onOpen, onDecode, onRemove, onMenu }: {
  node: CanvasImage; visible: boolean; lod: CanvasLod; prewarm: boolean; moving: boolean; onOpen: () => void;
  onDecode: ImageDecoded; onRemove: () => void; onMenu: (el: HTMLElement) => void
}): JSX.Element {
  const t = useT()
  const item = node.result.items[0]
  const [warmWhenIdle, setWarmWhenIdle] = useState(false)
  useEffect(() => {
    if (visible) return
    if (moving) return
    const timer = window.setTimeout(() => setWarmWhenIdle(true), 180)
    return () => window.clearTimeout(timer)
  }, [visible, moving])
  const fetchMissing = visible || (!moving && warmWhenIdle)
  return <>
    {prewarm ? <NodeImage key={imageKey(node)} node={node} visible={visible} lod={lod} moving={moving} fetchMissing={fetchMissing} onDecode={onDecode} onOpen={onOpen} /> : null}
    {visible && node.input && <span className="session-canvas__reference-badge">{t('canvas.card.referenceBadge')}</span>}
    {visible && <div className="session-canvas__floating-actions">
      <button type="button" className="session-canvas__glass-btn session-canvas__original" data-open-original aria-label={t('canvas.card.viewOriginalAria', { name: item.name })} title={t('canvas.imageState.viewOriginal')} onClick={onOpen}><Icon name="magnify" size={14} /></button>
      <button type="button" className="session-canvas__glass-btn session-canvas__more" aria-haspopup="menu" aria-label={t('canvas.card.imageActionsAria', { name: item.name })} title={t('canvas.card.imageActions')} onClick={e => onMenu(e.currentTarget)}><Icon name="dots-horizontal" size={15} /></button>
      <button type="button" className="session-canvas__glass-btn" aria-label={t('canvas.card.removeAria')} title={t('canvas.card.removeTitle')} onClick={onRemove}><Icon name="close" size={14} /></button>
    </div>}
    <div className="session-canvas__hover-caption" title={item.name}>
      <span className="session-canvas__hover-title">{imageCaption(node)}</span>
      <span className="session-canvas__hover-meta">{formatSize(item.size)}</span>
    </div>
  </>
}

interface CanvasMediaContentsProps {
  node: CanvasMedia; visible: boolean; mediaReady: boolean
  positions: Map<string, number>
  onMeta: (node: CanvasMedia, meta: MediaMeta) => void
  playback: CanvasPlayback
  onPreview?: () => void; onRemove: () => void; onMenu: (el: HTMLElement) => void
}

function retainCanvasCardFocus(button: HTMLButtonElement): void {
  if (document.activeElement === button) button.closest<HTMLElement>('[data-node-id]')?.focus({ preventScroll: true })
}

function VideoContents({ node, visible, mediaReady, positions, onMeta, playback, onPreview, onRemove, onMenu }: CanvasMediaContentsProps): JSX.Element {
  const t = useT()
  const item = node.result.items[0]
  const { src, loading, error, current, retry } = useCanvasMediaSource(node, visible, mediaReady)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const positionKey = mediaItemKey(node)
  const [decodeFailed, setDecodeFailed] = useState('')
  const failure = error || (src && decodeFailed === src ? t('canvas.card.videoPlayFailed') : '')

  const attachVideo = useCallback((element: HTMLVideoElement | null): void => {
    const previous = videoRef.current
    if (previous && previous !== element) {
      previous.pause()
      previous.removeAttribute('src')
      previous.load()
    }
    videoRef.current = element
  }, [])

  return <VideoPlayer
    className="session-canvas__video"
    name={item.name}
    details={`${node.format.toUpperCase()} · ${formatSize(item.size)}`}
    src={visible && !failure ? src : undefined}
    durationSec={item.durationMs === undefined ? undefined : item.durationMs / 1000}
    videoLabel={t('canvas.card.videoLabel', { name: item.name })}
    onVideoRef={attachVideo}
    onMetadata={video => {
      const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined
      const position = positions.get(positionKey) ?? 0
      if (position > 0 && (!duration || position < duration)) video.currentTime = position
      onMeta(node, { width: video.videoWidth || undefined, height: video.videoHeight || undefined, durationSec: duration })
    }}
    onPositionChange={video => {
      if (Number.isFinite(video.currentTime)) positions.set(positionKey, video.currentTime)
    }}
    onTogglePlayback={video => {
      const ticket = playback.request()
      if (video.paused || video.ended) playback.play(video, ticket, t('canvas.card.videoDirectPlayFailed'))
      else video.pause()
    }}
    onError={() => setDecodeFailed(src ?? '')}
    fallback={<div className="session-canvas__image-state" role="status">
      {failure ? <>
        <span>{failure}</span>
        {visible && current && <button type="button" onClick={event => {
          retainCanvasCardFocus(event.currentTarget)
          setDecodeFailed('')
          retry()
        }}>{t('canvas.card.reload')}</button>}
      </> : loading ? <><Spinner size={16} /><span>{t('canvas.card.loadingVideo')}</span></> : <><Icon name="video" size={22} /><span>{node.format.toUpperCase()}</span></>}
    </div>}
    actions={visible && <div className="session-canvas__floating-actions">
      <button type="button" className="session-canvas__glass-btn" aria-haspopup="dialog" aria-label={t('canvas.card.previewAria', { name: item.name })} title={t('canvas.card.openPreviewDownload')} disabled={!onPreview} onClick={onPreview}><Icon name="magnify" size={14} /></button>
      <button type="button" className="session-canvas__glass-btn session-canvas__more" aria-haspopup="menu" aria-label={t('canvas.card.videoActionsAria', { name: item.name })} title={t('canvas.card.videoActions')} onClick={e => onMenu(e.currentTarget)}><Icon name="dots-horizontal" size={15} /></button>
      <button type="button" className="session-canvas__glass-btn" aria-label={t('canvas.card.removeAria')} title={t('canvas.card.removeTitle')} onClick={onRemove}><Icon name="close" size={14} /></button>
    </div>}
  />
}

function AudioContents({ node, visible, mediaReady, positions, onMeta, playback, onPreview, onRemove, onMenu }: CanvasMediaContentsProps): JSX.Element {
  const t = useT()
  const item = node.result.items[0]
  const { src, loading, error, current, retry } = useCanvasMediaSource(node, visible, mediaReady)
  const audioRef = useRef<HTMLAudioElement>(null)
  const positionReady = useRef(false)
  const positionKey = mediaItemKey(node)
  const setAudioRef = useCallback((element: HTMLAudioElement | null): void => {
    const previous = audioRef.current
    if (!element && previous) {
      if (positionReady.current && Number.isFinite(previous.currentTime)) positions.set(positionKey, previous.currentTime)
      previous.pause()
      previous.removeAttribute('src')
      previous.load()
    }
    positionReady.current = false
    audioRef.current = element
  }, [positionKey, positions])
  const [decodeFailed, setDecodeFailed] = useState('')
  const pendingPlay = useRef<number | null>(null)

  useEffect(() => {
    if (error || !mediaReady) pendingPlay.current = null
  }, [error, mediaReady])

  useEffect(() => {
    const ticket = pendingPlay.current, el = audioRef.current
    if (ticket !== null && src && el) {
      pendingPlay.current = null
      playback.play(el, ticket, t('canvas.card.audioDirectPlayFailed'))
    }
  }, [src, playback, t])

  const failure = error || (src && decodeFailed === src ? t('canvas.card.audioPlayFailed') : '')

  return (
    <div className="session-canvas__audio-card">
      <AudioPlayer name={item.name} details={`${node.format.toUpperCase()} · ${formatSize(item.size)}`} compact visible={visible}
        src={failure ? undefined : src} loading={!failure && loading} durationSec={item.durationMs === undefined ? undefined : item.durationMs / 1000}
        audioLabel={t('canvas.card.audioLabel', { name: item.name })} onAudioRef={setAudioRef}
        onMetadata={audio => {
          const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : undefined
          const position = positions.get(positionKey) ?? 0
          if (position > 0 && (!duration || position < duration)) audio.currentTime = position
          positionReady.current = true
          onMeta(node, { durationSec: duration })
        }}
        onPositionChange={audio => {
          if (positionReady.current && Number.isFinite(audio.currentTime)) positions.set(positionKey, audio.currentTime)
        }}
        onTogglePlayback={audio => {
          const ticket = playback.request()
          if (!audio) {
            if (loading) pendingPlay.current = ticket
          } else if (audio.paused || audio.ended) playback.play(audio, ticket, t('canvas.card.audioDirectPlayFailed'))
          else audio.pause()
        }}
        onError={() => { pendingPlay.current = null; if (src) setDecodeFailed(src) }}
        fallback={failure ? <div className="session-canvas__audio-error" role="status">
          <span>{failure}</span>
          {current && <button type="button" tabIndex={visible ? 0 : -1} onClick={event => {
            retainCanvasCardFocus(event.currentTarget)
            pendingPlay.current = null
            setDecodeFailed('')
            retry()
          }}>{t('canvas.common.retry')}</button>}
        </div> : null} />
      {visible && (
        <div className="session-canvas__audio-actions">
          <button type="button" className="session-canvas__node-action" aria-haspopup="dialog" aria-label={t('canvas.card.previewAria', { name: item.name })} title={t('canvas.card.openPreviewDownload')} disabled={!onPreview} onClick={onPreview}><Icon name="magnify" size={14} /></button>
          <button type="button" className="session-canvas__node-action session-canvas__more" aria-haspopup="menu" aria-label={t('canvas.card.audioActionsAria', { name: item.name })} title={t('canvas.card.audioActions')} onClick={e => onMenu(e.currentTarget)}><Icon name="dots-horizontal" size={14} /></button>
          <RemoveButton onRemove={onRemove} />
        </div>
      )}
    </div>
  )
}

function MediaContents(props: CanvasMediaContentsProps): JSX.Element {
  return props.node.mediaKind === 'video' ? <VideoContents {...props} /> : <AudioContents {...props} />
}

function NoteContents({ board, node, visible, selected, onRemove, onPrepare }: { board: CanvasBoard; node: CanvasNote; visible: boolean; selected: boolean; onRemove: () => void; onPrepare: (text: string) => void }): JSX.Element {
  const t = useT()
  return <>
    <div className="session-canvas__note-title" data-note-handle title={t('canvas.card.noteDragTitle')}><Icon name="pencil" size={14} /><span>{t('canvas.kind.note')}</span>{selected && <RemoveButton onRemove={onRemove} />}</div>
    <textarea aria-label={t('canvas.card.noteContentAria')} tabIndex={visible ? 0 : -1} placeholder={t('canvas.card.notePlaceholder')} value={node.text} maxLength={MAX_NOTE_LENGTH} onChange={event => board.typeNote(node.id, event.currentTarget.value)} onBlur={() => board.flush()} />
    {selected && <button type="button" aria-label={t('canvas.card.notePrepareAria')} className="session-canvas__prepare" title={t('canvas.card.notePrepareTitle')} disabled={!node.text.trim()} onClick={() => onPrepare(node.text.trim())}><Icon name="sparkles" size={13} /><span>{t('canvas.card.notePrepare')}</span><Icon name="chevron-right" size={12} /></button>}
  </>
}

const EMPTY_CARD_VIEW: CardView = { lod: 1, visibility: 0 }
const edgeKey = (from: string, to: string): string => JSON.stringify([from, to])

const CanvasLinks = memo(function CanvasLinks({ links, marker, register, selected }: {
  selected?: string
  links: ReturnType<typeof canvasImageLinks>; marker: string; register: (id: string, element: SVGPathElement | null) => void
}): JSX.Element | null {
  if (!links.length) return null
  return <svg className="session-canvas__links" width="1" height="1" aria-hidden="true">
    <defs><marker id={marker} viewBox="0 0 9 8" markerWidth="9" markerHeight="8" refX="8" refY="4" orient="auto" markerUnits="userSpaceOnUse"><path d="M0 0 8 4 0 8 1.7 4Z" /></marker></defs>
    {links.map(({ from, to }) => {
      const id = edgeKey(from.id, to.id)
      return <path key={id} ref={element => register(id, element)} data-canvas-edge="" data-from={from.id} data-to={to.id}
        data-related={selected ? from.id === selected || to.id === selected : undefined}
        markerEnd={`url(#${marker})`} d={canvasEdgePath(from, to)} />
    })}
  </svg>
})

const HOVER_INSPECT_DELAY_MS = 1500
const HOVER_INSPECT_LEAVE_MS = 150

type InspectableNode = CanvasImage | CanvasMedia | CanvasImageFrame | CanvasMediaFrame
function isInspectableNode(node: CanvasNode | undefined): node is InspectableNode {
  return Boolean(node && (node.kind === 'image-frame' || node.kind === 'media-frame' || node.kind === 'image' || node.kind === 'media'))
}

type MenuNode = CanvasImage | CanvasMedia | CanvasImageFrame | CanvasMediaFrame
const CanvasNodeCard = memo(function CanvasNodeCard({ board, node, view, frameZoom, selected, multiSelected, mediaReady, playback,
  register, onFocus, onHoverStart, onHoverEnd, onOpenImage, onOpenMedia, onDecode, onMediaMeta, onRemove, onMenu, onPrepare, dragging, wheelMoving, positions }: {
  board: CanvasBoard; node: CanvasNode; view: CardView; frameZoom?: number; selected: boolean; multiSelected: boolean;
  mediaReady: boolean; playback: CanvasPlayback; register: (id: string, element: HTMLElement | null) => void;
  positions: Map<string, number>
  onFocus: (id: string) => void; onHoverStart: (id: string) => void; onHoverEnd: (id: string) => void
  onOpenImage: (id: string) => void; onOpenMedia: (node: CanvasMedia) => void;
  onDecode: ImageDecoded; onMediaMeta: (node: CanvasMedia, meta: MediaMeta) => void;
  onRemove: (id: string) => void; onMenu: (node: MenuNode | null, x: number, y: number, anchor?: HTMLElement) => void;
  onPrepare: (text: string) => void
  dragging: boolean
  wheelMoving: boolean
}): JSX.Element {
  const t = useT()
  const [editingNote, setEditingNote] = useState(false)
  const [activatedMedia, setActivatedMedia] = useState(false)
  const visible = view.visibility === 2, lod = editingNote && view.lod === 0 ? 1 : view.lod
  const moving = dragging || wheelMoving
  if (node.kind === 'media' && visible && lod !== 0 && !activatedMedia) setActivatedMedia(true)
  else if (node.kind === 'media' && !visible && activatedMedia) setActivatedMedia(false)
  const saveElement = useCallback((element: HTMLElement | null) => register(node.id, element), [register, node.id])
  const remove = (): void => onRemove(node.id)
  const openMenu = (anchor: HTMLElement): void => {
    if (node.kind === 'note') return
    const rect = anchor.getBoundingClientRect()
    onMenu(node, rect.left, rect.bottom + 3, anchor)
  }
  const canSingleMenu = node.kind === 'image' || node.kind === 'media' ||
    (node.kind === 'image-frame' && isRemovableImageFrame(node)) || (node.kind === 'media-frame' && isRemovableMediaFrame(node))
  const groupMenu = multiSelected && selected
  const style: CSSProperties & { '--canvas-zoom'?: number } = {
    left: node.x, top: node.y, width: node.width, height: node.height, '--canvas-zoom': frameZoom
  }
  return <article ref={saveElement} className={`session-canvas__node${selected ? ' is-selected' : ''}`} style={style} role="group" tabIndex={visible ? 0 : -1}
    aria-label={node.kind === 'image' ? t('canvas.card.imageNodeAria', { name: node.result.items[0].name }) : node.kind === 'image-frame' ? t('canvas.card.frameNodeAria', { index: node.index, state: frameLabel(node.state) })
      : node.kind === 'media-frame' ? t('canvas.card.mediaFrameNodeAria', { kind: mediaKindLabel(node.mediaKind), state: mediaFrameLabel(node.state) })
        : node.kind === 'media' ? t('canvas.card.mediaNodeAria', { kind: mediaKindLabel(node.mediaKind), name: node.result.items[0].name }) : t('canvas.kind.note')}
    aria-description={node.kind === 'image' ? imageSourceDescription(node) : undefined} data-canvas-node={node.kind} data-node-id={node.id} data-canvas-lod={lod}
    data-media-kind={node.kind === 'media' || node.kind === 'media-frame' ? node.mediaKind : undefined}
    data-media-tool-id={node.kind === 'media-frame' ? node.toolCallId : undefined}
    data-media-status={node.kind === 'media-frame' ? node.state : undefined}
    data-frame-index={node.kind === 'image-frame' ? node.index : node.kind === 'image' ? node.result.items[0].imageFrame?.index : undefined}
    data-frame-status={node.kind === 'image-frame' ? node.state : node.kind === 'image' && node.result.items[0].imageFrame ? 'succeeded' : undefined}
    data-image-role={node.kind === 'image' ? node.input ? 'input' : 'output' : undefined}
    onPointerEnter={node.kind !== 'note' ? event => { if (event.pointerType !== 'touch') onHoverStart(node.id) } : undefined}
    onPointerLeave={node.kind !== 'note' ? event => { if (event.pointerType !== 'touch') onHoverEnd(node.id) } : undefined}
    onContextMenu={groupMenu || canSingleMenu ? event => {
      event.preventDefault(); event.stopPropagation()
      onMenu(!groupMenu && node.kind !== 'note' ? node : null, event.clientX, event.clientY)
    } : undefined}
    onFocus={event => {
      if (node.kind === 'note' && event.target instanceof HTMLTextAreaElement) setEditingNote(true)
      onFocus(node.id)
    }} onBlur={node.kind === 'note' ? event => {
      if (event.target instanceof HTMLTextAreaElement) setEditingNote(false)
    } : undefined}>
    {node.kind === 'media' ? activatedMedia && <div className="session-canvas__media-content">
      <MediaContents key={mediaItemKey(node)} node={node} visible={visible && lod !== 0} mediaReady={mediaReady} positions={positions}
        onMeta={onMediaMeta} playback={playback} onPreview={mediaReady ? () => onOpenMedia(node) : undefined} onRemove={remove} onMenu={openMenu} />
    </div> : lod !== 0 && (node.kind === 'image' ? <ImageContents node={node} visible={visible} lod={lod} prewarm={view.visibility > 0} moving={moving}
      onOpen={() => onOpenImage(node.id)} onDecode={onDecode} onRemove={remove} onMenu={openMenu} />
      : node.kind === 'image-frame' ? (view.visibility > 0 && <FrameContents node={node} visible={visible} selected={selected && !multiSelected && visible}
        onRemove={isRemovableImageFrame(node) ? remove : undefined} />)
        : node.kind === 'media-frame' ? (view.visibility > 0 && <MediaFrameContents node={node} visible={visible} selected={selected && !multiSelected && visible}
          onRemove={isRemovableMediaFrame(node) ? remove : undefined} />)
          : (view.visibility > 0 || editingNote) && <NoteContents board={board} node={node} selected={selected && !multiSelected && visible} visible={visible}
          onRemove={remove} onPrepare={onPrepare} />)}
  </article>
})

/** Drag and wheel previews belong to the viewport. Commit only the finished motion so moving a pointer doesn't continually serialize every note. */
export const SessionCanvas = memo(function SessionCanvas({ board, sessionId, getMessages, detailsVersion = 0, onPrepare, onAttach, imageEditBaseStatus, mediaReady, positions }: {
  board: CanvasBoard; sessionId: string; getMessages: () => readonly ChatMessage[]; detailsVersion?: number; onPrepare: (text: string) => void
  onAttach: (result: FinalResult, role?: 'base') => Promise<void>; imageEditBaseStatus: 'checking' | 'supported' | 'unavailable'; mediaReady: boolean
  positions: Map<string, number>
}): JSX.Element {
  const { t, locale } = useI18n()
  const state = useSyncExternalStore(board.subscribe, board.snapshot)
  const nodeIndex = useMemo(() => new CanvasNodeIndex<CanvasNode>().setNodes(state.nodes), [state.nodes])
  const spatial = useMemo(() => {
    const index = new CanvasSpatialIndex<CanvasNode>()
    index.setNodes(state.nodes)
    return index
  }, [state.nodes])
  const [focusedNode, setFocusedNode] = useState<string | null>(null)
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [openedMedia, setOpenedMedia] = useState<{ board: CanvasBoard; source: number; id: string } | null>(null)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const imageMeasures = useMemo(() => ({ known: new Map<string, Size>(), pending: new Map<string, { key: string; size: Size }>() }), [board, source])
  const imageMeasureFrame = useRef<number | undefined>(undefined)
  const [, renderImageDetails] = useState(0)
  useLayoutEffect(() => () => {
    if (imageMeasureFrame.current !== undefined) cancelAnimationFrame(imageMeasureFrame.current)
    imageMeasureFrame.current = undefined
    imageMeasures.pending.clear()
  }, [imageMeasures])
  const [mediaMeta, setMediaMeta] = useState<Readonly<Record<string, MediaMeta>>>({})
  // Card contents unmount offscreen; the provider retains progress across workspaces.
  const mediaPositions = positions
  const [jobCache, setJobCache] = useState<Readonly<Record<string, { status: 'loading' | 'ready' | 'error'; job?: MediaJobRecord }>>>({})
  const requestedJobs = useRef(new Map<string, symbol>())
  useLayoutEffect(() => () => requestedJobs.current.clear(), [board, source, mediaReady])
  const playbackTicket = useRef(0)
  const activePlayback = useRef<HTMLMediaElement | null>(null)
  const pendingPlayback = useRef<HTMLMediaElement | null>(null)
  const playback = useMemo<CanvasPlayback>(() => ({
    request() {
      const ticket = ++playbackTicket.current
      pendingPlayback.current?.pause()
      pendingPlayback.current = null
      return ticket
    },
    play(element, ticket, failure) {
      if (ticket !== playbackTicket.current || !element.isConnected) return
      pendingPlayback.current = element
      void element.play().then(() => {
        if (ticket !== playbackTicket.current) return
        pendingPlayback.current = null
        if (!element.isConnected) { element.pause(); return }
        const previous = activePlayback.current
        if (previous !== element) previous?.pause()
        activePlayback.current = element
      }, () => {
        if (ticket !== playbackTicket.current) return
        pendingPlayback.current = null
        if (element.isConnected) toast.warning(failure)
      })
    }
  }), [])

  const pauseCanvasMedia = useCallback((): void => {
    playback.request()
    activePlayback.current?.pause()
    activePlayback.current = null
  }, [playback])
  useLayoutEffect(() => pauseCanvasMedia, [board, source, mediaReady, pauseCanvasMedia])

  const onDecode = useCallback<ImageDecoded>((node, size) => {
    if (!size.width || !size.height) return
    const key = imageKey(node)
    const previous = imageMeasures.pending.get(node.id)?.size ?? imageMeasures.known.get(key)
    if (previous?.width === size.width && previous.height === size.height) return
    imageMeasures.pending.set(node.id, { key, size })
    if (imageMeasureFrame.current !== undefined) return
    imageMeasureFrame.current = requestAnimationFrame(() => {
      imageMeasureFrame.current = undefined
      const snapshot = board.snapshot(), sizes = new Map<string, Size>()
      let inspectChanged = false
      for (const card of snapshot.nodes) {
        const pendingSize = imageMeasures.pending.get(card.id)
        if (card.kind !== 'image' || !pendingSize || imageKey(card) !== pendingSize.key) continue
        imageMeasures.known.set(pendingSize.key, pendingSize.size)
        sizes.set(card.id, pendingSize.size)
        inspectChanged ||= snapshot.selection === card.id && snapshot.selectedIds.length === 1
      }
      imageMeasures.pending.clear()
      if (imageMeasures.known.size > MAX_CANVAS_NODES * 2) {
        const live = new Set(snapshot.nodes.flatMap(card => card.kind === 'image' ? [imageKey(card)] : []))
        for (const key of imageMeasures.known.keys()) if (!live.has(key)) imageMeasures.known.delete(key)
      }
      board.fitVisualAspects(sizes)
      if (inspectChanged) renderImageDetails(n => n + 1)
    })
  }, [board, imageMeasures])

  const onMediaMeta = useCallback((node: CanvasMedia, meta: MediaMeta): void => {
    if (node.mediaKind === 'video' && meta.width && meta.height) board.fitVisualAspect(node.id, meta.width, meta.height)
    const key = mediaItemKey(node)
    setMediaMeta(previous => {
      const curr = previous[key]
      if (curr?.width === meta.width && curr?.height === meta.height && curr?.durationSec === meta.durationSec) return previous
      return { ...previous, [key]: { ...curr, ...meta } }
    })
  }, [board])

  const marker = `canvas-arrow-${useId().replace(/[^a-z0-9_-]/gi, '')}`
  const previousNodes = useRef<readonly CanvasNode[]>([])
  const previousLinks = useRef<ReturnType<typeof canvasImageLinks>>([])
  const links = useMemo(() => {
    const moved = canvasLinksAfterMove(previousNodes.current, state.nodes, previousLinks.current)
    previousNodes.current = state.nodes
    previousLinks.current = moved ?? canvasImageLinks(state.nodes)
    return previousLinks.current
  }, [state.nodes])
  useLayoutEffect(() => () => { previousNodes.current = []; previousLinks.current = [] }, [board])
  const shortcutTitles = useMemo(() => canvasShortcutTitles(isMacPlatform()), [locale])
  const [menu, setMenu] = useState<CanvasMenu | null>(null)
  const menuSeq = useRef(0)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const shortcutsButton = useRef<HTMLButtonElement>(null)
  const shortcutsOrigin = useRef<{ source: 'button' | 'keyboard'; element: HTMLElement | null }>({ source: 'button', element: null })
  const [toolMode, setToolMode] = useState<'pan' | 'select'>('pan')
  const [spaceHeld, setSpaceHeld] = useState(false)
  const canvasRoot = useRef<HTMLElement>(null)
  const viewport = useRef<HTMLDivElement>(null), [size, setSize] = useState<Size>({ width: 0, height: 0 })
  const world = useRef<HTMLDivElement>(null), grid = useRef<HTMLDivElement>(null), marqueeRect = useRef<HTMLDivElement>(null)
  const inspector = useRef<HTMLElement>(null), zoomLabel = useRef<HTMLOutputElement>(null)
  const zoomOut = useRef<HTMLButtonElement>(null), zoomIn = useRef<HTMLButtonElement>(null)
  const nodeElements = useRef(new Map<string, HTMLElement>()), edgeElements = useRef(new Map<string, SVGPathElement>())
  const paintedNodes = useRef(new Set<string>()), paintedEdges = useRef(new Set<string>())
  const overviewCanvas = useRef<HTMLCanvasElement>(null), overview = useRef<CanvasOverview | null>(null)
  const registerNode = useCallback((id: string, element: HTMLElement | null): void => {
    if (element) {
      nodeElements.current.set(id, element)
      if (element.contains(document.activeElement)) setFocusedNode(id)
    } else nodeElements.current.delete(id)
  }, [])
  const registerEdge = useCallback((id: string, element: SVGPathElement | null): void => {
    if (element) edgeElements.current.set(id, element)
    else edgeElements.current.delete(id)
  }, [])
  const viewCache = useMemo(() => ({ value: new Map<string, CardView>() as ReadonlyMap<string, CardView> }), [board])
  const [cardViews, setCardViews] = useState<ReadonlyMap<string, CardView>>(() => new Map())
  const pending = useRef<Preview | null>(null), draw = useRef<(next: Preview | null) => void>(() => {})
  const gesture = useRef<Gesture | null>(null), [dragging, setDragging] = useState(false)
  const [wheelMoving, setWheelMoving] = useState(false), wheelTimer = useRef<number | undefined>(undefined)
  const [cameraMoving, setCameraMoving] = useState(false)
  const [draggedIds, setDraggedIds] = useState<ReadonlySet<string>>(new Set())
  const [suppressInspector, setSuppressInspector] = useState(false)
  const [hoveredInspectId, setHoveredInspectId] = useState<string | null>(null)
  const hoveredInspectIdRef = useRef<string | null>(null)
  hoveredInspectIdRef.current = hoveredInspectId
  const hoveredCandidateRef = useRef<string | null>(null)
  const hoverShowTimer = useRef<number | undefined>(undefined)
  const hoverHideTimer = useRef<number | undefined>(undefined)
  const hoverBlockedRef = useRef(false)
  hoverBlockedRef.current = Boolean(menu || expandedId || dragging || wheelMoving)
  const clearHoverTimers = useCallback((): void => {
    if (hoverShowTimer.current !== undefined) { window.clearTimeout(hoverShowTimer.current); hoverShowTimer.current = undefined }
    if (hoverHideTimer.current !== undefined) { window.clearTimeout(hoverHideTimer.current); hoverHideTimer.current = undefined }
  }, [])
  const clearHoverInspect = useCallback((): void => {
    clearHoverTimers()
    hoveredCandidateRef.current = null
    setHoveredInspectId(null)
  }, [clearHoverTimers])
  const startHoverInspect = useCallback((id: string): void => {
    if (hoverHideTimer.current !== undefined) { window.clearTimeout(hoverHideTimer.current); hoverHideTimer.current = undefined }
    if (gesture.current || hoverBlockedRef.current) return
    if (hoveredInspectIdRef.current === id) {
      if (hoverShowTimer.current !== undefined) { window.clearTimeout(hoverShowTimer.current); hoverShowTimer.current = undefined }
      hoveredCandidateRef.current = id
      return
    }
    if (hoverShowTimer.current !== undefined) window.clearTimeout(hoverShowTimer.current)
    hoveredCandidateRef.current = id
    hoverShowTimer.current = window.setTimeout(() => {
      hoverShowTimer.current = undefined
      if (gesture.current || hoverBlockedRef.current || hoveredCandidateRef.current !== id) return
      setHoveredInspectId(id)
    }, HOVER_INSPECT_DELAY_MS)
  }, [])
  const endHoverInspect = useCallback((id: string): void => {
    if (hoveredCandidateRef.current === id) {
      hoveredCandidateRef.current = null
      if (hoverShowTimer.current !== undefined) { window.clearTimeout(hoverShowTimer.current); hoverShowTimer.current = undefined }
    }
    if (hoveredInspectIdRef.current === id) {
      if (hoverHideTimer.current !== undefined) window.clearTimeout(hoverHideTimer.current)
      hoverHideTimer.current = window.setTimeout(() => {
        hoverHideTimer.current = undefined
        setHoveredInspectId(current => (current === id ? null : current))
      }, HOVER_INSPECT_LEAVE_MS)
    }
  }, [])
  const enterInspector = useCallback((): void => {
    if (hoverHideTimer.current !== undefined) { window.clearTimeout(hoverHideTimer.current); hoverHideTimer.current = undefined }
  }, [])
  const leaveInspector = useCallback((): void => {
    const id = hoveredInspectIdRef.current
    if (!id) return
    if (hoverHideTimer.current !== undefined) window.clearTimeout(hoverHideTimer.current)
    hoverHideTimer.current = window.setTimeout(() => {
      hoverHideTimer.current = undefined
      setHoveredInspectId(current => (current === id ? null : current))
    }, HOVER_INSPECT_LEAVE_MS)
  }, [])
  useEffect(() => clearHoverInspect, [board, clearHoverInspect])
  useEffect(() => {
    if (menu || expandedId || dragging || wheelMoving) clearHoverInspect()
  }, [menu, expandedId, dragging, wheelMoving, clearHoverInspect])
  const frame = useRef<number | undefined>(undefined), commitTimer = useRef<number | undefined>(undefined)
  const focusNewNote = useRef(false), suppressDoubleClick = useRef(0), suppressFocusSelect = useRef(false)
  const [undoBoard, setUndoBoard] = useState<CanvasBoard | null>(null)
  const [previousBoard, setPreviousBoard] = useState(board)
  if (previousBoard !== board) {
    setPreviousBoard(board); setCardViews(new Map()); setDragging(false); setDraggedIds(new Set()); setWheelMoving(false); setCameraMoving(false); setUndoBoard(null); setMenu(null); setShortcutsOpen(false); setExpandedId(null); setToolMode('pan'); setSpaceHeld(false); setMediaMeta({}); setSuppressInspector(false); setHoveredInspectId(null)
  }
  const activeMedia = openedMedia?.board === board && openedMedia.source === source && mediaReady
    ? state.nodes.find((node): node is CanvasMedia => node.kind === 'media' && node.id === openedMedia.id) : undefined
  if (openedMedia && !activeMedia) setOpenedMedia(null)
  const openMedia = useCallback((node: CanvasMedia): void => {
    if (mediaReady && source === getEngineSource()) {
      pauseCanvasMedia()
      setShortcutsOpen(false)
      setOpenedMedia({ board, source, id: node.id })
    }
  }, [board, source, mediaReady, pauseCanvasMedia])
  const closeMedia = (): void => {
    if (document.fullscreenElement?.classList.contains('video-player--viewer')) {
      void document.exitFullscreen().catch(() => toast.warning(t('canvas.toast.exitFullscreenFailed')))
    } else setOpenedMedia(null)
  }
  const center = (): CanvasPoint => ({ x: size.width / 2, y: size.height / 2 })
  const selectedIds = state.selectedIds
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const multiSelected = selectedIds.length >= 2
  const menuTarget = menu?.board === board && menu.kind === 'single'
    ? state.nodes.find((n): n is CanvasImage | CanvasImageFrame | CanvasMediaFrame | CanvasMedia =>
      n.id === menu.node.id && (n.kind === 'image' || n.kind === 'media' ||
        (n.kind === 'image-frame' && isRemovableImageFrame(n)) || (n.kind === 'media-frame' && isRemovableMediaFrame(n))))
    : undefined
  if (menu?.board === board && (menu.kind === 'multi' ? !multiSelected : !menuTarget)) setMenu(null)

  const focusWithoutSelect = useCallback((target: HTMLElement | null | undefined): void => {
    if (!target) return
    suppressFocusSelect.current = true
    try { target.focus({ preventScroll: true }) } finally { suppressFocusSelect.current = false }
  }, [])
  const openShortcuts = useCallback((origin: 'button' | 'keyboard'): void => {
    const active = document.activeElement
    const returnTarget = origin === 'keyboard'
      ? (active instanceof HTMLElement && canvasRoot.current?.contains(active) ? active : viewport.current)
      : shortcutsButton.current
    shortcutsOrigin.current = { source: origin, element: returnTarget }
    setMenu(null)
    setShortcutsOpen(true)
  }, [])
  const closeShortcuts = useCallback((reason: CanvasShortcutsCloseReason): void => {
    setShortcutsOpen(false)
    if (reason === 'outside') return
    if (reason === 'toggle-button') {
      focusWithoutSelect(shortcutsButton.current)
      return
    }
    const { source: origin, element } = shortcutsOrigin.current
    if (origin === 'keyboard') {
      const reusable = element && element.isConnected && element.tabIndex >= 0 && element.getClientRects().length > 0 && !element.closest('[inert], [hidden], [aria-hidden="true"]')
      focusWithoutSelect(reusable ? element : viewport.current)
    } else {
      focusWithoutSelect(shortcutsButton.current?.isConnected ? shortcutsButton.current : viewport.current)
    }
  }, [focusWithoutSelect])
  const paint = useCallback((next: Preview): void => {
    pending.current = next
    if (frame.current !== undefined) return
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined
      const live = pending.current
      draw.current(live)
      if (live?.kind === 'marquee') selectMarquee(live, spatial)
    })
  }, [spatial])
  const settle = useCallback((commit: boolean, updateView = true): void => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current)
    if (commitTimer.current !== undefined) window.clearTimeout(commitTimer.current)
    frame.current = undefined; commitTimer.current = undefined
    const last = pending.current; pending.current = null
    if (!last) return
    if (commit) {
      if (last.kind === 'camera') last.board.setCamera(last.camera)
      else if (last.kind === 'nodes') {
        const updates = new Map<string, CanvasPoint>()
        for (const [id, origin] of last.origins) updates.set(id, { x: origin.x + last.delta.x, y: origin.y + last.delta.y })
        last.board.moveMany(updates)
      } else if (updateView) selectMarquee(last, spatial)
    }
    if (updateView) draw.current(null)
  }, [spatial])
  const commitSoon = useCallback((): void => {
    if (commitTimer.current !== undefined) window.clearTimeout(commitTimer.current)
    commitTimer.current = window.setTimeout(() => settle(true), 140)
  }, [settle])
  useEffect(() => {
    if (!spaceHeld) return
    const release = (): void => setSpaceHeld(false)
    const onKeyUp = (event: globalThis.KeyboardEvent): void => { if (event.code === 'Space' || event.key === ' ') release() }
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', release)
    return () => { window.removeEventListener('keyup', onKeyUp); window.removeEventListener('blur', release) }
  }, [spaceHeld])
  useLayoutEffect(() => {
    const element = viewport.current
    if (!element) return
    const measure = (): void => {
      const { clientWidth: width, clientHeight: height } = element
      setSize(previous => previous.width === width && previous.height === height ? previous : { width, height })
    }
    measure(); const observer = new ResizeObserver(measure); observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    // These events may precede pointerup, blur, the next animation frame or the note save timer.
    const finish = (updateView: boolean): void => {
      const active = gesture.current; gesture.current = null
      if (active?.capture.hasPointerCapture(active.id)) active.capture.releasePointerCapture(active.id)
      settle(true, updateView)
      board.flush(updateView)
      if (updateView) { setDragging(false); setDraggedIds(new Set()); setCameraMoving(false) }
    }
    const pageHide = (): void => finish(true)
    const visibility = (): void => { if (document.visibilityState === 'hidden') finish(true) }
    window.addEventListener('beforeunload', pageHide)
    window.addEventListener('pagehide', pageHide)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      window.removeEventListener('beforeunload', pageHide)
      window.removeEventListener('pagehide', pageHide)
      document.removeEventListener('visibilitychange', visibility)
      finish(false)
    }
  }, [board, settle])
  useLayoutEffect(() => {
    const element = viewport.current, node = state.nodes.find(item => item.id === state.selection)
    const autoFit = state.fitLineageOnReveal === state.reveal
    if (!element || (!node && !autoFit) || !size.width || !size.height || !board.consumeReveal(state.reveal)) return
    // A result can arrive during a drag or zoom. The active pointer always owns the viewport.
    if (gesture.current || pending.current) return
    // Ordinary camera commits must not force layout merely to discover that there is no reveal request.
    if (!element.getClientRects().length) return
    if (autoFit) { board.setCamera(fitCamera(state.nodes, size), true); return }
    if (!node) return
    const view = state.camera, x = view.x + node.x * view.zoom, y = view.y + node.y * view.zoom
    const tooSmall = Math.min(node.width, node.height) * view.zoom < 64 || (focusNewNote.current && view.zoom < 0.8)
    const tooLarge = node.width * view.zoom > size.width - 24 || node.height * view.zoom > size.height - 104
    if (tooSmall || x < 12 || y < 52 || x + node.width * view.zoom > size.width - 12 || y + node.height * view.zoom > size.height - 52) {
      board.setCamera(centerCamera({ ...view, zoom: tooSmall || tooLarge ? fitCamera([node], size).zoom : view.zoom }, node, size), true)
    }
  }, [board, state.reveal, state.fitLineageOnReveal, state.selection, state.nodes, state.camera, size])
  useLayoutEffect(() => {
    if (!focusNewNote.current || !state.selection || cardViews.get(state.selection)?.visibility !== 2) return
    const textarea = nodeElements.current.get(state.selection)?.querySelector('textarea')
    if (!textarea) return
    focusNewNote.current = false
    textarea.focus({ preventScroll: true })
  }, [cardViews, state.selection])
  useEffect(() => {
    const element = viewport.current
    if (!element) return
    const wheel = (event: WheelEvent): void => {
      if (gesture.current || (!(event.ctrlKey || event.metaKey) && event.target instanceof Element && event.target.closest('textarea'))) return
      dismissOutsideOverlays(event.target instanceof Node ? event.target : null)
      event.preventDefault()
      const live = pending.current, cam = live?.board === board && live.kind === 'camera' ? live.camera : board.snapshot().camera
      const rect = element.getBoundingClientRect(), unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1
      const dx = event.deltaX * unit, dy = event.deltaY * unit
      const next = !event.ctrlKey && !event.metaKey && (event.shiftKey || Math.abs(dx) > Math.abs(dy))
        ? { ...cam, x: cam.x - (event.shiftKey && !dx ? dy : dx), y: cam.y - (event.shiftKey ? 0 : dy) }
        : zoomCamera(cam, { x: event.clientX - rect.left, y: event.clientY - rect.top }, cam.zoom * Math.exp(-Math.max(-240, Math.min(240, dy)) * (event.ctrlKey ? 0.008 : 0.003)))
      if (live?.kind === 'nodes') settle(true)
      setWheelMoving(true)
      if (wheelTimer.current !== undefined) window.clearTimeout(wheelTimer.current)
      wheelTimer.current = window.setTimeout(() => {
        wheelTimer.current = undefined
        setWheelMoving(false)
      }, 180)
      paint({ board, kind: 'camera', camera: next })
      commitSoon()
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => {
      element.removeEventListener('wheel', wheel)
      if (wheelTimer.current !== undefined) window.clearTimeout(wheelTimer.current)
      wheelTimer.current = undefined
    }
  }, [board, paint, settle, commitSoon])

  const nodeElement = (id: string): HTMLElement | null => nodeElements.current.get(id) ?? null
  const zoom = (factor: number): void => { settle(true); const cam = board.snapshot().camera; board.setCamera(zoomCamera(cam, center(), cam.zoom * factor)) }
  const fit = (): void => { settle(true); board.setCamera(fitCamera(board.snapshot().nodes, size)) }
  const addNote = (): void => {
    settle(true); focusNewNote.current = true
    try { board.addNote() } catch (error) { focusNewNote.current = false; toast.warning(error instanceof Error ? error.message : t('canvas.toast.addNoteFailed')) }
  }
  const removeIds = useCallback((ids: readonly string[]): void => {
    if (!ids.length) return
    settle(true)
    const { removed, skipped } = board.removeMany(ids)
    if (removed > 0) {
      setUndoBoard(board)
      viewport.current?.focus({ preventScroll: true })
      if (skipped > 0) toast.info(t('canvas.toast.removedWithSkipped', { removed, skipped }))
    } else if (skipped > 0) {
      toast.info(t('canvas.toast.cannotRemoveGenerating'))
    }
  }, [board, settle, t])
  const remove = useCallback((id: string): void => removeIds([id]), [removeIds])
  const focusNode = useCallback((id: string): void => {
    setFocusedNode(id)
    if (!suppressFocusSelect.current && !gesture.current) {
      setSuppressInspector(false)
      if (!board.snapshot().selectedIds.includes(id)) board.select(id)
    }
  }, [board])
  const openImage = useCallback((id: string): void => {
    setShortcutsOpen(false)
    setExpandedId(id)
  }, [])
  const openMenu = useCallback((node: MenuNode | null, x: number, y: number, anchor?: HTMLElement): void => {
    settle(true)
    setShortcutsOpen(false)
    const seq = ++menuSeq.current
    if (!node) { setMenu({ board, kind: 'multi', x, y, seq }); return }
    if (!anchor) board.select(node.id)
    setMenu(previous => anchor && previous?.board === board && previous.kind === 'single' && previous.node.id === node.id && previous.anchor === anchor
      ? null : { board, kind: 'single', node, x, y, anchor, seq, materialTarget: currentMaterialTarget(source, sessionId) })
  }, [board, settle, source, sessionId])
  const undo = (): void => { try { board.undoRemove(); setUndoBoard(null) } catch (error) { toast.warning(error instanceof Error ? error.message : t('canvas.toast.undoFailed')) } }
  const arrangeSelected = (): void => {
    const ids = board.snapshot().selectedIds
    if (ids.length < 2) return
    settle(true)
    board.arrange(ids)
    const next = board.snapshot()
    const moved = next.nodes.filter(n => ids.includes(n.id))
    if (moved.length && size.width > 0 && size.height > 0) {
      const view = next.camera
      const minX = Math.min(...moved.map(n => n.x)), minY = Math.min(...moved.map(n => n.y))
      const maxX = Math.max(...moved.map(n => n.x + n.width)), maxY = Math.max(...moved.map(n => n.y + n.height))
      const sx1 = view.x + minX * view.zoom, sy1 = view.y + minY * view.zoom
      const sx2 = view.x + maxX * view.zoom, sy2 = view.y + maxY * view.zoom
      if (sx2 < 24 || sx1 > size.width - 24 || sy2 < 56 || sy1 > size.height - 24) {
        board.setCamera(centerCamera(view, { x: minX, y: minY, width: maxX - minX, height: maxY - minY }, size))
      }
    }
  }
  const start = (event: PointerEvent<HTMLDivElement>): void => {
    const element = event.currentTarget, target = event.target
    if (wasDismissedByOverlay(event.nativeEvent)) { event.preventDefault(); return }
    if (!event.isPrimary || (event.button !== 0 && event.button !== 1) || !(target instanceof Element) || !element.contains(target) || gesture.current) return
    settle(true)
    const snap = board.snapshot()
    const temporaryPan = event.button === 0 && spaceHeld
    const shell = target.closest<HTMLElement>('[data-node-id]')
    const node = event.button === 0 && !temporaryPan && shell ? nodeIndex.get(shell.dataset.nodeId) : undefined
    clearHoverInspect()
    if (node) {
      const isInteractiveTarget = Boolean(target.closest(interactive) || (node.kind === 'note' && shell?.dataset.canvasLod !== '0' && !target.closest('[data-note-handle]')))
      const toggleMod = event.ctrlKey || event.metaKey || event.shiftKey
      if (toggleMod && !isInteractiveTarget) {
        event.preventDefault()
        board.toggleSelection(node.id)
        focusWithoutSelect(shell)
        return
      }
      const inMulti = snap.selectedIds.length > 1 && snap.selectedIds.includes(node.id)
      // Defer the detail popover until pointerup without movement so pressing to drag never flashes or drags it along.
      if (!isInteractiveTarget) setSuppressInspector(true)
      if (!inMulti || isInteractiveTarget) board.select(node.id)
      if (isInteractiveTarget) return
      event.preventDefault()
      const dragIds = inMulti ? snap.selectedIds : [node.id]
      const origins = new Map<string, CanvasPoint>()
      for (const id of dragIds) {
        const item = nodeIndex.get(id)
        if (item) origins.set(id, { x: item.x, y: item.y })
      }
      const rect = element.getBoundingClientRect()
      const capture = shell || element
      gesture.current = {
        id: event.pointerId, capture, kind: 'nodes',
        start: { x: event.clientX, y: event.clientY },
        viewportRect: { left: rect.left, top: rect.top },
        camera: snap.camera, origins,
        narrowOnClick: inMulti ? node.id : undefined, moved: false, primary: true
      }
      focusWithoutSelect(capture)
      // The image element itself may unmount when a drag takes it out of view.
      capture.setPointerCapture(event.pointerId)
      return
    }
    if (event.button === 0 && target.closest(interactive)) return
    event.preventDefault()
    const rect = element.getBoundingClientRect()
    const marquee = event.button === 0 && !spaceHeld && (event.shiftKey || toolMode === 'select')
    const additive = marquee && (event.ctrlKey || event.metaKey)
    gesture.current = {
      id: event.pointerId, capture: element, kind: marquee ? 'marquee' : 'pan',
      start: { x: event.clientX, y: event.clientY },
      viewportRect: { left: rect.left, top: rect.top },
      camera: snap.camera, origins: new Map(),
      additive, baseSelection: additive ? snap.selectedIds : [],
      moved: false, primary: event.button === 0 && !temporaryPan
    }
    element.focus({ preventScroll: true })
    element.setPointerCapture(event.pointerId)
  }
  const move = (event: PointerEvent<HTMLDivElement>): void => {
    const g = gesture.current
    if (!g || g.id !== event.pointerId) return
    const dx = event.clientX - g.start.x, dy = event.clientY - g.start.y
    if (!g.moved && Math.hypot(dx, dy) < 3) return
    if (!g.moved) { g.moved = true; setDragging(true); if (g.kind === 'nodes') setDraggedIds(new Set(g.origins.keys())); if (g.kind === 'pan') setCameraMoving(true) }
    if (g.kind === 'nodes') {
      paint({
        board, kind: 'nodes',
        origins: g.origins,
        delta: { x: dx / g.camera.zoom, y: dy / g.camera.zoom }
      })
    } else if (g.kind === 'pan') {
      paint({ board, kind: 'camera', camera: { ...g.camera, x: g.camera.x + dx, y: g.camera.y + dy } })
    } else {
      const x1 = g.start.x - g.viewportRect.left, y1 = g.start.y - g.viewportRect.top
      const x2 = event.clientX - g.viewportRect.left, y2 = event.clientY - g.viewportRect.top
      const left = Math.min(x1, x2), top = Math.min(y1, y2)
      const width = Math.abs(x2 - x1), height = Math.abs(y2 - y1)
      paint({ board, kind: 'marquee', rect: { left, top, width, height }, camera: g.camera,
        baseSelection: g.additive ? g.baseSelection ?? [] : [] })
    }
  }
  const end = (event: PointerEvent<HTMLDivElement>, cancel: boolean): void => {
    const g = gesture.current
    if (!g || g.id !== event.pointerId) return
    if (!cancel) move(event)
    gesture.current = null
    if (!cancel && !g.moved) {
      if (g.kind === 'nodes') {
        setSuppressInspector(false)
        if (g.narrowOnClick) board.select(g.narrowOnClick)
      } else if (g.primary && !g.additive) {
        setSuppressInspector(false)
        board.select(null)
      }
    }
    if (g.moved) suppressDoubleClick.current = performance.now() + 350
    settle(!cancel || document.visibilityState === 'hidden'); setDragging(false); setDraggedIds(new Set()); setCameraMoving(false)
  }
  const keys = (event: KeyboardEvent<HTMLElement>): void => {
    const el = event.target
    if (!(el instanceof Element) || !event.currentTarget.contains(el) || event.nativeEvent.isComposing || event.altKey) return
    const { selection, selectedIds: currentIds, nodes } = board.snapshot(), node = nodeIndex.get(selection)
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      if (currentIds.length >= 2 && node) {
        const bounds = nodeElement(node.id)?.getBoundingClientRect()
        if (bounds) { event.preventDefault(); event.stopPropagation(); setShortcutsOpen(false); setMenu({ board, kind: 'multi', x: bounds.left + 8, y: bounds.top + 8, seq: ++menuSeq.current }) }
        return
      }
      if (node && (node.kind === 'image' || node.kind === 'media' ||
        (node.kind === 'image-frame' && isRemovableImageFrame(node)) || (node.kind === 'media-frame' && isRemovableMediaFrame(node)))) {
        const bounds = nodeElement(node.id)?.getBoundingClientRect()
        if (bounds) { event.preventDefault(); event.stopPropagation(); openMenu(node, bounds.left + 8, bounds.top + 8) }
        return
      }
    }
    if (el.closest(interactive)) {
      if (event.key === 'Escape' && node && el.closest('[data-node-id]') === nodeElement(node.id)) {
        event.preventDefault(); event.stopPropagation()
        if (node.kind === 'note') nodeElement(node.id)?.focus({ preventScroll: true })
        else { board.select(null); viewport.current?.focus({ preventScroll: true }) }
      } else if (el.matches('textarea') && event.key === 'Enter' && (event.ctrlKey || event.metaKey) && node?.kind === 'note' && node.text.trim()) { event.preventDefault(); event.stopPropagation(); board.flush(); onPrepare(node.text.trim()) }
      return
    }
    if (event.ctrlKey || event.metaKey) {
      const lower = event.key.toLowerCase()
      if (!event.shiftKey && lower === 'z' && undoBoard === board) { event.preventDefault(); event.stopPropagation(); undo() }
      else if (!event.shiftKey && lower === 'a' && nodes.length) { event.preventDefault(); event.stopPropagation(); board.selectAll() }
      return
    }
    if (event.code === 'Space' || event.key === ' ') {
      if (!event.repeat) setSpaceHeld(true)
      event.preventDefault(); event.stopPropagation()
      return
    }
    if (event.key === '?') {
      if (shortcutsOpen) closeShortcuts('keyboard')
      else openShortcuts('keyboard')
      event.preventDefault(); event.stopPropagation()
      return
    }
    const lower = event.key.toLowerCase()
    if (!event.shiftKey && lower === 'v') { setToolMode('select'); event.preventDefault(); event.stopPropagation(); return }
    if (!event.shiftKey && lower === 'h') { setToolMode('pan'); event.preventDefault(); event.stopPropagation(); return }
    const step = event.shiftKey ? 32 : 8
    const delta = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, number[]>)[event.key]
    if (delta) {
      if (gesture.current) return
      const [dx, dy] = delta
      const live = pending.current?.board === board ? pending.current : null
      if (currentIds.length) {
        const moving = live?.kind === 'nodes' && live.origins.size === currentIds.length && currentIds.every(id => live.origins.has(id)) ? live : null
        if (!moving) settle(true)
        const origins = moving?.origins ?? new Map(currentIds.flatMap(id => {
          const node = nodeIndex.get(id)
          return node ? [[id, { x: node.x, y: node.y }] as const] : []
        }))
        paint({ board, kind: 'nodes', origins, delta: { x: (moving?.delta.x ?? 0) + dx * step, y: (moving?.delta.y ?? 0) + dy * step } })
      } else {
        if (live?.kind === 'nodes') settle(true)
        const cam = live?.kind === 'camera' ? live.camera : board.snapshot().camera
        paint({ board, kind: 'camera', camera: { ...cam, x: cam.x - dx * step * 4, y: cam.y - dy * step * 4 } })
      }
      commitSoon()
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && currentIds.length) removeIds(currentIds)
    else if (event.key === 'Escape' && currentIds.length) { board.select(null); viewport.current?.focus({ preventScroll: true }) }
    else if (event.key === '+' || event.key === '=') zoom(1.25)
    else if (event.key === '-') zoom(0.8)
    else if (event.key === '0') fit()
    else if (event.key === 'Enter' && currentIds.length === 1 && node) {
      const item = nodeElement(node.id)
      if (node.kind === 'note') item?.querySelector('textarea')?.focus({ preventScroll: true })
      else if (node.kind === 'image') openImage(node.id)
      else if (node.kind === 'media') openMedia(node)
    } else return
    event.preventDefault(); event.stopPropagation()
  }
  const { models } = useModels()
  const selectedNode = selectedIds.length === 1 ? nodeIndex.get(selectedIds[0]) : undefined
  const selectedInspect = isInspectableNode(selectedNode) ? selectedNode : undefined
  const hoveredNode = hoveredInspectId ? nodeIndex.get(hoveredInspectId) : undefined
  const hoveredInspect = isInspectableNode(hoveredNode) ? hoveredNode : undefined
  const inspect = hoveredInspect ?? selectedInspect
  const inspectMediaJobId = inspect?.kind === 'media' ? inspect.result.items[0].mediaJobId : undefined
  const inspectJobKey = inspectMediaJobId ? JSON.stringify([source, sessionId, inspectMediaJobId]) : ''
  const inspectJobEntry = mediaReady && inspectJobKey ? jobCache[inspectJobKey] : undefined

  useEffect(() => {
    if (!mediaReady || !inspectMediaJobId || requestedJobs.current.has(inspectJobKey)) return
    const request = Symbol()
    requestedJobs.current.set(inspectJobKey, request)
    const current = (): boolean => source === getEngineSource() && requestedJobs.current.get(inspectJobKey) === request
    setJobCache(prev => ({ ...prev, [inspectJobKey]: { status: 'loading' } }))
    void getMediaJob(sessionId, inspectMediaJobId)
      .then(job => {
        if (current()) setJobCache(prev => ({ ...prev, [inspectJobKey]: { status: 'ready', job } }))
      })
      .catch(() => {
        if (!current()) return
        requestedJobs.current.delete(inspectJobKey)
        setJobCache(prev => ({ ...prev, [inspectJobKey]: { status: 'error' } }))
      })
  }, [inspectMediaJobId, inspectJobKey, sessionId, source, mediaReady])

  const inspectSize = inspect?.kind === 'image' ? imageMeasures.known.get(imageKey(inspect)) : undefined
  const inspectResult = inspect && (inspect.kind === 'image' || inspect.kind === 'media') ? inspect.result : undefined
  const inspectMessages = useMemo(() => {
    if (!inspectResult) return [] as readonly ChatMessage[]
    void detailsVersion
    return getMessages().filter(message =>
      (message.id === inspectResult.assistantMessageId && message.finalResult?.sessionId === inspectResult.sessionId) ||
      (message.role === 'assistant' &&
        (message.conversationId ?? message.run?.turnId) === inspectResult.turnId &&
        (message.runId ?? message.run?.runId) === inspectResult.runId)
    )
  }, [inspectResult, getMessages, detailsVersion])
  const targets = useMemo(() => inspect?.kind === 'image' && inspect.result.imageInputs?.length
    ? canvasReferenceTargets(state.nodes, inspect) : undefined, [inspect, state.nodes])
  const imageDetailsList = useMemo(() => inspect && (inspect.kind === 'image' || inspect.kind === 'image-frame')
    ? imageDetails(inspect, inspectSize, inspectMessages, models, board, openImage, targets) : [],
    [inspect, inspectSize, inspectMessages, models, locale, board, openImage, targets])
  const mediaFrameDetailsList = useMemo(() => inspect?.kind === 'media-frame' ? mediaFrameDetails(inspect) : [], [inspect, locale])
  const mediaInspectInfo = useMemo(() => inspect?.kind === 'media'
    ? mediaDetails(inspect, mediaMeta[mediaItemKey(inspect)], inspectJobEntry?.job, inspectMessages, models)
    : undefined, [inspect, mediaMeta, inspectJobEntry?.job, inspectMessages, models, locale])
  const removableSelectedCount = useMemo(() => {
    if (!multiSelected) return 0
    return state.nodes.reduce((count, node) => count + (selectedSet.has(node.id) && isRemovableNode(node) ? 1 : 0), 0)
  }, [multiSelected, state.nodes, selectedSet])
  const skippedSelectedCount = multiSelected ? selectedIds.length - removableSelectedCount : 0
  const omitted = [state.omittedImages ? t('canvas.omitted.images', { count: state.omittedImages }) : '', state.omittedMedia ? t('canvas.omitted.media', { count: state.omittedMedia }) : ''].filter(Boolean).join(t('canvas.common.listSep'))
  const omittedNotice = useDismissedValue(omitted || null, sessionId)
  const visibleLinks = useMemo(() => {
    if (links.length <= 24 || size.width <= 0 || size.height <= 0) return links
    const clipped = canvasVisibleLinks(links, state.camera, size)
    if (clipped.length === links.length) return links
    const kept = new Set(clipped)
    for (const edge of links) {
      if (kept.has(edge)) continue
      if (
        (cardViews.get(edge.from.id)?.visibility ?? 0) > 0 ||
        (cardViews.get(edge.to.id)?.visibility ?? 0) > 0 ||
        // A marquee may select thousands of cards; only a single selection retains offscreen links.
        !multiSelected && (selectedSet.has(edge.from.id) || selectedSet.has(edge.to.id))
      ) {
        clipped.push(edge)
      }
    }
    return clipped
  }, [links, state.camera, size, cardViews, selectedSet, multiSelected])
  const geometry = useMemo(() => {
    const nodes = new Map(state.nodes.map(node => [node.id, node]))
    const incident = new Map<string, typeof links>()
    const edges = new Map(links.map(edge => [edgeKey(edge.from.id, edge.to.id), edge]))
    for (const edge of links) for (const id of [edge.from.id, edge.to.id]) {
      const list = incident.get(id)
      if (list) list.push(edge)
      else incident.set(id, [edge])
    }
    return { nodes, edges, incident }
  }, [state.nodes, links])
  const inspectorMounted = Boolean(!menu && !expandedId && (hoveredInspect ? !dragging && !wheelMoving : selectedInspect && !suppressInspector))
  const closeInspector = (): void => {
    const activeId = inspect?.id
    clearHoverInspect()
    if (activeId && selectedInspect?.id === activeId) board.select(null)
    viewport.current?.focus({ preventScroll: true })
  }
  useLayoutEffect(() => {
    draw.current = next => {
      const live = next?.board === board ? next : null
      const snapshot = board.snapshot(), cam = live?.kind === 'camera' ? live.camera : snapshot.camera
      if (!overview.current && overviewCanvas.current && world.current) overview.current = new CanvasOverview(overviewCanvas.current, world.current)
      const overviewPreview = live?.kind === 'camera' || live?.kind === 'nodes' ? live : null
      const showOverview = overviewPreview !== null && shouldUseCanvasOverview(snapshot.nodes, cardViews, overviewPreview)
      if (!showOverview) overview.current?.restoreAfterFrame()
      if (world.current) {
        const transform = `translate(${cam.x}px, ${cam.y}px) scale(${cam.zoom})`
        if (world.current.style.transform !== transform) world.current.style.transform = transform
      }
      if (grid.current) {
        const scale = cam.zoom * 2 ** Math.round(Math.log2(1 / cam.zoom)), dot = 24 * scale
        const offset = (value: number): number => ((value + 24) % dot + dot) % dot - dot
        const transform = `translate(${offset(cam.x)}px, ${offset(cam.y)}px) scale(${scale})`
        if (grid.current.style.transform !== transform) grid.current.style.transform = transform
      }
      const percent = `${Math.round(cam.zoom * 100)}%`
      if (zoomLabel.current && zoomLabel.current.textContent !== percent) zoomLabel.current.textContent = percent
      if (zoomOut.current) zoomOut.current.disabled = cam.zoom <= MIN_ZOOM
      if (zoomIn.current) zoomIn.current.disabled = cam.zoom >= MAX_ZOOM

      if (showOverview && overviewPreview) {
        overview.current?.paint(snapshot.nodes, cam, overviewPreview, size, nodeElements.current)
        return
      }
      const moved = live?.kind === 'nodes' ? live.origins : null
      if (moved || paintedNodes.current.size) {
        const nodes = snapshot.nodes === state.nodes ? geometry.nodes : new Map(snapshot.nodes.map(node => [node.id, node]))
        const reset = new Set(paintedNodes.current), dirtyEdges = new Set(paintedEdges.current)
        paintedNodes.current.clear(); paintedEdges.current.clear()
        for (const id of moved?.keys() ?? []) { reset.add(id); paintedNodes.current.add(id) }
        for (const id of reset) {
          const node = nodes.get(id), element = nodeElements.current.get(id)
          if (node && element) {
            const at = previewPoint(node, live)
            element.style.left = `${at.x}px`; element.style.top = `${at.y}px`
          }
          for (const { from, to } of geometry.incident.get(id) ?? []) {
            const key = edgeKey(from.id, to.id)
            dirtyEdges.add(key)
            if (moved?.has(id)) paintedEdges.current.add(key)
          }
        }
        for (const id of dirtyEdges) {
          const edge = geometry.edges.get(id), element = edgeElements.current.get(id)
          const from = edge && nodes.get(edge.from.id), to = edge && nodes.get(edge.to.id)
          if (from && to && element) element.setAttribute('d', canvasEdgePath({ ...from, ...previewPoint(from, live) }, { ...to, ...previewPoint(to, live) }))
        }
      }
      if (marqueeRect.current) {
        marqueeRect.current.hidden = live?.kind !== 'marquee'
        if (live?.kind === 'marquee') {
          const { left, top, width, height } = live.rect
          Object.assign(marqueeRect.current.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` })
        }
      }
      const views = canvasCardViews(snapshot.nodes, cam, size, viewCache.value, node => previewPoint(node, live), spatial, draggedIds)
      if (views !== viewCache.value) { viewCache.value = views; setCardViews(views) }
      const panel = inspector.current
      if (panel) {
        const at = inspect && previewPoint(inspect, live)
        const wideImage = inspect?.kind === 'image-frame' || (inspect?.kind === 'image' && !inspect.input && isGeneratedImageOutput(inspect.result, inspect.result.items[0]))
        const box = at && inspect && views.get(inspect.id)?.lod !== 0 ? canvasInspectorPosition({
          x: cam.x + at.x * cam.zoom, y: cam.y + at.y * cam.zoom, width: inspect.width * cam.zoom, height: inspect.height * cam.zoom
        }, size.width, size.height, 0, inspect.kind === 'media' && inspect.mediaKind === 'video' ? cam.zoom : undefined, wideImage) : undefined
        if (!box && panel.contains(document.activeElement)) viewport.current?.focus({ preventScroll: true })
        panel.hidden = !box
        if (box) Object.assign(panel.style, { left: `${box.left}px`, width: `${box.width}px`, maxHeight: `${box.maxHeight}px`,
          top: box.top === undefined ? '' : `${box.top}px`, bottom: box.bottom === undefined ? '' : `${box.bottom}px` })
      }
    }
    draw.current(pending.current)
  }, [board, state.nodes, state.camera, geometry, size, viewCache, inspect, inspectorMounted, spatial, draggedIds, cardViews])
  useLayoutEffect(() => () => overview.current?.restore(), [board])
  const selectModeActive = toolMode === 'select' && !spaceHeld
  const renderedNodes = windowCanvasNodes(state.nodes, cardViews, node => ({
    // A marquee may select the whole board without making every offscreen card live.
    // The focused drag anchor owns pointer capture and must remain mounted.
    selected: !multiSelected && selectedSet.has(node.id),
    focused: focusedNode === node.id,
    expanded: expandedId === node.id
  }))
  return <section ref={canvasRoot} className="session-canvas" aria-label={t('canvas.aria.root')} onKeyDown={keys} onKeyUp={event => { if (event.code === 'Space' || event.key === ' ') setSpaceHeld(false) }}>
    <div ref={viewport} className={`session-canvas__viewport${dragging ? ' is-dragging' : ''}${cameraMoving || wheelMoving ? ' is-camera-moving' : ''}${selectModeActive ? ' is-select-mode' : ''}`} data-testid="ai-canvas-viewport" tabIndex={0} aria-label={t('canvas.aria.workspace')}
      onPointerDown={start} onPointerMove={move} onPointerUp={e => end(e, false)} onPointerCancel={e => end(e, true)} onLostPointerCapture={e => end(e, true)}
      onDoubleClick={event => {
        const target = event.target
        if (spaceHeld || performance.now() < suppressDoubleClick.current || !(target instanceof Element) || !event.currentTarget.contains(target) || target.closest(interactive)) return
        const imgId = target.closest<HTMLElement>('[data-canvas-node="image"]')?.dataset.nodeId
        if (imgId) { openImage(imgId); return }
        const mediaId = target.closest<HTMLElement>('[data-canvas-node="media"]')?.dataset.nodeId
        if (mediaId) {
          const mediaNode = board.snapshot().nodes.find((n): n is CanvasMedia => n.kind === 'media' && n.id === mediaId)
          if (mediaNode) openMedia(mediaNode)
        }
      }}>
      <div ref={grid} className="session-canvas__grid" aria-hidden="true" />
      <div ref={world} className="session-canvas__world">
        <CanvasLinks links={visibleLinks} marker={marker} register={registerEdge} selected={selectedInspect?.id} />
        {renderedNodes.map(node => <CanvasNodeCard key={node.id} board={board} node={node} view={cardViews.get(node.id) ?? EMPTY_CARD_VIEW}
          frameZoom={node.kind === 'image-frame' || node.kind === 'media-frame' ? state.camera.zoom : undefined} selected={selectedSet.has(node.id)}
          multiSelected={multiSelected && selectedSet.has(node.id)} mediaReady={mediaReady} playback={playback} register={registerNode}
          onFocus={focusNode} onHoverStart={startHoverInspect} onHoverEnd={endHoverInspect} onOpenImage={openImage} onOpenMedia={openMedia} onDecode={onDecode} onMediaMeta={onMediaMeta}
          onRemove={remove} onMenu={openMenu} onPrepare={onPrepare} dragging={(cardViews.get(node.id) ?? EMPTY_CARD_VIEW).lod !== 0 && dragging} wheelMoving={(cardViews.get(node.id) ?? EMPTY_CARD_VIEW).lod !== 0 && wheelMoving} positions={mediaPositions} />)}
      </div>
      <canvas ref={overviewCanvas} hidden className="session-canvas__drag-lod0-overview" data-testid="canvas-drag-lod0-overview" aria-hidden="true" />
      <div ref={marqueeRect} hidden className="session-canvas__marquee" data-testid="canvas-marquee" aria-hidden="true" />
      {!state.nodes.length && <div className="session-canvas__empty"><div className="session-canvas__empty-art" aria-hidden="true"><i><Icon name="image" size={25} /></i><i><Icon name="pencil" size={20} /></i></div>
        <strong>{t('canvas.empty.title')}</strong><span>{t('canvas.empty.description')}</span></div>}
    </div>
    {inspectorMounted && inspect && (inspect.kind === 'media' ? (
        <CanvasPromptInspector
          key={inspect.id}
          title={inspect.mediaKind === 'video'
            ? (mediaInspectInfo?.generated ? t('canvas.inspector.videoTitleWithPrompt') : t('canvas.inspector.videoDetails'))
            : (mediaInspectInfo?.generated ? t('canvas.inspector.audioTitleWithPrompt') : t('canvas.inspector.audioDetails'))}
          detailsLabel={inspect.mediaKind === 'video' ? t('canvas.inspector.videoDetails') : t('canvas.inspector.audioDetails')}
          showPrompt={Boolean(mediaInspectInfo?.generated || mediaInspectInfo?.prompt)}
          emptyPromptText={inspectJobEntry?.status === 'error' ? t('canvas.inspector.loadDetailError')
            : inspect.mediaKind === 'video' ? t('canvas.inspector.emptyVideoPrompt') : t('canvas.inspector.emptyAudioPrompt')}
          loading={inspectJobEntry?.status === 'loading'}
          details={mediaInspectInfo?.rows ?? []}
          text={mediaInspectInfo?.prompt}
          panelRef={inspector}
          onPointerEnter={enterInspector}
          onPointerLeave={leaveInspector}
          onClose={closeInspector} />
      ) : inspect.kind === 'media-frame' ? (
        <CanvasPromptInspector
          key={inspect.id}
          title={t('canvas.inspector.mediaFrameTitle', { kind: mediaKindLabel(inspect.mediaKind) })}
          detailsLabel={t('canvas.inspector.mediaFrameDetails', { kind: mediaKindLabel(inspect.mediaKind) })}
          details={mediaFrameDetailsList}
          text={inspect.prompt}
          emptyPromptText={t('canvas.inspector.emptyMediaFramePrompt', { kind: mediaKindLabel(inspect.mediaKind) })}
          panelRef={inspector}
          onPointerEnter={enterInspector}
          onPointerLeave={leaveInspector}
          onClose={closeInspector} />
      ) : (
        <CanvasPromptInspector
          key={inspect.id}
          planned={inspect.kind === 'image-frame' && (inspect.state === 'queued' || inspect.state === 'skipped')}
          showPrompt={inspect.kind === 'image-frame' || (!inspect.input && isGeneratedImageOutput(inspect.result, inspect.result.items[0]))}
          wideImage
          details={imageDetailsList}
          text={inspect.kind === 'image-frame' ? inspect.prompt : inspect.result.items[0].imageFrame?.prompt ?? inspect.legacyPrompt}
          panelRef={inspector}
          onPointerEnter={enterInspector}
          onPointerLeave={leaveInspector}
          onClose={closeInspector} />
      ))}
    <div className="session-canvas__tools" role="group" aria-label={t('canvas.aria.tools')}>
      <button type="button" className={toolMode === 'pan' ? 'is-active' : undefined} aria-label={t('canvas.toolbar.pan')} aria-pressed={toolMode === 'pan'} title={shortcutTitles.pan} data-testid="canvas-mode-pan" onClick={() => { setToolMode('pan'); viewport.current?.focus({ preventScroll: true }) }}><Icon name="hand" size={15} /></button>
      <button type="button" className={toolMode === 'select' ? 'is-active' : undefined} aria-label={t('canvas.toolbar.select')} aria-pressed={toolMode === 'select'} title={shortcutTitles.select} data-testid="canvas-mode-select" onClick={() => { setToolMode('select'); viewport.current?.focus({ preventScroll: true }) }}><Icon name="cursor-select" size={15} /></button>
      <span className="session-canvas__tools-sep" aria-hidden="true" />
      <button type="button" className="session-canvas__add" onClick={addNote} aria-label={t('canvas.toolbar.addNote')} title={t('canvas.toolbar.addNote')}><Icon name="file-plus-outline" size={16} /><span>{t('canvas.toolbar.addNote')}</span></button>
      <button type="button" className="session-canvas__add" aria-label={t('canvas.toolbar.materialLibrary')} aria-haspopup="dialog" title={t('canvas.toolbar.materialLibrary')} data-testid="open-canvas-materials" onClick={() => {
        const owner = mediaReady ? currentMaterialTarget(source, sessionId) : null
        if (!owner) { toast.info(mediaReady ? NO_PROJECT : t('canvas.toast.confirmingSession')); return }
        if (!requestOpenMaterialLibrary(owner)) toast.info(t('canvas.toast.returnToActiveForLibrary'))
      }}><Icon name="library" size={15} /><span>{t('canvas.toolbar.libraryShort')}</span></button>
      {state.nodes.length > 1 && <button type="button" aria-label={t('canvas.toolbar.arrange')} title={t('canvas.toolbar.arrangeTitle')} onClick={() => { board.arrange(); fit(); viewport.current?.focus({ preventScroll: true }) }}><Icon name="sort" size={16} /></button>}
      {undoBoard === board && <button type="button" aria-label={t('canvas.toolbar.undoRemove')} title={shortcutTitles.undo} onClick={() => { undo(); viewport.current?.focus({ preventScroll: true }) }}><Icon name="undo" size={16} /></button>}
    </div>
    {multiSelected && <div className="session-canvas__selection-bar" role="group" aria-label={t('canvas.selection.barAria')} data-testid="canvas-selection-bar">
      <span className="session-canvas__selection-count" data-testid="canvas-selection-count">{t('canvas.selection.count', { count: selectedIds.length })}</span>
      <span className="session-canvas__tools-sep" aria-hidden="true" />
      <button type="button" className="session-canvas__selection-action" aria-label={t('canvas.selection.arrange')} title={t('canvas.selection.arrangeTitle')} data-testid="canvas-arrange-selected" onClick={arrangeSelected}><Icon name="sort" size={15} /><span>{t('canvas.selection.arrange')}</span></button>
      <button type="button" className="session-canvas__selection-action" aria-label={t('canvas.selection.remove')} title={removableSelectedCount ? t('canvas.selection.removeTitle', { count: removableSelectedCount }) : t('canvas.selection.removeAllGenerating')} data-testid="canvas-remove-selected" disabled={removableSelectedCount === 0} onClick={() => removeIds(selectedIds)}><Icon name="trash" size={14} /><span>{t('canvas.selection.remove')}</span></button>
      <button type="button" aria-label={t('canvas.selection.clear')} title={shortcutTitles.clearSelection} onClick={() => { board.select(null); viewport.current?.focus({ preventScroll: true }) }}><Icon name="close" size={14} /></button>
    </div>}
    {expandedId && <CanvasImageViewer key={expandedId} board={board} initialId={expandedId} onClose={() => setExpandedId(null)} />}
    {activeMedia && <Dialog title={activeMedia.result.items[0].name}
      width={activeMedia.mediaKind === 'video' ? 'fit-content' : 560} hideHeader
      className={activeMedia.mediaKind === 'video' ? 'modal--canvas-video' : 'modal--canvas-audio'}
      open onClose={closeMedia}>
      <FinalResultPreview result={activeMedia.result} itemId={activeMedia.result.items[0].id} onCloseMediaPreview={closeMedia} />
    </Dialog>}
    {(() => {
      if (!menu || menu.board !== board) return null
      if (menu.kind === 'multi') {
        if (!multiSelected) return null
        return <ContextMenu key={menu.seq} x={menu.x} y={menu.y} ariaLabel={t('canvas.menu.multiAria')} onClose={() => setMenu(null)}
          items={[
            { id: 'arrange-selected', label: t('canvas.menu.arrangeCount', { count: selectedIds.length }), icon: <Icon name="sort" size={15} />, onSelect: arrangeSelected },
            { id: 'remove-selected', label: removableSelectedCount ? t('canvas.menu.removeCount', { count: removableSelectedCount }) : t('canvas.menu.removeAll'), icon: <Icon name="trash" size={15} />, separatorBefore: true,
              disabled: removableSelectedCount === 0,
              hint: skippedSelectedCount > 0 ? t('canvas.menu.skippedGenerating', { count: skippedSelectedCount }) : undefined,
              onSelect: () => removeIds(selectedIds) },
            { id: 'clear-selection', label: t('canvas.selection.clear'), icon: <Icon name="close" size={15} />, onSelect: () => { board.select(null); viewport.current?.focus({ preventScroll: true }) } }
          ]} />
      }
      const target = menuTarget
      if (!target) return null
      return <ContextMenu key={menu.seq} x={menu.x} y={menu.y} anchor={menu.anchor ?? null}
        ariaLabel={target.kind === 'image' ? t('canvas.menu.imageAria') : target.kind === 'media' || target.kind === 'media-frame'
          ? (target.mediaKind === 'video' ? t('canvas.menu.videoAria') : t('canvas.menu.audioAria')) : t('canvas.menu.frameAria')}
        onClose={() => setMenu(null)}
        items={target.kind === 'image' ? [
          { id: 'attach', label: t('canvas.menu.attachToSession'), icon: <Icon name="plus" size={15} />, onSelect: () => { void onAttach(target.result) } },
          { id: 'image-edit-base', label: t('canvas.menu.setAsBase'),
            disabled: imageEditBaseStatus !== 'supported' || !isImageReferenceMime(target.result.items[0].mimeType),
            hint: imageEditBaseStatus === 'checking' ? t('canvas.menu.checking') : imageEditBaseStatus === 'unavailable' ? t('canvas.menu.unsupported') : undefined,
            onSelect: () => { void onAttach(target.result, 'base') } },
          ...(!target.input && target.result.sessionId === sessionId ? [{ id: 'project-material', label: t('canvas.menu.saveMaterial'), icon: <Icon name="library" size={15} />,
            disabled: !mediaReady || !menu.materialTarget, hint: !mediaReady ? t('canvas.menu.loadingSession') : !menu.materialTarget ? t('canvas.menu.returnToActiveSession') : undefined,
            onSelect: () => {
              const owner = menu.materialTarget, item = target.result.items[0]
              const live = board.snapshot().nodes.find(node => node.id === target.id)
              if (!owner || !sameMaterialTarget(owner, currentMaterialTarget(source, sessionId))) { toast.info(NO_PROJECT); return }
              if (!mediaReady || live?.kind !== 'image' || live.input || live.result !== target.result || item.kind !== 'image') { toast.info(t('canvas.toast.cardChanged')); return }
              if (!requestCanvasMaterial({ target: owner, result: target.result, item, prompt: item.imageFrame?.prompt ?? target.legacyPrompt })) toast.info(t('canvas.toast.returnToActiveForSave'))
            } }] : []),
          { id: 'view', label: t('canvas.imageState.viewOriginal'), icon: <Icon name="magnify" size={15} />, separatorBefore: true, onSelect: () => openImage(target.id) },
          { id: 'remove', label: t('canvas.card.removeAria'), icon: <Icon name="close" size={15} />, separatorBefore: true, onSelect: () => remove(target.id) }
        ] : target.kind === 'media' ? [
          { id: 'preview', label: t('canvas.card.openPreviewDownload'), icon: <Icon name="magnify" size={15} />, disabled: !mediaReady, onSelect: () => openMedia(target) },
          { id: 'remove', label: t('canvas.card.removeAria'), icon: <Icon name="close" size={15} />, separatorBefore: true, onSelect: () => remove(target.id) }
        ] : [
          { id: 'remove', label: t('canvas.card.removeAria'), icon: <Icon name="close" size={15} />, onSelect: () => remove(target.id) }
        ]} />
    })()}
    {omittedNotice.visible && !state.saveError && <div className="session-canvas__save-error"><span role="status">{t('canvas.omitted.notice', { items: omittedNotice.value })}</span>
      <button type="button" className="btn btn--sm" disabled={state.nodes.length >= MAX_CANVAS_NODES} onClick={() => board.retryProjection()}>{t('canvas.omitted.retry')}</button>
      <DismissButton onDismiss={omittedNotice.dismiss} /></div>}
    {state.saveError && <div className="session-canvas__save-error"><Icon name="warning" size={14} /><span role="status"><ErrorText message={state.saveError} /></span>
      <button type="button" className="btn btn--sm" style={{ flexShrink: 0, whiteSpace: 'nowrap' }} onClick={() => board.flush()}>{board.unsaved ? t('canvas.saveError.retry') : t('canvas.saveError.reload')}</button></div>}
    <div className="session-canvas__zoom" role="group" aria-label={t('canvas.aria.zoom')}>
      <button ref={zoomOut} type="button" aria-label={t('canvas.toolbar.zoomOut')} title={shortcutTitles.zoomOut} onClick={() => zoom(0.8)}><Icon name="minus" size={15} /></button>
      <output ref={zoomLabel} aria-label={t('canvas.aria.zoomRatio')} />
      <button ref={zoomIn} type="button" aria-label={t('canvas.toolbar.zoomIn')} title={shortcutTitles.zoomIn} onClick={() => zoom(1.25)}><Icon name="plus" size={15} /></button>
      <button type="button" aria-label={t('canvas.toolbar.fit')} title={shortcutTitles.fit} disabled={!state.nodes.length} onClick={fit}><Icon name="fit-screen" size={16} /></button>
      <span className="session-canvas__tools-sep" aria-hidden="true" />
      <CanvasShortcutsPopover
        open={shortcutsOpen}
        title={shortcutTitles.shortcuts}
        triggerButtonRef={shortcutsButton}
        onOpen={openShortcuts}
        onClose={closeShortcuts}
      />
    </div>
  </section>
})
