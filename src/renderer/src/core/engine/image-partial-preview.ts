import { useSyncExternalStore } from 'react'
import type { ImagePartialPreviewEvent } from '@shared/ipc'

const MAX_PARTIAL_PREVIEW_SLOTS = 16
const previews = new Map<string, ImagePartialPreviewEvent>()
const listeners = new Set<() => void>()

function keyOf(runId: string | undefined, frameIndex: number): string {
  return `${runId ?? ''}:${frameIndex}`
}

function notify(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Store a transient in-memory progressive preview frame. Never persisted to history. */
export function setImagePartialPreview(event: ImagePartialPreviewEvent): void {
  if (!Number.isInteger(event.frameIndex) || event.frameIndex < 1) return
  const key = keyOf(event.runId, event.frameIndex)
  const existing = previews.get(key)
  // Preserve last valid preview pixels when a later non-image phase event arrives.
  const merged: ImagePartialPreviewEvent = event.dataUrl
    ? event
    : { ...event, ...(existing?.dataUrl ? { dataUrl: existing.dataUrl } : {}) }
  if (previews.has(key)) previews.delete(key)
  previews.set(key, merged)
  while (previews.size > MAX_PARTIAL_PREVIEW_SLOTS) {
    const oldest = previews.keys().next().value
    if (oldest === undefined) break
    previews.delete(oldest)
  }
  notify()
}

/** Release transient previews for a completed frame, a finished run, or all runs. */
export function clearImagePartialPreviews(runId?: string, frameIndex?: number): void {
  let changed = false
  if (runId !== undefined && frameIndex !== undefined) {
    changed = previews.delete(keyOf(runId, frameIndex)) || previews.delete(keyOf(undefined, frameIndex))
  } else if (runId !== undefined) {
    const prefix = `${runId}:`
    for (const key of [...previews.keys()]) {
      if (key.startsWith(prefix) || key.startsWith(':')) {
        previews.delete(key)
        changed = true
      }
    }
  } else if (previews.size > 0) {
    previews.clear()
    changed = true
  }
  if (changed) notify()
}

export function getImagePartialPreview(
  frameIndex: number,
  runId?: string
): ImagePartialPreviewEvent | undefined {
  if (runId) {
    const exact = previews.get(keyOf(runId, frameIndex))
    if (exact) return exact
  }
  // Fall back to the newest preview matching frameIndex when runId is omitted by the caller.
  let matched: ImagePartialPreviewEvent | undefined
  const suffix = `:${frameIndex}`
  for (const [key, value] of previews) {
    if (key.endsWith(suffix)) matched = value
  }
  return matched
}

export function useImagePartialPreview(
  frameIndex: number,
  enabled: boolean,
  runId?: string
): ImagePartialPreviewEvent | undefined {
  return useSyncExternalStore(
    subscribe,
    () => (enabled ? getImagePartialPreview(frameIndex, runId) : undefined),
    () => undefined
  )
}
