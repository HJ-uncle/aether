import { ipcErrorMessage } from '../ipc-error'
import { t } from '../i18n'

// Diagnostics are opt-in. Apply the same boundary before rendering and copying.
export function sanitizeDiagnostic(text: string): string {
  const bounded = text.slice(0, 16_000)
  return bounded
    .replace(/(?:authorization|cookie|(?:access|refresh|id)[_-]?token|token|api[_-]?key|password|secret|credential)["']?\s*[:=]\s*[^\r\n]*/gi, t('core.diagnostics.redacted'))
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+|\bsk-[\w-]{8,}/gi, t('core.diagnostics.redacted'))
    .replace(/(https?:\/\/)[^\s/@]+@/gi, `$1${t('core.diagnostics.redacted')}@`)
    .slice(0, 16_000) + (text.length > bounded.length ? t('core.diagnostics.truncated') : '')
}

export function issueDiagnostic(cause: unknown, code?: string | number): string | undefined {
  const message = typeof cause === 'string' || cause instanceof Error ? ipcErrorMessage(cause) :
    cause && typeof cause === 'object' && 'message' in cause && typeof cause.message === 'string' ? cause.message : ''
  return sanitizeDiagnostic([code == null ? '' : t('core.diagnostics.errorCode', { code }), message].filter(Boolean).join('\n')) || undefined
}
