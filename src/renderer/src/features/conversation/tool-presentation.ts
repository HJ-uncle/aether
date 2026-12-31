import type { ChatMessage, ToolActivity } from '@renderer/core/engine/useChat'
import { t } from '@renderer/core/i18n'
import type { ImageBatch } from '@shared/root-run'
import type { EngineFileChange } from '@shared/ipc'
import { mergeFileChanges, ownsFileChange } from '@renderer/core/engine/tool-file-changes'
import { partialImageCounts } from '@renderer/core/engine/tool-feedback'
import { toolPresentation } from './shared/tool-presentation'

export type SessionToolKind = 'subagent' | 'command' | 'file-change' | 'visual' | 'compact'

/** Supplements can finish a transcript segment while its root is still active.
 * UI visibility and a later task must never change this turn's preview policy. */
export function sessionMessageRunning(message: Pick<ChatMessage, 'run' | 'status'>): boolean {
  return message.run ? message.run.status === 'running' || message.run.status === 'waiting'
    : message.status === 'streaming' || message.status === 'waiting'
}

/** A tool can return both changed files and an image; neither receipt replaces the other. */
export function sessionToolHasImages(tool: ToolActivity): boolean {
  const result = toolPresentation(tool)
  return result.images.length > 0 || Boolean(result.browserSnapshots?.some(snapshot => snapshot.screenshot || snapshot.interaction?.screenshot))
}

/** A settled run can own a valid answer and only part of the requested images. */
export function hasPartialImageDelivery(message: ChatMessage): boolean {
  if (message.run?.stopReason === 'image_batch_partial') return true
  const frames = message.run?.imageBatch?.frames
  if (frames?.length) return frames.some(f => f.state === 'succeeded') &&
    frames.some(f => f.state === 'failed' || f.state === 'skipped' || f.state === 'cancelled')
  return message.tools.some(tool => partialImageCounts(tool) !== null)
}

/** A folded process can acknowledge the actual media outcome, not an inferred success from a file path. */
export function imageProcessOutcome(tools: readonly ToolActivity[], batch?: ImageBatch): string | undefined {
  const images = tools.filter(tool => tool.name === 'generate_image')
  if (images.length && batch?.frames.length && batch.frames.every(f => f.state !== 'running' && f.state !== 'queued')) {
    const complete = batch.frames.filter(f => f.state === 'succeeded').length
    if (complete && complete < batch.frames.length) return t('conversation.core.toolPresentation.imageBatchPartial', { complete, total: batch.frames.length })
    if (complete > 1) return t('conversation.core.toolPresentation.imageBatchDone', { count: complete })
  }
  if (images.length === 1) {
    const partial = partialImageCounts(images[0])
    if (partial) return t('conversation.core.toolPresentation.imageBatchPartial', { complete: partial.succeeded, total: partial.total })
    const labels: Partial<Record<ToolActivity['state'], string>> = {
      done: t('conversation.core.toolPresentation.imageDone'),
      error: t('conversation.core.toolPresentation.imageError'),
      interrupted: t('conversation.core.toolPresentation.imageInterrupted'),
      cancelled: t('conversation.core.toolPresentation.imageCancelled'),
      unknown: t('conversation.core.toolPresentation.imageUnknown')
    }
    return labels[images[0].state]
  }
  const mediaTools = tools.filter(tool => tool.name === 'generate_video' || tool.name === 'generate_audio' || tool.name === 'generate_music' || tool.name === 'transcribe_audio')
  if (mediaTools.length !== 1) return undefined
  const target = mediaTools[0]
  if (target.name === 'generate_video') {
    const labels: Partial<Record<ToolActivity['state'], string>> = {
      done: t('conversation.core.toolPresentation.videoDone'),
      error: t('conversation.core.toolPresentation.videoError'),
      interrupted: t('conversation.core.toolPresentation.videoInterrupted'),
      cancelled: t('conversation.core.toolPresentation.videoCancelled'),
      unknown: t('conversation.core.toolPresentation.videoUnknown')
    }
    return labels[target.state]
  }
  if (target.name === 'generate_audio') {
    const labels: Partial<Record<ToolActivity['state'], string>> = {
      done: t('conversation.core.toolPresentation.audioDone'),
      error: t('conversation.core.toolPresentation.audioError'),
      interrupted: t('conversation.core.toolPresentation.audioInterrupted'),
      cancelled: t('conversation.core.toolPresentation.audioCancelled'),
      unknown: t('conversation.core.toolPresentation.audioUnknown')
    }
    return labels[target.state]
  }
  if (target.name === 'generate_music') {
    const labels: Partial<Record<ToolActivity['state'], string>> = {
      done: t('conversation.core.toolPresentation.musicDone'),
      error: t('conversation.core.toolPresentation.musicError'),
      interrupted: t('conversation.core.toolPresentation.musicInterrupted'),
      cancelled: t('conversation.core.toolPresentation.musicCancelled'),
      unknown: t('conversation.core.toolPresentation.musicUnknown')
    }
    return labels[target.state]
  }
  const labels: Partial<Record<ToolActivity['state'], string>> = {
    done: t('conversation.core.toolPresentation.transcribeDone'),
    error: t('conversation.core.toolPresentation.transcribeError'),
    interrupted: t('conversation.core.toolPresentation.transcribeInterrupted'),
    cancelled: t('conversation.core.toolPresentation.transcribeCancelled'),
    unknown: t('conversation.core.toolPresentation.transcribeUnknown')
  }
  return labels[target.state]
}

/** Image receipts retain their preview renderer inside the process disclosure;
 * commands stay in chronological order inside the process rather than detaching below it. */
export function sessionToolKind(tool: ToolActivity): SessionToolKind {
  // A live supplement receipt confirms queued input; only a real invocation
  // supplies the child identity and result needed for a separate agent card.
  if (['subagent', 'subagent_start'].includes(tool.name) || tool.subagent || tool.subagentRef) return 'subagent'
  if (tool.commandJob) return 'command'
  if (tool.change || tool.changes?.length) return 'file-change'
  if (sessionToolHasImages(tool)) return 'visual'
  return 'compact'
}

export function isSessionStandaloneTool(tool: ToolActivity, _turnRunning = true): boolean {
  // Keep foreground and background commands inside the chronological process timeline
  // while a turn is running or waiting so completed commands never detach below later steps.
  return sessionToolKind(tool) === 'subagent'
}

/** Parent aggregation is valid only when the receipt names this child as its producer. */
export function sessionToolChanges(tool: Pick<ToolActivity, 'change' | 'changes'>, sessionId: string, receiptParentSessionId?: string): EngineFileChange[] {
  if (!sessionId) return []
  return mergeFileChanges([...(tool.change ? [tool.change] : []), ...(tool.changes ?? [])]
    .filter(change => ownsFileChange(change, sessionId, receiptParentSessionId)))
}

/** Keep exact wire text separate from readable previews, including invalid/partial JSON. */
export function sessionToolTechnicalFields(tool: Pick<ToolActivity, 'args' | 'result' | 'error'>): Array<{ key: string; label: string; raw: string }> {
  return [
    { key: 'args', label: t('conversation.core.toolPresentation.rawInput'), raw: tool.args },
    { key: 'result', label: t('conversation.core.toolPresentation.rawOutput'), raw: tool.result },
    ...typeof tool.error === 'string' ? [{ key: 'error', label: t('conversation.core.toolPresentation.rawError'), raw: tool.error }] : []
  ]
}
