import type { TestResult } from '@renderer/core/engine/models'
import { t } from '@renderer/core/i18n'
import type { ModelKind } from '@shared/model-kind'
import { ImageHostCapabilityError } from '../../core/engine/model-settings-request'

export const GATEWAY_BATCH_TEST_CONCURRENCY = 10

/** Runs async tasks with a sliding concurrency pool: as soon as one finishes, the next starts immediately. */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
  shouldContinue: () => boolean = () => true
): Promise<R[]> {
  if (!items.length || !shouldContinue()) return []
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length))
  const results: R[] = []
  let cursor = 0
  const runWorker = async (): Promise<void> => {
    while (cursor < items.length && shouldContinue()) {
      const item = items[cursor++]
      results.push(await worker(item))
    }
  }
  await Promise.all(Array.from({ length: limit }, runWorker))
  return results
}

export interface ModelConnectionFeedback { kind: 'ok' | 'info' | 'error'; message: string }
export function modelConnectionError(cause: unknown): ModelConnectionFeedback {
  return cause instanceof ImageHostCapabilityError ? { kind: 'info', message: cause.message } : { kind: 'error', message: t('models.connection.unreachable') }
}

/** Reading a catalog entry proves neither support for generation nor permission to create media. */
export function modelConnectionFeedback(result: TestResult, kindOrImage: boolean | ModelKind): ModelConnectionFeedback {
  const kind: ModelKind = typeof kindOrImage === 'boolean' ? (kindOrImage ? 'image' : 'chat') : kindOrImage
  const latency = typeof result.latency === 'number' && Number.isFinite(result.latency) ? t('models.connection.latency', { latency: result.latency }) : ''
  if (result.verification === 'unverified') {
    const fallback = kind === 'video'
      ? t('models.connection.unverified.video')
      : kind === 'audio'
        ? t('models.connection.unverified.audio')
        : t('models.connection.unverified.image')
    return { kind: 'info', message: result.error || fallback }
  }
  if (!result.success) return { kind: 'error', message: result.error ? t('models.connection.failedWithReason', { error: result.error }) : t('models.connection.failedDefault') }
  if (result.verification === 'image-metadata') return { kind: 'ok', message: t('models.connection.imageMetadata', { latency }) }
  if (result.verification === 'voices-list') {
    const count = result.voices?.length ?? 0
    return { kind: 'ok', message: t('models.connection.voicesList', { latency, count }) }
  }
  if (result.verification === 'media-metadata') {
    return { kind: 'ok', message: t(kind === 'video' ? 'models.connection.mediaMetadata.video' : 'models.connection.mediaMetadata.audio', { latency }) }
  }
  if (kind === 'image') return { kind: 'info', message: t('models.connection.imageUnconfirmed') }
  if (kind === 'video' || kind === 'audio') return { kind: 'info', message: t(kind === 'video' ? 'models.connection.mediaUnverified.video' : 'models.connection.mediaUnverified.audio') }
  return { kind: 'ok', message: t('models.connection.ok', { latency, thinking: result.thinkingSupported ? t('models.connection.thinkingSupported') : '' }) }
}
