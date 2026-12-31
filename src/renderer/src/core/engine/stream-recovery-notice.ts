import type { StreamRecoveryReason } from '@shared/stream-event'
import type { RecoveryState } from './chat-recovery-loop'
import type { ChatRecoverySnapshot } from './chat-recovery'
import { t } from '../i18n'

export interface StreamRecoveryNotice { reason: StreamRecoveryReason; restored: boolean; incomplete?: boolean; executionFinished?: boolean }

/** A recovered prefix can be exact without containing the whole execution. */
export function snapshotRecoveryNotice(snapshot: ChatRecoverySnapshot, previous: StreamRecoveryNotice | null): StreamRecoveryNotice | null {
  if (snapshot.publicationRecovery) {
    const status = (snapshot.executionRun ?? snapshot.run)?.status
    return { reason: 'retention-gap', restored: true, incomplete: true,
      executionFinished: Boolean(status && ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(status)) }
  }
  return previous ? { ...previous, restored: true, incomplete: false } : null
}

/** @deprecated Prefer getSyncingMessages() for reactive locale updates. Retained for ConversationView.tsx outside core/. */
export const SYNCING_MESSAGES = '正在同步消息…'
/** @deprecated Prefer getReconnectingMessages() for reactive locale updates. Retained for ConversationView.tsx / SessionConnectionNotice.tsx outside core/. */
export const RECONNECTING_MESSAGES = '连接中断，正在重新连接…'
export const getSyncingMessages = () => t('core.streamRecovery.syncing')
export const getReconnectingMessages = () => t('core.streamRecovery.reconnecting')

/** A restored snapshot and a reattached live connection are different observations. */
export function streamRecoveryNoticeText(notice: StreamRecoveryNotice | null, state: Pick<RecoveryState, 'phase' | 'failures'>): string | null {
  if (!notice) return null
  if (state.phase === 'blocked') return t('core.streamRecovery.incompleteCheckConn')
  if (notice.incomplete) return notice.executionFinished
    ? t('core.streamRecovery.doneIncomplete')
    : t('core.streamRecovery.runningIncomplete')
  if (notice.restored) {
    return state.failures > 0 && (state.phase === 'retrying' || state.phase === 'connecting')
      ? getReconnectingMessages() : null
  }
  if (notice.reason === 'stream-changed' || notice.reason === 'child-gap') return null
  if (notice.reason === 'invalid-cursor') return state.failures ? null : getSyncingMessages()
  if (state.phase === 'retrying' && state.failures > 0) return t('core.streamRecovery.snapshotRetrying')
  const cause = notice.reason === 'invalid-event' ? t('core.streamRecovery.invalidEvent') : t('core.streamRecovery.gap')
  return t('core.streamRecovery.resyncing', { cause })
}
