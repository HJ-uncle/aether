import { sanitizeDiagnostic } from '../../core/errors/issue-diagnostics'
import { denialSummary } from '../../core/engine/tool-feedback'
import { t } from '@renderer/core/i18n'
import type { RootRun } from '@shared/root-run'

export type SessionErrorContext = Pick<RootRun, 'status' | 'runId' | 'error' | 'stopReason'>

export interface SessionErrorPresentation {
  title: string
  summary: string
  detail: string
  /** A terminal Work error can be safely offered as a user initiated retry. */
  retryable: boolean
  preferEdit?: boolean
  status?: string
  runId?: string
  code?: string
}

const MAX_DETAIL_LENGTH = 16_000
const STATUS_LABEL_KEYS: Record<string, string> = {
  queued: 'conversation.core.error.status.queued',
  running: 'conversation.core.error.status.running',
  cancelling: 'conversation.core.error.status.cancelling',
  succeeded: 'conversation.core.error.status.succeeded',
  failed: 'conversation.core.error.status.failed',
  cancelled: 'conversation.core.error.status.cancelled',
  blocked: 'conversation.core.error.status.blocked',
  interrupted: 'conversation.core.error.status.interrupted',
  waiting: 'conversation.core.error.status.waiting'
}

export function sessionErrorStatusLabel(status: string): string {
  const key = STATUS_LABEL_KEYS[status]
  return key ? t(key) : status
}

function parseState(raw: string): Record<string, unknown> | undefined {
  const match = raw.match(/\[子任务状态\]\s*(\{[^\n]*\})/)
  if (!match) return undefined
  try {
    const value: unknown = JSON.parse(match[1])
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  } catch { return undefined }
}

function textField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function modelResponseIssue(raw: string, state: Record<string, unknown> | undefined): 'output-limit' | 'incomplete-response' | undefined {
  const status = textField(state?.status)
  if (status && status !== 'failed' && status !== 'interrupted') return undefined
  const code = textField(state?.errorCode)?.toUpperCase()
  const stopReason = textField(state?.stopReason)?.toLowerCase()
  if (code === 'OUTPUT_LIMIT' || stopReason === 'output_limit') return 'output-limit'
  if (code === 'INCOMPLETE_RESPONSE' || stopReason === 'incomplete_response') return 'incomplete-response'
  // Older providers used the same sentence for multiple causes. Without the
  // structured reason, report only incompleteness, never guess a length limit.
  if (!code && !stopReason && raw === 'Model response ended before completion') return 'incomplete-response'
  return undefined
}

function responsesGatewayReason(text: string): string | undefined {
  const match = /^Responses gateway failed(?:\s*\(([^)]+)\))?(?::\s*([\s\S]*)|\.?)?$/i.exec(text.trim())
  if (!match) return undefined
  const code = match[1]?.trim().toLowerCase() ?? ''
  const message = match[2]?.trim() ?? ''
  if (code === 'rate_limit_exceeded') return t('conversation.core.error.rateLimitExceeded')
  if (code === 'gateway_timeout') return t('conversation.core.error.gatewayTimeout')
  if (code === 'upstream_error' || code === 'upstream_stream_error' || code === 'bad_gateway'
    || /\b(?:upstream[_ ](?:stream[_ ])?error|upstream request failed)\b/i.test(message)) {
    return t('conversation.core.error.upstreamError')
  }
  if (code === 'service_unavailable' || code === 'overloaded_error' || code === 'server_error' || code === 'internal_error') {
    return t('conversation.core.error.serviceUnavailable')
  }
  return t('conversation.core.error.gatewayError')
}

function knownReason(raw: string, state: Record<string, unknown> | undefined, original?: string): string | undefined {
  // Structured terminal state is authoritative.  Do not let a successful
  // result that quotes an old error code become a new error card.
  const structured = `${textField(state?.errorCode) ?? ''} ${textField(state?.stopReason) ?? ''}`.trim()
  const haystack = (state ? structured : raw).toLowerCase()
  const status = textField(state?.status)
  const isProviderFailure = !state || ((status === 'failed' || status === 'interrupted')
    && (!state.stopReason || state.stopReason === 'provider_error')
    && (!state.errorCode || state.errorCode === 'PROVIDER_ERROR'))
  if (isProviderFailure) {
    const gateway = responsesGatewayReason(original || raw)
    if (gateway) return gateway
  }
  if (haystack.includes('engine_restarted') || haystack.includes('engine restarted')) return t('conversation.core.error.engineRestarted')
  if (haystack.includes('empty_output') || haystack.includes('no final answer')) return t('conversation.core.error.emptyOutput')
  if (haystack.includes('context_limit') || haystack.includes('context limit')) return t('conversation.core.error.contextLimit')
  if (haystack.includes('output_limit') || haystack.includes('output limit')) return t('conversation.core.error.outputLimit')
  if (haystack.includes('incomplete_response') || haystack.includes('incomplete response')) return t('conversation.core.error.incompleteResponse')
  if (haystack.includes('timeout') || haystack.includes('timed out')) return t('conversation.core.error.timeout')
  if (haystack.includes('step_limit') || haystack.includes('steps limit') || haystack.includes('max_steps') || haystack.includes('maximum iterations')) return t('conversation.core.error.stepLimit')
  if (haystack.includes('usage_limit') || haystack.includes('rate limit')) return t('conversation.core.error.rateLimitExceeded')
  if (haystack.includes('authorization') || haystack.includes('needs approval')) return t('conversation.core.error.authorization')
  // Generic provider failures may carry the specific cause only in the original diagnostic.
  if (!state || status === 'failed' || status === 'interrupted') {
    if (state?.errorCode === 'CAPACITY_RETRIES_EXHAUSTED') {
      const attempts = typeof state.retryAttempts === 'number' && Number.isFinite(state.retryAttempts) && state.retryAttempts >= 0
        ? Math.floor(state.retryAttempts) : undefined
      if (attempts !== undefined) {
        return t('conversation.core.error.capacityRetriesExhausted', { count: attempts })
      }
      return t('conversation.core.error.capacityRetriesExhaustedGeneric')
    }
    const capacity = /\b(?:capacity_exceeded|model capacity is unavailable)\b/i
    if (capacity.test(haystack) || (state && (capacity.test(original ?? '') || capacity.test(raw)))) {
      return t('conversation.core.error.capacityExceeded')
    }
  }
  if (isProviderFailure && /\bazureai_error_chunk\s+code\s*:\s*server_error\b/i.test(original || raw)) {
    return t('conversation.core.error.azureServerError')
  }
  // HTTP/SSE envelopes are provider diagnostics, not a user-facing answer.
  // A successful or pending structured state must not be reclassified from a
  // quoted transport error in its text; known structured reasons take priority.
  if ((!state || status === 'failed' || status === 'interrupted') && /^5\d{2}\s+(?:event:\s*error\b|(?:data:\s*)?\{)/i.test(raw)) {
    return t('conversation.core.error.serverTemporaryError')
  }
  return undefined
}

function humanSummary(raw: string): string | undefined {
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const explicit = lines.find(line => /^子代理(?:未完成|已取消|需要授权)[：:]/.test(line))
  if (explicit) return explicit.replace(/^子代理(?:未完成|已取消|需要授权)[：:]/, '').trim()
  return lines.find(line => !line.startsWith('[子代理最终结果') && !line.startsWith('[子任务状态]') &&
    !line.startsWith('以上为当前调用的机器状态') && !line.startsWith('原始诊断') && !line.startsWith('{') &&
    !/^部分结果(?:（[^）]+）)?[：:]/.test(line))
}

function validationIssueSummary(raw: string): string | undefined {
  const text = raw.trim()
  if (text.length > MAX_DETAIL_LENGTH || !text.startsWith('[') || !text.endsWith(']')) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return undefined }
  if (!Array.isArray(parsed) || parsed.length === 0) return undefined
  const isIssue = (item: unknown): item is Record<string, unknown> => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    const record = item as Record<string, unknown>
    return typeof record.code === 'string' && typeof record.message === 'string'
      && (record.path === undefined || Array.isArray(record.path))
  }
  if (!parsed.every(isIssue)) return undefined
  const tooBigArray = parsed.find(item => item.code === 'too_big' && item.type === 'array'
    && typeof item.maximum === 'number' && Number.isFinite(item.maximum))
  if (tooBigArray) {
    return t('conversation.core.error.validationTooBigArray', { maximum: tooBigArray.maximum as number })
  }
  return t('conversation.core.error.validationFailed')
}

// Stored runs predate the structured error code. Accept only the old SDK envelope,
// not a quoted code in a transcript or a different authoritative terminal reason.
function inspectionNotice(raw: string, code?: string): { summary: string; id?: string } | undefined {
  const bounded = raw.length <= 8192 ? raw.trim() : ''
  const safeId = (v: unknown): string | undefined => typeof v === 'string' &&
    (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) || /^(?:req|request|msg|resp)_[A-Za-z0-9]{8,64}$/.test(v)) ? v : undefined
  let direction: '' | 'input' | 'output' = '', id: string | undefined
  if (code === 'DATA_INSPECTION_FAILED') {
    direction = bounded.startsWith('模型服务报告本次请求的输入') ? 'input' : bounded.startsWith('模型服务报告本次模型输出') ? 'output' : ''
    id = safeId(/ 请求 ID：([^\s]+)$/.exec(bounded)?.[1])
  } else {
    const body = bounded.replace(/^\[Error: LLM call failed - ([\s\S]*)\]$/, '$1')
    const match = /^400[ \t]+(?:event:[ \t]*error[ \t]*\r?\ndata:[ \t]*)?(\{[\s\S]*\})$/.exec(body)
    if (!match || (code && code !== 'PROVIDER_ERROR')) return
    try {
      const envelope = JSON.parse(match[1]), detail = envelope?.error ?? envelope
      if (detail?.code !== 'DataInspectionFailed') return
      const message = typeof detail.message === 'string' ? detail.message : ''
      direction = /input or output/i.test(message) ? '' : /\binput data may contain inappropriate content/i.test(message) ? 'input'
        : /\boutput data may contain inappropriate content/i.test(message) ? 'output' : ''
      id = safeId(envelope.request_id) ?? safeId(detail.request_id)
    } catch { return }
  }
  const summaryKey = direction === 'input'
    ? 'conversation.core.error.inspectionInput'
    : direction === 'output'
      ? 'conversation.core.error.inspectionOutput'
      : 'conversation.core.error.inspectionGeneric'
  return { summary: t(summaryKey), id }
}

/** Convert raw engine/subagent error text into a concise, truthful Work notice. */
export function presentSessionError(rawValue: string, context?: SessionErrorContext, taskMode = false): SessionErrorPresentation {
  const raw = rawValue.trim()
  // The durable root run takes precedence over protocol-like text quoted in
  // a diagnostic. Its original message remains available in the details.
  const state = context ? {
    status: context.status,
    runId: context.runId,
    errorCode: typeof context.error === 'object' ? context.error?.code : undefined,
    retryAttempts: typeof context.error === 'object' ? context.error?.retryAttempts : undefined,
    maxRetries: typeof context.error === 'object' ? context.error?.maxRetries : undefined,
    stopReason: context.stopReason
  } : parseState(raw)
  const status = textField(state?.status)
  const runId = textField(state?.runId)
  const code = textField(state?.errorCode)
  const stopReason = textField(state?.stopReason)
  const issue = modelResponseIssue(raw, state)
  const original = typeof context?.error === 'string' ? context.error : context?.error?.message
  const denied = (!state || status === 'blocked' || status === 'failed') && (!stopReason || stopReason === 'permission')
    ? denialSummary(code, original ?? (state ? humanSummary(raw) ?? '' : raw)) : undefined
  const refusal = (!state || status === 'failed') && (!stopReason || stopReason === 'provider_error')
    ? inspectionNotice(original ?? raw, code) ?? inspectionNotice(raw, code) : undefined
  const validation = (!state || status === 'failed' || status === 'interrupted') && (!stopReason || stopReason === 'runtime_error')
    ? validationIssueSummary(original ?? raw) ?? validationIssueSummary(raw) : undefined
  const repeated = (!state || status === 'failed' || status === 'interrupted') &&
    (code?.toUpperCase() === 'REPEATED_FAILURE' || stopReason?.toLowerCase() === 'repeated_failure'
      || !state && raw === 'Tool failure or repetition limit exceeded')
  const reason = denied ?? refusal?.summary ?? (issue === 'output-limit' ? t('conversation.core.error.outputLimit')
    : issue === 'incomplete-response' ? t('conversation.core.error.incompleteResponse')
      : repeated ? t('conversation.core.error.repeatedFailure')
        : knownReason(raw, state, original) ?? validation)
  // Allow technical identifiers in Chinese explanations, not raw provider envelopes or paths.
  const candidate = sanitizeDiagnostic(humanSummary(raw) ?? '')
  const explicit = /\p{Script=Han}/u.test(candidate) && /^[\p{Script=Han}\w .,:;!?()`，。、；：！？（）「」“”-]+$/u.test(candidate)
    ? (candidate.length > 160 ? `${candidate.slice(0, 159)}…` : candidate) : undefined
  const title = denied ? t('conversation.core.error.title.denied')
    : status === 'cancelled' ? t('conversation.core.error.title.cancelled')
      : status === 'blocked' || status === 'waiting' ? t('conversation.core.error.title.actionNeeded')
        : issue === 'output-limit' ? t('conversation.core.error.title.outputLimit')
          : issue === 'incomplete-response' ? t('conversation.core.error.title.incompleteResponse')
            : status === 'interrupted' ? t('conversation.core.error.title.interrupted')
              : status === 'failed' ? t(taskMode ? 'conversation.core.error.title.taskIncomplete' : 'conversation.core.error.title.failed')
                : raw.includes('连接已结束') ? t('conversation.core.error.title.disconnected')
                  : t('conversation.core.error.title.generic')
  const summary = reason ?? explicit ?? (status === 'interrupted'
    ? t('conversation.core.error.summary.interrupted')
    : status === 'cancelled'
      ? t('conversation.core.error.summary.cancelled')
      : status === 'failed' && (code === 'PROVIDER_ERROR' || stopReason === 'provider_error')
        ? t('conversation.core.error.summary.providerFailed')
        : t('conversation.core.error.summary.generic'))
  const diagnostic = refusal
    ? ['DataInspectionFailed', refusal.id ? t('conversation.core.error.detail.requestId', { id: refusal.id }) : ''].filter(Boolean).join('\n')
    : original && original.trim() !== raw
      ? t('conversation.core.error.detail.withOriginalError', { raw, original })
      : raw
  const capped = diagnostic.length > MAX_DETAIL_LENGTH
    ? t('conversation.core.error.detail.truncated', { head: diagnostic.slice(0, MAX_DETAIL_LENGTH), omitted: diagnostic.length - MAX_DETAIL_LENGTH })
    : diagnostic
  const detail = [
    status ? t('conversation.core.error.detail.status', { status: sessionErrorStatusLabel(status) }) : '',
    runId ? t('conversation.core.error.detail.runId', { runId }) : '',
    code ? t('conversation.core.error.detail.code', { code }) : '',
    stopReason ? t('conversation.core.error.detail.stopReason', { stopReason }) : '',
    t('conversation.core.error.detail.rawDiagnostic', { diagnostic: capped })
  ].filter(Boolean).join('\n')
  // Waiting/blocked states still have an outstanding interaction or require a
  // user decision. Replaying the original request from an error card would
  // create a second run and can duplicate side effects, so those surfaces only
  // expose diagnostics (the pending card owns its real response action).
  const retryable = !denied && !refusal && status !== 'waiting' && status !== 'blocked'
  return { title, summary, detail: sanitizeDiagnostic(detail), retryable, status, runId, code,
    ...(taskMode && repeated ? { preferEdit: true } : {}) }
}
