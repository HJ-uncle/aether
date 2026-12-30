import { sanitizeDiagnostic } from './issue-diagnostics'
import { t } from '../i18n'

// Match only at error presentation boundaries, never on arbitrary document or terminal text.
const translations: [RegExp, string][] = [
  [/\b(?:EACCES|EPERM|ACCESS_DENIED|PERMISSION_DENIED|FORBIDDEN)\b|permission denied|access (?:is )?denied|operation not permitted|\b403\b/i, 'core.localizedError.permission'],
  [/\b(?:401|unauthorized|unauthenticated)\b|invalid api key|authentication failed|token expired/i, 'core.localizedError.unauthorized'],
  [/\b(?:ENOENT|FILE_NOT_FOUND|DIRECTORY_NOT_FOUND)\b|no such file or directory|file not found/i, 'core.localizedError.enoent'],
  [/\b(?:ENOSPC|EDQUOT)\b|no space left/i, 'core.localizedError.enospc'],
  [/\bEBUSY\b|resource busy/i, 'core.localizedError.ebusy'],
  [/\bEEXIST\b|already exists/i, 'core.localizedError.eexist'],
  [/\bEROFS\b|read-only file system/i, 'core.localizedError.erofs'],
  [/\b(?:EDIT_VERSION_CONFLICT|WRITE_VERSION_CONFLICT|HASH_MISMATCH)\b|file has changed/i, 'core.localizedError.versionConflict'],
  [/\b(?:404|NOT_FOUND)\b|not found/i, 'core.localizedError.notFound'],
  [/\b(?:429|RATE_LIMIT_EXCEEDED)\b|too many requests|rate limit/i, 'core.localizedError.rateLimit'],
  [/\b(?:413|EFBIG)\b|payload too large|file too large/i, 'core.localizedError.tooLarge'],
  [/\b(?:408|504|ETIMEDOUT|ERR_TIMED_OUT|TIMEOUT)\b|timed out/i, 'core.localizedError.timeout'],
  [/\b(?:ECONNREFUSED|ERR_CONNECTION_REFUSED)\b|connection refused/i, 'core.localizedError.connectionRefused'],
  [/\b(?:ECONNRESET|ENOTFOUND|EAI_AGAIN|ERR_CONNECTION_\w+|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|NETWORK_ERROR)\b|failed to fetch|fetch failed|network(?: request)? error|socket hang up/i, 'core.localizedError.network'],
  [/\b(?:500|502|503|INTERNAL_SERVER_ERROR|SERVICE_UNAVAILABLE)\b|bad gateway|service unavailable|internal server error/i, 'core.localizedError.serverError'],
  [/\b(?:400|422|INVALID_ARGUMENTS?|INVALID_PARAMS)\b|bad request|invalid (?:argument|parameter|request)/i, 'core.localizedError.invalidParams'],
  [/expected (?:property name|double-quoted property name|',' or '}'|':' after property name)|not valid json|unterminated string in json/i, 'core.localizedError.invalidJson'],
  [/invalid json|unexpected token|unexpected end of json/i, 'core.localizedError.parseError'],
  [/\b(?:AbortError|ERR_ABORTED)\b|operation was aborted/i, 'core.localizedError.aborted']
]

/** Plain-text surfaces cannot host diagnostics. Never concatenate the cause into their labels. */
export function errorSummary(raw: string, fallback = t('core.localizedError.fallbackSummary')): string {
  const { message } = localizedError(raw, fallback)
  const suffix = t('core.localizedError.seeDiagnostics')
  const cleaned = message.endsWith(suffix)
    ? message.slice(0, -suffix.length).replace(/[:：]\s*$/, '')
    : message.replace(/：请查看诊断详情。$/, '')
  return cleaned.split(/\r?\n/, 1)[0].slice(0, 120)
}

export function localizedError(raw: string, fallback = t('core.localizedError.fallback')): { message: string; diagnostic?: string } {
  const text = raw.trim()
  if (!text) return { message: fallback }
  const diagnostic = sanitizeDiagnostic(text)
  const chinese = /\p{Script=Han}/u.test(text)
  const technical = /\b[A-Z][A-Z0-9]+_[A-Z0-9_]+\b|\b(?:error|failed|exception|code|undefined|null|HTTP)\b|[A-Za-z]+Error\b|[a-zA-Z]{2,}(?: +[a-zA-Z]{2,}){2,}|[：:]\s*[a-zA-Z][\w.-]*\s+[a-zA-Z]|[（(]\d{3,}[）)]/i.test(text)
  const prefix = /^([\p{Script=Han}]{0,24}(?:失败|异常|出错|不可用))[：:]/u.exec(text)?.[1]
  const sample = text.slice(0, 2048)
  const reasonKey = translations.find(([pattern]) => pattern.test(sample))?.[1]
  const reason = reasonKey ? t(reasonKey) : undefined
  const englishDetail = /(?:[：:]|\n)\s*[A-Za-z][\w.-]*(?:\s+[A-Za-z][\w.-]*)*\s*[!！。]?\s*$|^[a-z]+(?: [a-z]+)+[：:]/i.test(text)
  if (chinese && !technical && !englishDetail && !prefix && !reason && text === diagnostic) return { message: text }
  if (prefix && !technical && !englishDetail && !reason && text === diagnostic && /\p{Script=Han}/u.test(text.slice(prefix.length))) return { message: text }
  return { message: prefix ? t('core.localizedError.prefixed', { prefix, reason: reason ?? t('core.localizedError.seeDiagnostics') }) : reason ?? fallback, diagnostic }
}
