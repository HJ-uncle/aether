import { repairJson } from '../utils/json.js'

/** Do not include a provider ID, name or fragment in user-visible protocol errors. */
export function invalidToolCall(): never {
  throw Object.assign(new Error('模型返回的工具调用格式无效或前后冲突，未执行该批工具。请重试或更换模型。'),
    { code: 'INVALID_TOOL_CALL', retryable: false })
}

export function incompleteToolCall(): never {
  throw Object.assign(new Error('模型返回的工具调用不完整或已截断，未执行该批工具。请重试或检查模型的输出长度限制。'),
    { code: 'INCOMPLETE_TOOL_CALL', retryable: false })
}

export function assertToolCallsEnabled(disabled: boolean): void {
  if (disabled) throw Object.assign(new Error('该模型已禁用工具调用，未执行模型返回的工具。'),
    { code: 'TOOLS_DISABLED', retryable: false })
}

export function parseToolArguments(text: unknown, repair = false): Record<string, unknown> {
  if (typeof text !== 'string' || !text.trim()) incompleteToolCall()
  let args: unknown
  try { args = JSON.parse(repair ? repairJson(text) : text) }
  catch { invalidToolCall() }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Object.assign(
    new Error('模型返回的工具参数必须是 JSON 对象（JSON object），未执行该批工具。'), { code: 'INVALID_TOOL_CALL', retryable: false })
  return args as Record<string, unknown>
}

/** Streaming consumers already report malformed complete JSON via TOOL_ARGUMENTS_INVALID.
 * Reject missing/truncated values and non-objects here instead of letting them become {}. */
export function assertArgumentEnvelope(text: string): void {
  const value = text.trim()
  if (!value || !value.endsWith('}')) incompleteToolCall()
  if (!value.startsWith('{')) invalidToolCall()
}
