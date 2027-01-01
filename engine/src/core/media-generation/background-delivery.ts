/**
 * Chat media jobs that outlived their turn's wait window keep running in the background.
 * When they settle, their result (or failure) is attached to the original answer automatically.
 */
import { randomUUID } from 'node:crypto'
import type { FinalResultItem } from '../final-result.js'
import { mediaJobs, type MediaJobManager } from '../media-jobs/manager.js'
import { isTerminalMediaJobStatus, type MediaJobRecord } from '../media-jobs/types.js'
import { emitMediaJobDelivered } from '../media-jobs/events.js'
import { sessionMediaAssets, type MediaAssetRecord, type SessionMediaAssetStore } from '../../storage/media-assets/index.js'
import { finalResults, type FinalResultStore } from '../../storage/results/index.js'

const CHAT_JOB_RE = /^chat-(video|audio-tts|audio-music):([^:]+):(.+)$/
const BUSY_RETRY_MS = 5_000
const BUSY_RETRY_LIMIT = 24

export type SettleState = 'attached' | 'duplicate' | 'busy' | 'unavailable' | 'ignored'

export interface ChatMediaJobRef {
  rootRunId: string
  toolCallId: string
  label: string
}

/** Only jobs submitted by the chat media tools carry a turn identity; timeline/graph jobs do not. */
export function chatMediaJobRef(job: Pick<MediaJobRecord, 'idempotencyKey'>): ChatMediaJobRef | undefined {
  const match = CHAT_JOB_RE.exec(job.idempotencyKey)
  if (!match) return undefined
  return {
    rootRunId: match[2],
    toolCallId: match[3],
    label: match[1] === 'video' ? '视频' : match[1] === 'audio-music' ? '音乐' : '配音',
  }
}

export interface BackgroundMediaDeps {
  jobs?: MediaJobManager
  assets?: SessionMediaAssetStore
  results?: FinalResultStore
}

const pending = new Set<string>()
const inFlight = new Set<string>()
let listening = false

/** Called when the turn stops waiting; the job itself keeps running in the manager. */
export function registerBackgroundMediaDelivery(jobId: string): void {
  pending.add(jobId)
  ensureBackgroundMediaDelivery()
}

export function ensureBackgroundMediaDelivery(deps: BackgroundMediaDeps = {}): void {
  if (listening) return
  listening = true
  ;(deps.jobs ?? mediaJobs).onTerminal(job => {
    if (!pending.delete(job.jobId)) return
    void settleBackgroundMedia(job, deps).catch(() => undefined)
  })
}

/** Immutable session asset; playback/export goes through mediaAssetId, no workspace copy needed. */
export function sessionMediaDeliverable(job: MediaJobRecord, asset: MediaAssetRecord): FinalResultItem {
  const id = randomUUID()
  return {
    id, assetId: id, name: asset.name, path: `session-media://${asset.assetId}/${asset.name}`,
    mimeType: asset.mimeType, size: asset.sizeBytes, sha256: asset.sha256, kind: 'file',
    mediaAssetId: asset.assetId, mediaJobId: job.jobId,
    ...(asset.durationMs !== undefined ? { durationMs: asset.durationMs } : {}),
    ...(asset.width !== undefined ? { width: asset.width } : {}),
    ...(asset.height !== undefined ? { height: asset.height } : {}),
  }
}

/** Attach a settled chat job to its turn's answer. Idempotent: an already attached job reports 'duplicate'. */
export async function settleBackgroundMedia(job: MediaJobRecord, deps: BackgroundMediaDeps = {}, retry = 0): Promise<SettleState> {
  const ref = chatMediaJobRef(job)
  if (!ref || !isTerminalMediaJobStatus(job.status)) return 'ignored'
  if (inFlight.has(job.jobId)) return 'busy'
  inFlight.add(job.jobId)
  try {
    const assets = deps.assets ?? sessionMediaAssets, results = deps.results ?? finalResults
    let item: FinalResultItem | undefined, note: string
    if (job.status === 'succeeded' && job.outputAssetId) {
      const asset = await assets.getById(job.tenantId, job.sessionId, job.outputAssetId)
      if (!asset) return 'unavailable'
      item = sessionMediaDeliverable(job, asset)
      note = `${ref.label}已在后台生成完成，已自动补充到本条回复。`
    } else if (job.status === 'cancelled') {
      note = `${ref.label}的后台生成已取消。`
    } else {
      note = `${ref.label}的后台生成失败${job.errorMessage ? `：${job.errorMessage}` : '。'}`
    }
    const outcome = await results.appendSettledMedia(job.tenantId, job.sessionId, ref.rootRunId, { ...(item ? { item } : {}), note })
    if (outcome.state === 'busy' && retry < BUSY_RETRY_LIMIT) {
      setTimeout(() => void settleBackgroundMedia(job, deps, retry + 1).catch(() => undefined), BUSY_RETRY_MS)
      return 'busy'
    }
    if (outcome.state === 'attached') {
      emitMediaJobDelivered({
        tenantId: job.tenantId, sessionId: job.sessionId, runId: ref.rootRunId, jobId: job.jobId,
        status: item ? 'attached' : 'failed',
      })
    }
    return outcome.state
  } catch (err) {
    if (retry < BUSY_RETRY_LIMIT) {
      setTimeout(() => void settleBackgroundMedia(job, deps, retry + 1).catch(() => undefined), BUSY_RETRY_MS)
      return 'busy'
    }
    throw err
  } finally {
    inFlight.delete(job.jobId)
  }
}
