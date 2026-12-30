// A cached gateway workaround must never change the protocol, history or allowed tools.
const structuralFields = new Set([
  'model', 'stream', 'messages', 'input', 'system', 'instructions', 'tools', 'functions',
  'tool_choice', 'function_call', 'tool_config', 'allowed_tools', 'parallel_tool_calls',
])

export function canOmitParameter(name: string, params: Record<string, unknown>): boolean {
  const root = name.split(/[.\[]/, 1)[0].trim().toLowerCase()
  // With a non-empty declaration list the OpenAI default is auto. Nothing else
  // (especially none, required or a named tool) is equivalent to omission.
  if (name === 'tool_choice') return params.tool_choice === 'auto' && Array.isArray(params.tools) && params.tools.length > 0
  return !structuralFields.has(root)
}

interface GatewayRejection {
  message?: unknown
  param?: unknown
  detail?: unknown
}

/** A bare mention of tools may describe the token count or qualify a different rejected parameter.
 * Use only the subject of a rejection, including lists such as "unsupported parameters: tool_choice, tools". */
function rejectedFields(message: string): string[] {
  const fields: string[] = []
  const text = message.replace(/['"`]/g, '')
  const prefix = /\b(?:unsupported|unrecognized|unknown|unexpected|invalid|missing|forbidden|not (?:supported|allowed|permitted)|(?:doesnt|not|cannot|cant) support)\b/gi
  for (const match of text.matchAll(prefix)) {
    const rest = text.slice(match.index! + match[0].length)
    const names = rest.replace(/^(?:\s+(?:the|request|parameters?|fields?|arguments?|supplied|value|schema|for)\b){0,4}\s*:?\s*\[?/i, '')
      .match(/^[\w.]+(?: (?:calling|calls)\b)?(?:(?:\s*,\s*| (?:and|or) )[\w.]+)*/i)?.[0]
    if (names) fields.push(...names.split(/\s*,\s*| (?:and|or) /i))
  }
  const suffix = /\b(tools|functions|tool_choice|function_call|tool calling|tool calls|function calling)\b(?: parameter| field)?(?: is| are)? (?:not (?:supported|allowed|permitted|available)|unsupported|invalid|forbidden|disabled|unknown)\b/gi
  for (const [, name] of text.matchAll(suffix)) fields.push(name)
  return fields
}

/** Classify tool rejections before generic parameter, reasoning or output-limit fallback. */
export function rejectedToolChoice(error: unknown, params: Record<string, unknown>): 'tool_choice' | undefined {
  const e = error as (GatewayRejection & {
    status?: number
    statusCode?: number
    error?: GatewayRejection
    response?: { status?: number; data?: GatewayRejection & { error?: GatewayRejection } }
  }) | undefined
  const status = e?.status ?? e?.statusCode ?? e?.response?.status
  if ((status !== 400 && status !== 422) || (!params.tools && !params.tool_choice)) return
  const payload = e?.error ?? e?.response?.data?.error ?? e?.response?.data
  const message = [payload?.message, payload?.detail, e?.message].filter(v => typeof v === 'string').join('\n')
  const param = payload?.param ?? e?.param
  const detail = payload?.detail ?? e?.detail
  const targets = [param, ...(Array.isArray(detail) ? detail.map(d => d?.loc) : [])]
    .map(p => Array.isArray(p) ? p.join('.') : typeof p === 'string' ? p.trim() : '')
  targets.push(...rejectedFields(message))
  const choiceTarget = targets.some(p => /^(?:body\.)?(?:tool_choice|function_call)(?:\.|\[|$)/i.test(p))
  // A combined rejection must not poison even the auto-only cache. A trailing period alone is not a path.
  const toolsTarget = targets.some(p => /^(?:body\.)?(?:tools|functions|tool calling|function calling|tool calls)(?:\.|\[|$)/i.test(p))
    || /\btools(?:\.[\w*]|\[[\d*])/i.test(message)
  if (!toolsTarget && !choiceTarget) return
  if (!toolsTarget && canOmitParameter('tool_choice', params)
    && /unsupported|unknown|unrecognized|not (?:supported|allowed|permitted)|does(?:n't| not) support|invalid value/i.test(message)) {
    return 'tool_choice'
  }
  throw Object.assign(new Error(
    `模型或网关拒绝了工具调用参数（HTTP ${status}，${toolsTarget ? 'tools' : 'tool_choice'}）。未移除工具重试。请检查工具兼容性，或切换到支持工具调用的模型。`,
  ), { code: 'TOOLS_UNSUPPORTED', status, retryable: false })
}
