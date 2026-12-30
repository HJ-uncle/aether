import type { ChatMessage } from './useChat'
import type { PendingSteer } from './steer-queue'
import { t } from '../i18n'

export interface RootFollowupDisplay {
  requestKey: string
  rootRunId: string
  message: ChatMessage
  state: NonNullable<PendingSteer['state']> | 'pending' | 'added' | 'completed'
  label: string
  error?: string
  retryable?: boolean
}

/** Only unresolved local receipts. Persisted rows come from the owning turn. */
export function projectRootFollowupDisplay(input: {
  sessionId: string
  messages: readonly ChatMessage[]
  pending: readonly PendingSteer[]
}): RootFollowupDisplay[] {
  if (!input.pending.length) return []

  const deliveredClientIds = new Set<string>()
  let latestRunId = ''
  let latestTurnId: string | undefined
  for (const message of input.messages) {
    const requestKey = message.clientMessageId ?? message.rootFollowup?.messageId
    if (message.role === 'user' && !message.childSenderId && !message.collaborationOrigin && requestKey &&
      (!message.run || message.run.sessionId === input.sessionId)) {
      deliveredClientIds.add(JSON.stringify([message.runId ?? message.run?.runId, requestKey]))
    }
    if (message.run?.sessionId === input.sessionId) {
      latestRunId = message.run.runId
      latestTurnId = message.run.turnId
    } else if (message.runId) {
      latestRunId = message.runId
      latestTurnId = message.conversationId
    }
  }

  const result: RootFollowupDisplay[] = []
  for (const item of input.pending) {
    if (item.sessionId !== input.sessionId) continue
    const rootRunId = item.runId || latestRunId
    if (deliveredClientIds.has(JSON.stringify([rootRunId, item.clientMessageId])) ||
      !item.runId && deliveredClientIds.has(JSON.stringify([undefined, item.clientMessageId]))) continue
    result.push({
      requestKey: item.clientMessageId,
      rootRunId,
      state: item.state ?? 'pending',
      label: item.state === 'sending' ? t('conversation.s2.composer.sending')
        : item.state === 'failed' ? t('conversation.core.followup.failed')
          : item.state === 'unconfirmed' ? t('conversation.core.followup.unconfirmed') : t('core.rootFollowup.queued'),
      error: item.error,
      retryable: item.origin === 'composer' && item.retryable,
      message: {
        id: `steer-pending:${item.clientMessageId}`,
        clientMessageId: item.clientMessageId,
        role: 'user',
        content: item.message,
        ...(item.attachments?.length ? { attachments: item.attachments } : {}),
        ...(rootRunId ? { runId: rootRunId } : {}),
        ...(latestTurnId ? { conversationId: latestTurnId } : {}),
        thinking: '',
        tools: [],
        items: [],
        status: 'done',
        createdAt: item.createdAt
      }
    })
  }
  return result.sort((left, right) => left.message.createdAt - right.message.createdAt || left.requestKey.localeCompare(right.requestKey))
}
