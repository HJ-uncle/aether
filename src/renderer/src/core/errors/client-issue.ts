import { issueDiagnostic } from './issue-diagnostics'
import { t } from '../i18n'

const ISSUE_OPERATIONS = [
  'subagent-sync',
  'subagent-transcript',
  'subagent-history',
  'subagent-result',
  'subagent-followup',
  'subagent-stop',
  'session-history',
  'session-queue',
  'session-run',
  'command-output',
  'command-receipt',
  'command-stop',
  'command-run'
] as const
export type IssueOperation = typeof ISSUE_OPERATIONS[number]
export type IssueLevel = 'silent' | 'recovering' | 'notice' | 'action' | 'critical'
export type IssueKind = 'superseded' | 'transient' | 'timeout' | 'unavailable' | 'conflict' | 'not-found' | 'permission' | 'invalid-input' | 'unconfirmed' | 'execution-failed' | 'unknown'
export interface IssueContext {
  operation: IssueOperation
  intent: 'background-read' | 'user-read' | 'mutation' | 'execution'
  hasContent: boolean
  consecutiveFailures?: number
  superseded?: boolean
  code?: string | number
}
export interface ClientIssue {
  kind: IssueKind
  level: IssueLevel
  message: string
  diagnostic?: string
  recovery: 'none' | 'read' | 'reconcile' | 'manual'
}

function classify(code: string, cause: unknown): IssueKind {
  const text = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : ''
  if (/^(?:40[13](?:00)?|EACCES|EPERM|FORBIDDEN|PERMISSION_DENIED)$/i.test(code) || /权限不足|无权访问|没有权限|\b(?:EACCES|EPERM)\b/.test(text)) return 'permission'
  if (/^(404(00)?|ENOENT|NOT_FOUND)$/i.test(code)) return 'not-found'
  if (/^(400(00)?|422(00)?|INVALID_ARGUMENT)$/i.test(code)) return 'invalid-input'
  if (/^409(00)?$/.test(code) || /identity-or-version-conflict/.test(code || text)) return 'conflict'
  if (/^(408|504|ETIMEDOUT)$/.test(code) || /timeout|timed out|超时/i.test(text)) return 'timeout'
  if (/^(429|5\d\d)(00)?$/.test(code)) return 'unavailable'
  if (/ECONNRESET|Failed to fetch|网络中断/i.test(text)) return 'transient'
  return 'unknown'
}

export function presentClientIssue(cause: unknown, context: IssueContext): ClientIssue {
  if (context.superseded) return { kind: 'superseded', level: 'silent', recovery: 'none', message: '' }
  const rawCode = context.code ?? (cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined)
  const code = typeof rawCode === 'string' || typeof rawCode === 'number' ? rawCode : undefined
  const kind = classify(String(code ?? ''), cause)
  const diagnostic = issueDiagnostic(cause, code)
  const initial = t(`core.clientIssue.${context.operation}.initial`)
  const delayed = t(`core.clientIssue.${context.operation}.delayed`)
  if (context.intent === 'execution') return { kind: 'execution-failed', level: 'critical', message: initial, diagnostic, recovery: 'none' }
  if (kind === 'permission' || kind === 'invalid-input' || kind === 'not-found') {
    const message = kind === 'permission' ? t('core.clientIssue.permission') : kind === 'not-found' ? t('core.clientIssue.notFound') : t('core.clientIssue.invalidInput')
    return { kind, level: 'action', message, diagnostic, recovery: 'none' }
  }
  // No transport failure proves whether a write was accepted. Never suggest replay.
  if (context.intent === 'mutation') return { kind: 'unconfirmed', level: 'action', diagnostic, recovery: 'reconcile',
    message: context.operation === 'session-queue' ? t('core.clientIssue.queueUnconfirmed') : delayed }
  const background = context.intent === 'background-read'
  const quiet = background && context.hasContent && (context.consecutiveFailures ?? 1) < 2
  return { kind, level: quiet ? 'recovering' : background && context.hasContent ? 'notice' : 'action',
    message: context.hasContent ? delayed : initial, diagnostic, recovery: 'read' }
}
