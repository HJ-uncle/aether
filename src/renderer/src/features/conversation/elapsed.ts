import { t } from '@renderer/core/i18n'

/** Keep long-running clocks readable without losing the seconds they still update. */
export function formatSessionElapsed(durationMs: number, compact = false): string {
  const totalSeconds = Number.isFinite(durationMs) ? Math.max(0, Math.floor(durationMs / 1000)) : 0
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor(totalSeconds % 3600 / 60)
  const seconds = totalSeconds % 60
  if (compact) {
    return [
      hours ? t('conversation.core.elapsed.hours', { count: hours }) : '',
      minutes ? t('conversation.core.elapsed.minutes', { count: minutes }) : '',
      seconds ? t('conversation.core.elapsed.seconds', { count: seconds }) : ''
    ].filter(Boolean).join(' ') || t('conversation.core.elapsed.zeroSeconds')
  }
  if (hours > 0) return t('conversation.core.elapsed.hms', { hours, minutes, seconds })
  if (minutes > 0) return t('conversation.core.elapsed.ms', { minutes, seconds })
  return t('conversation.core.elapsed.seconds', { count: seconds })
}
