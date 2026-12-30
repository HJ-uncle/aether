import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import { t, useT } from '@renderer/core/i18n'
import type { ImageAssetLocator, ImageSourceAttachment } from '@shared/final-result'
import { Dialog } from '@renderer/ui/Dialog'
import { getTopOverlayId } from '@renderer/ui/overlay'
import { Icon } from '@renderer/ui/icons'
import { OUTLINE_ICON_PATHS, OUTLINE_ICON_STROKE } from '@renderer/ui/outline-icons'
import { writeClipboardImage } from '@renderer/core/clipboard'
import { ipcErrorMessage } from '@renderer/core/ipc-error'
import { toast } from '@renderer/core/toast'
import { cssColor } from '@renderer/core/theme/palette'
import { useDocumentContextMenu } from '@renderer/core/editor/useDocumentContextMenu'
import { useImageConversation } from './image-conversation'
import { ImageStrokePicker } from './ImageStrokePicker'
import { ImageColorPicker } from './ImageColorPicker'
import { commitSnapshotHistory, createSnapshotHistory, drawImageAnnotations, hitTestAnnotation, redoSnapshotHistory,
  undoSnapshotHistory, type ImageAnnotation, type Point, type SnapshotHistory } from './image-annotations'
import './image-viewer.css'

type Tool = 'move' | ImageAnnotation['kind'] | 'eraser'
type FitMode = 'automatic' | 'window'
type Edit = { annotations: readonly ImageAnnotation[]; rotation: number }
type History = SnapshotHistory<Edit> & { exported?: Edit }
const EMPTY: Edit = { annotations: [], rotation: 0 }
const INITIAL: History = createSnapshotHistory(EMPTY)
const hasUnexportedEdits = (history: History): boolean => history.snapshots[history.index] !== EMPTY && history.snapshots[history.index] !== history.exported
const TOOLS: { id: Tool; labelKey: string }[] = [
  { id: 'move', labelKey: 'conversation.s1.imageViewer.toolMove' }, { id: 'pen', labelKey: 'conversation.s1.imageViewer.toolPen' }, { id: 'arrow', labelKey: 'conversation.s1.imageViewer.toolArrow' },
  { id: 'rectangle', labelKey: 'conversation.s1.imageViewer.toolRectangle' }, { id: 'ellipse', labelKey: 'conversation.s1.imageViewer.toolEllipse' }, { id: 'text', labelKey: 'conversation.s1.imageViewer.toolText' }, { id: 'eraser', labelKey: 'conversation.s1.imageViewer.toolEraser' }
]

function MarkupIcon({ name }: { name: Tool | 'undo' | 'redo' }): JSX.Element {
  const shapes: Record<typeof name, JSX.Element> = {
    move: <><path d="m5 3 14 9-7 1-3 7Z" /></>,
    pen: <><path d="M4 18c3-8 4-14 7-14 4 0-6 15-1 15 2 0 3-8 5-8 2 0-1 7 1 7 1 0 2-2 4-3" /></>,
    arrow: <><path d="M4 20 20 4M9 4h11v11" /></>,
    rectangle: <rect x="4" y="5" width="16" height="14" rx="1.5" />,
    ellipse: <ellipse cx="12" cy="12" rx="9" ry="7" />,
    text: <><path d="M5 6V4h14v2M12 4v16M8 20h8" /></>,
    eraser: <><path d="m4 13 9-9a2 2 0 0 1 3 0l4 4a2 2 0 0 1 0 3l-9 9H7l-3-3a3 3 0 0 1 0-4ZM9 8l8 8M11 20h10" /></>,
    undo: <><path d={OUTLINE_ICON_PATHS.undo} /></>,
    redo: <><path d={OUTLINE_ICON_PATHS.redo} /></>
  }
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={OUTLINE_ICON_STROKE} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{shapes[name]}</svg>
}

function pngName(title: string): string {
  const base = title.replace(/\.[a-z\d]{2,5}$/i, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').trim().slice(0, 100)
  return t('conversation.s1.imageViewer.annotatedFileName', { base: base || t('conversation.s1.imageViewer.defaultImageName') })
}

/** All preview entrances export the same full-resolution pixels. Zoom and pan
 * stay outside edit history; annotations and rotation are reversible edits. */
export function ImageViewerDialog({ src, placeholderSrc, originalSize, title, onClose, open = true, className = '', onPrevious, onNext,
  canPrevious = false, canNext = false, onApply, root = null, filePath, loadError, onRetry, imageIdentity, immutableAssetKey, positionLabel, relatedControl, originalReference }: {
  originalSize?: { width: number; height: number }
  src: string | null; placeholderSrc?: string | null; title: string; onClose: () => void; open?: boolean; className?: string
  onPrevious?: () => void; onNext?: () => void; canPrevious?: boolean; canNext?: boolean
  onApply?: (file: File) => Promise<void>; root?: string | null; filePath?: string; loadError?: string; onRetry?: () => void
  imageIdentity?: string; immutableAssetKey?: string; positionLabel?: string; relatedControl?: ReactNode
  originalReference?: { bytes: ArrayBuffer; mimeType: string; source?: ImageAssetLocator; sourceAttachment?: ImageSourceAttachment }
}): JSX.Element {
  const translate = useT()
  const conversation = useImageConversation()
  // Keep an export attached to the conversation that opened this viewer, even
  // if another tab becomes active while PNG encoding/upload is in progress.
  const receiver = useRef(conversation)
  const wasOpen = useRef(false)
  if (open && !wasOpen.current) receiver.current = conversation
  wasOpen.current = open
  // A reloaded blob URL may change even though this is the very same immutable original.
  const identity = useMemo(() => immutableAssetKey || (src && (imageIdentity || filePath ? JSON.stringify([imageIdentity ?? filePath, src]) : src)), [immutableAssetKey, imageIdentity, filePath, src])
  const [histories, setHistories] = useState<Map<string, History>>(() => new Map())
  const history = identity ? histories.get(identity) ?? INITIAL : INITIAL
  const edit = history.snapshots[history.index]
  const [image, setImage] = useState<{ src: string; element: HTMLImageElement } | null>(null)
  const [failedSrc, setFailedSrc] = useState<string>()
  const failure = src && failedSrc === src ? translate('conversation.s1.imageViewer.loadFailed') : ''
  const [tool, setTool] = useState<Tool>('move')
  const [color, setColor] = useState(() => cssColor('--danger').slice(0, 7))
  const [width, setWidth] = useState(4)
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState<Point>({ x: 0, y: 0 })
  const [draft, setDraft] = useState<readonly ImageAnnotation[] | null>(null)
  const [textEdit, setTextEdit] = useState<{ point: Point; text: string; fontSize: number } | null>(null)
  const textEditRef = useRef(textEdit)
  textEditRef.current = textEdit
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const busyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [confirmClose, setConfirmClose] = useState(false)
  const [dragging, setDragging] = useState(false)
  const stage = useRef<HTMLDivElement>(null)
  const previousOriginal = useRef(immutableAssetKey)
  useLayoutEffect(() => {
    const previous = previousOriginal.current
    previousOriginal.current = open ? immutableAssetKey : undefined
    if (!open || !previous || previous === immutableAssetKey) return
    // A branch selection may remove its own menu button. Move focus to the surviving stage
    // as the new original is committed, before the user can press the next arrow.
    const element = stage.current
    if (element && element.closest<HTMLElement>('[data-overlay-id]')?.dataset.overlayId === getTopOverlayId())
      element.focus({ preventScroll: true })
  }, [open, immutableAssetKey])
  const dock = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const canvasDrawn = useRef(false)
  const moveFrame = useRef<number | null>(null)
  const pendingMove = useRef<{ offset?: Point; draft?: readonly ImageAnnotation[] } | null>(null)
  const textInput = useRef<HTMLTextAreaElement>(null)
  const fitMode = useRef<FitMode | null>('automatic')
  const gesture = useRef<{ pointerId: number; start: Point; origin: Point; annotations: readonly ImageAnnotation[]; item?: ImageAnnotation } | null>(null)
  const blankPress = useRef<{ pointerId: number; start: Point; moved: boolean; released: boolean } | null>(null)
  const natural = image?.src === src && !loadError && !failure ? image.element : null
  const ready = open && !!natural
  const dirty = hasUnexportedEdits(history)

  const cancelPendingMove = useCallback((): void => {
    if (moveFrame.current !== null) {
      cancelAnimationFrame(moveFrame.current)
      moveFrame.current = null
    }
    pendingMove.current = null
  }, [])

  const flushPendingMove = useCallback((): void => {
    if (moveFrame.current !== null) {
      cancelAnimationFrame(moveFrame.current)
      moveFrame.current = null
    }
    const next = pendingMove.current
    pendingMove.current = null
    if (!next) return
    if (next.offset) setOffset(next.offset)
    if (next.draft) setDraft(next.draft)
  }, [])

  const updateHistory = useCallback((change: (previous: History) => History): void => {
    if (!identity || !open) return
    setHistories(previous => { const next = new Map(previous); next.set(identity, change(previous.get(identity) ?? INITIAL)); return next })
  }, [identity, open])
  const commit = (next: Edit): void => updateHistory(previous => ({ ...previous, ...commitSnapshotHistory(previous, next) }))
  const undo = (): void => { setTextEdit(null); setDraft(null); updateHistory(previous => ({ ...previous, ...undoSnapshotHistory(previous) })) }
  const redo = (): void => { setTextEdit(null); setDraft(null); updateHistory(previous => ({ ...previous, ...redoSnapshotHistory(previous) })) }

  useLayoutEffect(() => {
    if (!open) return
    fitMode.current = 'automatic'
  }, [identity, open])

  useEffect(() => {
    cancelPendingMove()
    if (!open) {
      setFailedSrc(undefined); setDraft(null); setTextEdit(null); setConfirmClose(false)
      setDragging(false); gesture.current = null; blankPress.current = null
      setHistories(previous => previous.size ? new Map() : previous)
      const element = canvas.current
      if (element && (element.width || element.height)) { element.width = 0; element.height = 0 }
      canvasDrawn.current = false
      return
    }
    setFailedSrc(undefined); setDraft(null); setTextEdit(null)
    gesture.current = null; blankPress.current = null; setDragging(false); canvasDrawn.current = false
  }, [src, identity, open, cancelPendingMove])

  const hasNavigation = Boolean(onPrevious || onNext)
  const direct = src === placeholderSrc || (!placeholderSrc && !hasNavigation)
  useLayoutEffect(() => {
    if (!open || loadError) { setImage(null); return }
    if (!src) {
      if (!hasNavigation) setImage(null)
      return
    }
    let current = true
    const element = new Image()
    element.decoding = 'async'
    element.src = src
    // Already displayed local images can be used on the very first dialog paint.
    if (direct && element.complete && element.naturalWidth) {
      setImage({ src, element })
      return
    }
    // Keep the painted frame until the replacement is decoded, not merely downloaded.
    void element.decode().then(() => {
      if (current) setImage({ src, element })
    }, () => {
      if (current) { setFailedSrc(src); setImage(null) }
    })
    return () => { current = false }
  }, [src, open, loadError, direct, hasNavigation])

  useEffect(() => () => {
    cancelPendingMove()
    if (busyTimerRef.current) { clearTimeout(busyTimerRef.current); busyTimerRef.current = null }
    const element = canvas.current
    if (element && (element.width || element.height)) { element.width = 0; element.height = 0 }
    canvasDrawn.current = false
  }, [cancelPendingMove])

  useEffect(() => {
    const clearPress = (): void => { blankPress.current = null }
    window.addEventListener('blur', clearPress)
    return () => { clearPress(); window.removeEventListener('blur', clearPress) }
  }, [open])

  // Keep the same DOM image during navigation, even after its URL is revoked.
  // Only a matching original gets an editable canvas and export controls.
  const holding = !natural && !failure && !loadError && hasNavigation && !!image
  const preview = open && !natural && !holding && !failure && !loadError ? placeholderSrc : null
  const frameSrc = natural ? src : holding ? image.src : preview
  const frame = holding ? image.element : natural
  const frameWidth = frame?.naturalWidth ?? (preview ? originalSize?.width : undefined)
  const frameHeight = frame?.naturalHeight ?? (preview ? originalSize?.height : undefined)
  const lastRotation = useRef(0)
  useLayoutEffect(() => { if (natural) lastRotation.current = edit.rotation }, [natural, edit.rotation])
  const rotation = holding ? lastRotation.current : edit.rotation
  const fit = useCallback((mode = fitMode.current): void => {
    const element = stage.current
    if (!mode || holding || !frameWidth || !frameHeight || !element?.clientWidth || !element.clientHeight) return
    const sideways = rotation % 180 !== 0
    const w = sideways ? frameHeight : frameWidth
    const h = sideways ? frameWidth : frameHeight
    const gutter = hasNavigation ? 112 : 32
    const stageHeight = element.clientHeight
    // The canvas extends behind the floating toolbar, but a fitted image needs to clear it.
    const visibleHeight = dock.current ? Math.max(1, dock.current.getBoundingClientRect().top - element.getBoundingClientRect().top - 8) : stageHeight
    const fittedScale = Math.max(0.01, Math.min((element.clientWidth - gutter) / w, (visibleHeight - 24) / h))
    const nextScale = mode === 'automatic' ? Math.min(1, fittedScale) : fittedScale
    const staysCentered = mode === 'automatic' && nextScale === 1 && (stageHeight + h) / 2 <= visibleHeight
    const y = staysCentered ? 0 : (visibleHeight - stageHeight) / 2
    fitMode.current = mode
    setScale(nextScale)
    setOffset(previous => previous.x === 0 && previous.y === y ? previous : { x: 0, y })
  }, [frameWidth, frameHeight, rotation, holding, hasNavigation])
  const fitWindow = (): void => fit('window')
  useLayoutEffect(() => { if (open) fit() }, [fit, identity, open])
  useEffect(() => {
    const element = stage.current
    if (!element || !open) return
    const observer = new ResizeObserver(() => fit())
    observer.observe(element)
    if (dock.current) observer.observe(dock.current)
    return () => observer.disconnect()
  }, [fit, open])

  useLayoutEffect(() => {
    const element = canvas.current
    if (!element || !natural || !open) return
    const items = draft ?? edit.annotations
    const hasContent = items.length > 0 || Boolean(textEdit?.text)
    if (!hasContent) {
      if (canvasDrawn.current) {
        // Reassigning width drops the 2D backing bitmap instead of keeping a
        // full-resolution RGBA surface alive once all annotations are cleared.
        element.width = natural.naturalWidth
        canvasDrawn.current = false
      }
      return
    }
    const ctx = element.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, element.width, element.height)
    drawImageAnnotations(ctx, items)
    if (textEdit?.text) drawImageAnnotations(ctx, [{ id: 'pending-text', kind: 'text', ...textEdit, color, width }])
    canvasDrawn.current = true
  }, [natural, draft, edit, open, textEdit, color, width])

  const zoom = useCallback((factor: number): void => {
    if (!ready) return
    fitMode.current = null
    setScale(previous => Math.max(0.01, Math.min(10, previous * factor)))
  }, [ready])
  useEffect(() => {
    const element = stage.current
    if (!element || !open) return
    const wheel = (event: WheelEvent): void => { event.preventDefault(); if (!gesture.current) zoom(event.deltaY > 0 ? 1 / 1.15 : 1.15) }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [zoom, open])

  const position = (event: { clientX: number; clientY: number }): Point => {
    const box = stage.current!.getBoundingClientRect(), angle = edit.rotation * Math.PI / 180
    const x = event.clientX - box.left - box.width / 2 - offset.x
    const y = event.clientY - box.top - box.height / 2 - offset.y
    return { x: Math.max(0, Math.min(natural!.naturalWidth, (x * Math.cos(angle) + y * Math.sin(angle)) / scale + natural!.naturalWidth / 2)),
      y: Math.max(0, Math.min(natural!.naturalHeight, (-x * Math.sin(angle) + y * Math.cos(angle)) / scale + natural!.naturalHeight / 2)) }
  }
  const finishText = (): void => {
    // Keyboard completion also blurs the field; consume this edit only once.
    const value = textEditRef.current
    textEditRef.current = null
    if (value?.text.trim()) commit({ ...edit, annotations: [...edit.annotations, { id: crypto.randomUUID(), kind: 'text', point: value.point, text: value.text, fontSize: value.fontSize, color, width }] })
    setTextEdit(null)
  }
  const eraseAt = (annotations: readonly ImageAnnotation[], point: Point): readonly ImageAnnotation[] => {
    const index = annotations.findLastIndex(item => hitTestAnnotation(item, point, 8 / scale))
    return index < 0 ? annotations : annotations.filter((_, i) => i !== index)
  }
  const pointerDown = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    if (!natural || busy || event.button !== 0 || textEdit) return
    event.preventDefault()
    const point = position(event)
    if (tool === 'text') { setTextEdit({ point, text: '', fontSize: Math.max(18, width * 6) }); return }
    event.currentTarget.setPointerCapture(event.pointerId)
    const common = { id: crypto.randomUUID(), color, width }
    const item: ImageAnnotation | undefined = tool === 'pen' ? { ...common, kind: 'pen', points: [point] }
      : tool === 'arrow' || tool === 'rectangle' || tool === 'ellipse' ? { ...common, kind: tool, start: point, end: point } : undefined
    const annotations = tool === 'eraser' ? eraseAt(edit.annotations, point) : edit.annotations
    gesture.current = { pointerId: event.pointerId, start: { x: event.clientX, y: event.clientY }, origin: offset, annotations, item }
    setDragging(tool === 'move')
    if (tool !== 'move') setDraft(item ? [...annotations, item] : annotations)
  }
  const scheduleMoveUpdate = (next: { offset?: Point; draft?: readonly ImageAnnotation[] }): void => {
    pendingMove.current = { ...(pendingMove.current ?? {}), ...next }
    if (moveFrame.current !== null) return
    moveFrame.current = requestAnimationFrame(() => {
      moveFrame.current = null
      const batch = pendingMove.current
      pendingMove.current = null
      if (!batch) return
      if (batch.offset) setOffset(batch.offset)
      if (batch.draft) setDraft(batch.draft)
    })
  }
  const pointerMove = (event: React.PointerEvent<HTMLCanvasElement>): void => {
    const current = gesture.current
    if (!current || current.pointerId !== event.pointerId) return
    if (tool === 'move') {
      fitMode.current = null
      scheduleMoveUpdate({ offset: { x: current.origin.x + event.clientX - current.start.x, y: current.origin.y + event.clientY - current.start.y } })
      return
    }
    const point = position(event)
    if (tool === 'eraser') current.annotations = eraseAt(current.annotations, point)
    else if (current.item?.kind === 'pen') {
      const last = current.item.points[current.item.points.length - 1]
      if (Math.hypot(point.x - last.x, point.y - last.y) < 1 / scale) return
      current.item = { ...current.item, points: [...current.item.points, point] }
    } else if (current.item && current.item.kind !== 'text') current.item = { ...current.item, end: point }
    scheduleMoveUpdate({ draft: current.item ? [...current.annotations, current.item] : current.annotations })
  }
  const pointerEnd = (event: React.PointerEvent<HTMLCanvasElement>, cancelled = false): void => {
    const current = gesture.current
    if (!current || current.pointerId !== event.pointerId) return
    flushPendingMove()
    if (!cancelled && tool !== 'move') {
      const annotations = current.item ? [...current.annotations, current.item] : current.annotations
      if (current.item || annotations !== edit.annotations) commit({ ...edit, annotations })
    }
    gesture.current = null; setDraft(null); setDragging(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }
  useEffect(() => { textInput.current?.focus() }, [Boolean(textEdit)])

  const exportPng = async (): Promise<Blob> => {
    if (!natural) throw new Error(translate('conversation.s1.imageViewer.waitImageLoad'))
    const output = document.createElement('canvas'), sideways = edit.rotation % 180 !== 0
    output.width = sideways ? natural.naturalHeight : natural.naturalWidth
    output.height = sideways ? natural.naturalWidth : natural.naturalHeight
    try {
      const ctx = output.getContext('2d')
      if (!ctx) throw new Error(translate('conversation.s1.imageViewer.canvasCreateFailed'))
      ctx.translate(output.width / 2, output.height / 2); ctx.rotate(edit.rotation * Math.PI / 180)
      ctx.translate(-natural.naturalWidth / 2, -natural.naturalHeight / 2)
      ctx.drawImage(natural, 0, 0); drawImageAnnotations(ctx, edit.annotations)
      return await new Promise((resolve, reject) => output.toBlob(blob => blob ? resolve(blob) : reject(new Error(translate('conversation.s1.imageViewer.exportFailed'))), 'image/png'))
    } finally {
      output.width = 0
      output.height = 0
    }
  }
  const uneditedOriginal = !edit.annotations.length && edit.rotation === 0 ? originalReference : undefined
  const exportImage = async (action: 'copy' | 'save' | 'reference' | 'apply'): Promise<void> => {
    if (busyRef.current || !natural) return
    busyRef.current = true
    // Delay the full-dock disabled state so instant actions like copying an image
    // do not flash every toolbar button to 35% opacity and jump the footer text.
    if (busyTimerRef.current) clearTimeout(busyTimerRef.current)
    busyTimerRef.current = setTimeout(() => { busyTimerRef.current = null; setBusy(true) }, 150)
    try {
      const original = action === 'reference' || action === 'save'
        ? uneditedOriginal
        : action === 'copy' && uneditedOriginal?.mimeType === 'image/png' ? uneditedOriginal : undefined
      const file = original ? new File([original.bytes], title, { type: original.mimeType })
        : new File([await exportPng()], pngName(title), { type: 'image/png' })
      if (action === 'copy') { await writeClipboardImage(file); toast.success(translate('conversation.s1.imageViewer.copiedImage')) }
      else if (action === 'save') {
        const url = URL.createObjectURL(file), link = document.createElement('a')
        link.href = url; link.download = file.name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 60_000)
      } else if (action === 'apply' && onApply) { await onApply(file); toast.success(translate('conversation.s1.imageViewer.appliedToPending')) }
      else if (action === 'reference' && receiver.current) { await receiver.current.addImage(file, undefined, original?.source, original?.sourceAttachment); toast.success(translate('conversation.s1.imageViewer.addedToSession')) }
      else throw new Error(translate('conversation.s1.imageViewer.noReceivingSession'))
      // A native save dialog can still be cancelled after download starts.
      if (action !== 'save') updateHistory(previous => ({ ...previous, exported: edit }))
      if (action === 'apply' || action === 'reference') {
        if ([...histories].some(([key, value]) => key !== identity && hasUnexportedEdits(value))) setConfirmClose(true)
        else onClose()
      }
    } catch (error) {
      const detail = ipcErrorMessage(error).trim()
      if (action === 'copy') {
        const friendly = detail && /\p{Script=Han}/u.test(detail) ? detail : translate('conversation.s1.imageViewer.copyFailedFallback')
        toast.error(friendly)
      } else {
        toast.error(detail || translate('conversation.s1.imageViewer.exportFailedRetry'))
      }
    }
    finally {
      if (busyTimerRef.current) { clearTimeout(busyTimerRef.current); busyTimerRef.current = null }
      busyRef.current = false
      setBusy(false)
    }
  }
  const close = (): void => { if (busyRef.current) return; if ([...histories.values()].some(hasUnexportedEdits) || textEdit?.text.trim()) setConfirmClose(true); else onClose() }
  const blankPointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    blankPress.current = null
    const owner = event.currentTarget.closest<HTMLElement>('[data-overlay-id]')?.dataset.overlayId
    // A click dismissing an open color/width menu belongs only to that menu.
    if (event.target !== event.currentTarget || event.button !== 0 || !event.isPrimary || busyRef.current || textEdit || getTopOverlayId() !== owner) return
    blankPress.current = { pointerId: event.pointerId, start: { x: event.clientX, y: event.clientY }, moved: false, released: false }
  }
  const blankPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    const press = blankPress.current
    // Remember any drag, including one that returns to its starting point.
    if (press?.pointerId === event.pointerId && Math.hypot(event.clientX - press.start.x, event.clientY - press.start.y) > 4) press.moved = true
  }
  const blankPointerUp = (event: React.PointerEvent<HTMLDivElement>): void => {
    blankPointerMove(event)
    const press = blankPress.current
    if (!press || press.pointerId !== event.pointerId || event.button !== 0 || event.target !== event.currentTarget ||
      document.elementFromPoint(event.clientX, event.clientY) !== event.currentTarget || press.moved) { blankPress.current = null; return }
    press.released = true
  }
  const blankClick = (event: React.MouseEvent<HTMLDivElement>): void => {
    const press = blankPress.current
    blankPress.current = null
    // Wait for click so dismissal cannot send a trailing click to the app below.
    if (event.target === event.currentTarget && event.button === 0 && press?.released && !press.moved) close()
  }
  const navigate = (direction: 'previous' | 'next'): void => {
    if (busyRef.current || textEdit || confirmClose || gesture.current) return
    if (direction === 'previous' && canPrevious) onPrevious?.()
    if (direction === 'next' && canNext) onNext?.()
    // A boundary button becomes disabled after navigation; keep keyboard focus
    // on the canvas so the opposite arrow still works immediately.
    stage.current?.focus()
  }
  const keydownHandlerRef = useRef<(event: KeyboardEvent) => void>(() => undefined)
  keydownHandlerRef.current = (event: KeyboardEvent): void => {
    if (event.isComposing) return
    if (event.key === 'Escape' && textEdit && event.target === textInput.current) {
      event.preventDefault(); event.stopImmediatePropagation(); textEditRef.current = null; setTextEdit(null); stage.current?.focus(); return
    }
    const panel = stage.current?.closest<HTMLElement>('.modal')
    const owner = panel?.closest<HTMLElement>('[data-overlay-id]')?.dataset.overlayId
    if (!panel || !owner || getTopOverlayId() !== owner) return
    // Removing the focused branch trigger can briefly send the next key to body. Only the
    // active viewer may handle an unclaimed arrow; nested menus and text controls keep theirs.
    const unclaimedArrow = (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
      (event.target === document.body || event.target === document.documentElement)
    if (!unclaimedArrow && !(event.target instanceof Node && panel.contains(event.target))) return
    if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable="true"]')) return
    if (event.defaultPrevented || busyRef.current || gesture.current || confirmClose) return
    const command = event.ctrlKey || event.metaKey, lower = event.key.toLowerCase()
    if (command && lower === 'z') { event.preventDefault(); event.stopPropagation(); if (event.shiftKey) redo(); else undo() }
    else if (command && lower === 'y') { event.preventDefault(); event.stopPropagation(); redo() }
    else if (command && lower === 'c') { event.preventDefault(); event.stopPropagation(); void exportImage('copy') }
    else if (command && lower === 's') { event.preventDefault(); event.stopPropagation(); void exportImage('save') }
    else if (event.key === '+' || event.key === '=') { event.preventDefault(); zoom(1.15) }
    else if (event.key === '-') { event.preventDefault(); zoom(1 / 1.15) }
    else if (event.key === '0') { event.preventDefault(); fitWindow() }
    else if (event.key === 'ArrowLeft' && canPrevious) { event.preventDefault(); navigate('previous') }
    else if (event.key === 'ArrowRight' && canNext) { event.preventDefault(); navigate('next') }
  }
  useEffect(() => {
    if (!open) return
    const key = (event: KeyboardEvent): void => keydownHandlerRef.current(event)
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [open])
  const { menu } = useDocumentContextMenu(stage, { identity: src ?? title, path: filePath, root, active: open && ready && !busy && !textEdit,
    hasContent: false, getExtraItems: () => [
      { id: 'copy-image', label: translate('conversation.s1.imageViewer.copyImage'), onSelect: () => void exportImage('copy') },
      { id: 'save-image', label: translate('conversation.s1.imageViewer.saveAs'), onSelect: () => void exportImage('save') }
    ] })

  const disabled = !ready || busy || Boolean(textEdit)
  const textPlacement = (): { left: number; top: number; width: number } => {
    const box = stage.current
    if (!box || !natural || !textEdit) return { left: 12, top: 12, width: 260 }
    const angle = edit.rotation * Math.PI / 180, x = textEdit.point.x - natural.naturalWidth / 2, y = textEdit.point.y - natural.naturalHeight / 2
    const inputWidth = Math.min(280, box.clientWidth - 24)
    const left = Math.max(12, Math.min(box.clientWidth - inputWidth - 12, box.clientWidth / 2 + offset.x + (x * Math.cos(angle) - y * Math.sin(angle)) * scale))
    let top = Math.max(12, Math.min(box.clientHeight - 100, box.clientHeight / 2 + offset.y + (x * Math.sin(angle) + y * Math.cos(angle)) * scale))
    if (dock.current) {
      const stageBox = box.getBoundingClientRect(), toolbar = dock.current.getBoundingClientRect()
      if (left + inputWidth > toolbar.left - stageBox.left && left < toolbar.right - stageBox.left && top + 100 > toolbar.top - stageBox.top)
        top = Math.max(12, toolbar.top - stageBox.top - 100)
    }
    return { left, top, width: inputWidth }
  }
  return <Dialog title={title} hideHeader className={`modal--image-preview modal--image-editor ${className}`} open={open} closeDisabled={busy} onClose={close}>
    <div className="image-editor" aria-busy={busy} onClick={event => event.stopPropagation()}>
      <div ref={stage} className={`image-editor__stage${dragging ? ' is-dragging' : ''}`} tabIndex={0} aria-label={translate('conversation.s1.imageViewer.stageAria')} onDoubleClick={() => { if (tool === 'move') fitWindow() }}
        onPointerDown={blankPointerDown} onPointerMove={blankPointerMove} onPointerUp={blankPointerUp} onClick={blankClick}
        onPointerLeave={() => { blankPress.current = null }} onPointerCancel={() => { blankPress.current = null }}
        onLostPointerCapture={() => { if (!blankPress.current?.released) blankPress.current = null }}>
        {frameSrc && frameWidth && frameHeight ? <div className={natural ? 'image-editor__surface' : 'image-editor__surface image-editor__surface--pending'} aria-busy={!natural} style={{ width: frameWidth, height: frameHeight,
          transform: `translate(${offset.x}px, ${offset.y}px) rotate(${rotation}deg) scale(${scale})` }}>
          <img src={frameSrc} alt={holding ? '' : title} draggable={false} decoding="sync" />
          {natural && <canvas key={identity ?? src ?? 'canvas'} ref={canvas} className="image-editor__canvas" width={natural.naturalWidth} height={natural.naturalHeight}
            aria-label={translate('conversation.s1.imageViewer.canvasAria')} style={{ cursor: tool === 'move' ? dragging ? 'grabbing' : 'grab' : tool === 'text' ? 'text' : 'crosshair' }}
            onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={event => pointerEnd(event)} onPointerCancel={event => pointerEnd(event, true)} onLostPointerCapture={event => pointerEnd(event, true)} />}
        </div> : preview ? <div className="image-editor__placeholder" aria-busy="true">
          <img src={preview} alt={title} draggable={false} decoding="sync" />
        </div> : <div className="image-editor__status" role={failure || loadError ? 'alert' : 'status'}>{failure || loadError || translate('conversation.s1.imageViewer.loadingImage')}{loadError && onRetry && <button type="button" className="btn" onClick={onRetry}>{translate('conversation.s1.imageViewer.reloadOriginal')}</button>}</div>}
        {!natural && frameSrc && <span className="image-editor__placeholder-badge" role="status">{translate('conversation.s1.imageViewer.loadingOriginal')}</span>}
          {textEdit ? <textarea ref={textInput} className="image-editor__text" aria-label={translate('conversation.s1.imageViewer.annotationTextAria')} placeholder={translate('conversation.s1.imageViewer.annotationTextPlaceholder')} value={textEdit.text} wrap="off"
            style={textPlacement()}
            onChange={event => setTextEdit({ ...textEdit, text: event.target.value })} onBlur={finishText}
            onKeyDown={event => { event.stopPropagation(); if (event.key === 'Escape') { event.preventDefault(); textEditRef.current = null; setTextEdit(null) }
              else if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); finishText(); stage.current?.focus() } }} /> : null}
        {onPrevious ? <button type="button" className="image-editor__nav image-editor__nav--previous" aria-label={translate('conversation.s1.imageViewer.previous')} title={translate('conversation.s1.imageViewer.previousTitle')} disabled={!canPrevious || busy || Boolean(textEdit) || confirmClose} onClick={() => navigate('previous')}><Icon name="chevron-left" size={20} /></button> : null}
        {onNext ? <button type="button" className="image-editor__nav image-editor__nav--next" aria-label={translate('conversation.s1.imageViewer.next')} title={translate('conversation.s1.imageViewer.nextTitle')} disabled={!canNext || busy || Boolean(textEdit) || confirmClose} onClick={() => navigate('next')}><Icon name="chevron-right" size={20} /></button> : null}
      </div>
      <div ref={dock} className="image-editor__dock">
      {confirmClose ? <div className="image-editor__notice" role="alert"><span>{translate('conversation.s1.imageViewer.discardPrompt')}</span>
        <button type="button" onClick={() => setConfirmClose(false)}>{translate('conversation.s1.imageViewer.continueEditing')}</button><button type="button" onClick={() => { setHistories(new Map()); setTextEdit(null); setConfirmClose(false); onClose() }}>{translate('conversation.s1.imageViewer.discardAnnotations')}</button></div> : null}
      <div className="image-editor__toolbar" role="toolbar" aria-label={translate('conversation.s1.imageViewer.toolbarAria')}>
        <div className="image-editor__group" role="group" aria-label={translate('conversation.s1.imageViewer.toolsGroupAria')}>
          {TOOLS.map(item => {
            const toolLabel = translate(item.labelKey)
            return <button key={item.id} type="button" className="image-editor__tool" title={toolLabel} aria-label={toolLabel}
            aria-pressed={tool === item.id} disabled={disabled} onClick={() => setTool(item.id)}><MarkupIcon name={item.id} /></button>
          })}
        </div>
        <div className="image-editor__group image-editor__style" role="group" aria-label={translate('conversation.s1.imageViewer.styleGroupAria')}>
          <ImageColorPicker value={color} onChange={setColor} disabled={disabled || !open} />
          <ImageStrokePicker value={width} onChange={setWidth} disabled={disabled} />
        </div>
        <div className="image-editor__group" role="group" aria-label={translate('conversation.s1.imageViewer.historyGroupAria')}>
          <button type="button" className="image-editor__tool" aria-label={translate('conversation.s1.imageViewer.undo')} title={translate('conversation.s1.imageViewer.undoTitle')} disabled={disabled || history.index === 0} onClick={undo}><MarkupIcon name="undo" /></button>
          <button type="button" className="image-editor__tool" aria-label={translate('conversation.s1.imageViewer.redo')} title={translate('conversation.s1.imageViewer.redoTitle')} disabled={disabled || history.index === history.snapshots.length - 1} onClick={redo}><MarkupIcon name="redo" /></button>
        </div>
        <div className="image-editor__actions">
          <button type="button" className="image-editor__action" disabled={disabled} onClick={() => void exportImage('copy')}><Icon name="copy" size={15} />{translate('conversation.s1.imageViewer.copyImage')}</button>
          {receiver.current ? <button type="button" className="image-editor__action" disabled={disabled} onClick={() => void exportImage('reference')}><Icon name="chat-outline" size={15} />{translate('conversation.s1.imageViewer.referenceToSession')}</button> : null}
          {onApply ? <button type="button" className="image-editor__action image-editor__action--primary" disabled={disabled || !dirty} onClick={() => void exportImage('apply')}><Icon name="check" size={15} />{translate('conversation.s1.imageViewer.applyEdits')}</button> : null}
        </div>
      </div>
      <footer className="image-editor__footer">
        <div className="image-editor__details">
          <span className="image-editor__title" title={title}>{title}</span>
          {positionLabel ? <span className="image-editor__position" aria-label={translate('conversation.s1.imageViewer.positionAria', { position: positionLabel })}>{positionLabel}</span> : null}
          {relatedControl}
          <span className="image-editor__hint" role="status">{busy ? translate('conversation.s1.imageViewer.exporting') : textEdit ? translate('conversation.s1.imageViewer.finishTextHint') : `${natural ? `${natural.naturalWidth} × ${natural.naturalHeight}` : ''}${dirty ? translate('conversation.s1.imageViewer.editedSuffix') : ''}`}</span>
        </div>
        <div className="image-editor__view-tools" role="group" aria-label={translate('conversation.s1.imageViewer.viewGroupAria')}>
          <button type="button" className="image-editor__tool" aria-label={translate('conversation.s1.imageViewer.zoomOut')} title={translate('conversation.s1.imageViewer.zoomOutTitle')} disabled={!ready} onClick={() => zoom(1 / 1.15)}><Icon name="minus" size={16} /></button>
          <button type="button" className="image-editor__zoom" aria-label={translate('conversation.s1.imageViewer.actualSize')} title={translate('conversation.s1.imageViewer.actualSizeTitle')} disabled={!ready} onClick={() => { fitMode.current = null; setScale(1); setOffset({ x: 0, y: 0 }) }}>{Math.round(scale * 100)}%</button>
          <button type="button" className="image-editor__tool" aria-label={translate('conversation.s1.imageViewer.zoomIn')} title={translate('conversation.s1.imageViewer.zoomInTitle')} disabled={!ready} onClick={() => zoom(1.15)}><Icon name="plus" size={16} /></button>
          <button type="button" className="image-editor__tool" aria-label={translate('conversation.s1.imageViewer.fitWindow')} title={translate('conversation.s1.imageViewer.fitWindowTitle')} disabled={!ready} onClick={fitWindow}><Icon name="fit-screen" size={16} /></button>
          <button type="button" className="image-editor__tool" aria-label={translate('conversation.s1.imageViewer.rotate90')} title={translate('conversation.s1.imageViewer.rotate90Title')} disabled={disabled} onClick={() => commit({ ...edit, rotation: (edit.rotation + 90) % 360 })}><Icon name="rotate-clockwise" size={18} /></button>
          <button type="button" className="image-editor__tool" aria-label={translate('conversation.s1.imageViewer.saveAs')} title={uneditedOriginal ? translate('conversation.s1.imageViewer.saveOriginalTitle') : translate('conversation.s1.imageViewer.savePngTitle')} disabled={disabled} onClick={() => void exportImage('save')}><Icon name="download" size={18} /></button>
        </div>
        <button type="button" className="image-editor__tool image-editor__close" aria-label={translate('conversation.s1.imageViewer.close')} title={translate('conversation.s1.imageViewer.closeTitle')} disabled={busy} onClick={close}><Icon name="close" size={18} /></button>
      </footer>
      </div>
    </div>{menu}
  </Dialog>
}
