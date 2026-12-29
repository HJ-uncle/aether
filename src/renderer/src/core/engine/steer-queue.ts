import type { EngineRequestResult } from '@shared/ipc'
import { t } from '../i18n'
import { request } from './client'
import { serializeChatAttachments } from './chat-send-request'
import { isRemoteEngine } from './source'
import type { ChatAttachment } from './useChat'

export interface PendingSteer {
  clientMessageId: string
  sessionId: string
  runId?: string
  message: string
  attachments?: ChatAttachment[]
  createdAt: number
}

export type SendSteerResult =
  | { outcome: 'queued'; clientMessageId: string }
  | { outcome: 'not_active'; error: string }
  | { outcome: 'failed'; error: string }

const EMPTY_STEERS: readonly PendingSteer[] = []
const queueBySession = new Map<string, PendingSteer[]>()
const listeners = new Set<() => void>()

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
    return failed(t('conversation.s2.followup.rejected'))
  }
  return failed(t('conversation.s2.followup.unconfirmed'))
}

export async function sendSteer(input: {
  sessionId: string
  runId?: string
  message: string
  attachments?: ChatAttachment[]
}): Promise<SendSteerResult> {
  const clientMessageId = crypto.randomUUID()
  const entry: PendingSteer = {
    clientMessageId,
    sessionId: input.sessionId,
    ...(input.runId ? { runId: input.runId } : {}),
    message: input.message,
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    createdAt: Date.now()
  }

  const existing = queueBySession.get(input.sessionId) ?? []
  queueBySession.set(input.sessionId, [...existing, entry])
  notify()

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
      return { outcome: 'queued', clientMessageId }
    }

    acknowledgeSteer(input.sessionId, clientMessageId)
    return steerFailure(response)
  } catch {
    acknowledgeSteer(input.sessionId, clientMessageId)
    return { outcome: 'failed', error: t('conversation.s2.followup.unconfirmed') }
  }
}
