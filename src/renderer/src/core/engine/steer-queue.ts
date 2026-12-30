import type { EngineRequestResult } from '@shared/ipc'
import { t } from '../i18n'
import { request } from './client'
import { serializeChatAttachments } from './chat-send-request'
import { getEngineSource, isRemoteEngine, subscribeEngineSource } from './source'
import type { ChatAttachment } from './useChat'

export interface PendingSteer {
  clientMessageId: string
  sessionId: string
  runId?: string
  message: string
  attachments?: ChatAttachment[]
  createdAt: number
  origin?: 'composer' | 'queue' | 'inline'
  state?: 'sending' | 'queued' | 'failed' | 'unconfirmed'
  retryable?: boolean
  error?: string
}

export type SendSteerResult =
  | { outcome: 'queued'; clientMessageId: string }
  | { outcome: 'not_active'; error: string }
  | { outcome: 'failed'; error: string; unconfirmed?: boolean; retryable?: boolean }

const EMPTY_STEERS: readonly PendingSteer[] = []
const queueBySession = new Map<string, PendingSteer[]>()
const listeners = new Set<() => void>()

subscribeEngineSource(() => {
  if (!queueBySession.size) return
  queueBySession.clear()
  notify()
})

function notify(): void {
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      // Listener errors must not break queue notifications.
    }
  }
}

export function subscribeSteerQueue(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getPendingSteers(sessionId?: string | null): readonly PendingSteer[] {
  if (!sessionId) return EMPTY_STEERS
  return queueBySession.get(sessionId) ?? EMPTY_STEERS
}

export function acknowledgeSteer(sessionId: string, clientMessageId: string, runId?: string): void {
  const existing = queueBySession.get(sessionId)
  if (!existing?.length) return
  const next = existing.filter(item => item.clientMessageId !== clientMessageId || (runId && item.runId && item.runId !== runId))
  if (next.length === existing.length) return
  if (next.length === 0) queueBySession.delete(sessionId)
  else queueBySession.set(sessionId, next)
  notify()
}

export function clearSessionSteers(sessionId: string): void {
  if (!queueBySession.has(sessionId)) return
  queueBySession.delete(sessionId)
  notify()
}

/** Completion alone isn't proof that an outstanding supplement was included. */
export function settleSessionSteers(sessionId: string, runId?: string): void {
  const existing = queueBySession.get(sessionId)
  if (!existing) return
  const next = existing.map(item => {
    if (!item.origin || (runId && item.runId !== runId) || item.state === 'failed' || item.state === 'unconfirmed') return item
    return { ...item, state: 'unconfirmed' as const }
  })
  if (next.every((item, i) => item === existing[i])) return
  queueBySession.set(sessionId, next)
  notify()
}

interface SteerReply {
  code?: string
  queued?: boolean
  clientMessageId?: string
  runId?: string
}

function steerFailure(response: EngineRequestResult<SteerReply>): SendSteerResult {
  const failed = (error: string): SendSteerResult => ({ outcome: 'failed', error })
  if (response.localFailure === 'target_changed') return failed(t('conversation.s2.followup.targetChanged'))
  if (response.localFailure === 'invalid_path') return failed(t('conversation.s2.followup.remoteAttachmentNextTurn'))
  if (response.localFailure === 'remote_unsupported' || response.code === 405 || response.code === 501) {
    return failed(t('conversation.s2.followup.unsupported'))
  }
  // A missing route or a desktop-side conflict says nothing about the state of the run.
  const reason = response.data?.code ?? response.message
  if (response.code === 404 && reason === 'NO_ACTIVE_RUN') {
    return { outcome: 'not_active', error: t('conversation.s2.followup.taskEnded') }
  }
  if (response.code === 409 && reason === 'RUN_MISMATCH') return failed(t('conversation.s2.followup.runChanged'))
  if (response.code === 404) return failed(t('conversation.s2.followup.unavailable'))
  if (response.code >= 400 && response.code < 500 && ![408, 499].includes(response.code)) {
    return { outcome: 'failed', error: t('conversation.s2.followup.rejected'), retryable: response.code === 429 }
  }
  return { outcome: 'failed', error: t('conversation.s2.followup.unconfirmed'), unconfirmed: true }
}

export async function sendSteer(input: {
  sessionId: string
  runId?: string
  message: string
  attachments?: ChatAttachment[]
  origin?: PendingSteer['origin']
  retryId?: string
}): Promise<SendSteerResult> {
  const source = getEngineSource()
  const existing = getPendingSteers(input.sessionId)
  const retry = input.retryId ? existing.find(item => item.clientMessageId === input.retryId && item.origin === input.origin &&
    item.runId === input.runId && item.state === 'failed' && item.retryable) : undefined
  if (input.retryId && !retry) return { outcome: 'failed', error: t('conversation.core.followup.changed') }
  const clientMessageId = retry?.clientMessageId ?? crypto.randomUUID()
  const entry: PendingSteer = {
    clientMessageId,
    sessionId: input.sessionId,
    ...(input.runId ? { runId: input.runId } : {}),
    message: input.message,
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    createdAt: retry?.createdAt ?? Date.now(),
    ...(input.origin ? { origin: input.origin, state: 'sending' as const } : {})
  }

  queueBySession.set(input.sessionId, retry ? existing.map(item => item === retry ? entry : item) : [...existing, entry])
  notify()

  let result: SendSteerResult
  try {
    const response = await request<SteerReply>({
      method: 'POST',
      path: `/sessions/${encodeURIComponent(input.sessionId)}/steer`,
      body: {
        message: input.message,
        clientMessageId,
        ...(input.runId ? { expectedRunId: input.runId } : {}),
        ...(input.attachments?.length ? { attachments: serializeChatAttachments(input.attachments, isRemoteEngine()) } : {})
      }
    })

    if (response.ok && response.data?.queued === true && response.data.clientMessageId === clientMessageId &&
      (!input.runId || response.data.runId === input.runId)) {
      result = { outcome: 'queued', clientMessageId }
    } else result = steerFailure(response)
  } catch {
    result = { outcome: 'failed', error: t('conversation.s2.followup.unconfirmed'), unconfirmed: true }
  }
  if (source !== getEngineSource()) return { outcome: 'failed', error: t('conversation.s2.followup.targetChanged') }
  if (!input.origin) {
    if (result.outcome !== 'queued') acknowledgeSteer(input.sessionId, clientMessageId)
    return result
  }
  // The stream may have committed the real row before this HTTP response.
  const current = getPendingSteers(input.sessionId)
  if (!current.includes(entry)) return result
  const updated: PendingSteer = result.outcome === 'queued' ? { ...entry, state: 'queued' } : {
    ...entry, error: result.error,
    state: result.outcome === 'failed' && result.unconfirmed ? 'unconfirmed' : 'failed',
    retryable: result.outcome === 'failed' && result.retryable
  }
  queueBySession.set(input.sessionId, current.map(item => item === entry ? updated : item))
  notify()
  return result
}
