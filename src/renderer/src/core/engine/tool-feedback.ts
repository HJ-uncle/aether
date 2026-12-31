import type { ToolActivity } from './useChat'
import { sanitizeDiagnostic } from '../errors/issue-diagnostics'
import { commandLogText, isCommandTool, parseCommandReceipts } from '@shared/command-receipt'
import { t } from '../i18n'

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function argumentsRecord(args: string): Record<string, unknown> | undefined {
  try { return record(JSON.parse(args)) } catch { return undefined }
}

/** A partial generate_image receipt has success=false so the agent cannot treat it as complete. */
export function partialImageCounts(tool: ToolActivity, state = tool.state): { succeeded: number; total: number } | null {
  if (tool.name !== 'generate_image' || (state !== 'error' && state !== 'done') || !tool.result) return null
  const { completed, requested } = argumentsRecord(tool.result) ?? {}
  if (typeof completed !== 'number' || !Number.isSafeInteger(completed) || completed <= 0 ||
      typeof requested !== 'number' || !Number.isSafeInteger(requested) || requested <= completed) return null
  return { succeeded: completed, total: requested }
}

/** This is a readable invocation, not a shell command to execute or re-parse. */
export function commandInvocation(args: string): string | undefined {
  const input = argumentsRecord(args)
  if (typeof input?.command !== 'string' || !input.command) return undefined
  const argv = Array.isArray(input.args) && input.args.every(arg => typeof arg === 'string') ? input.args as string[] : []
  // This is display text, never re-executed shell input. Preserve script lines
  // and quotes instead of making users read JSON escape sequences.
  const display = (arg: string): string => /[\r\n]/.test(arg) ? `\n${arg}\n`
    : arg.includes('"') && !arg.includes("'") ? `'${arg}'` : !arg || /[\s"']/.test(arg) ? `"${arg}"` : arg
  return [input.command, ...argv.map(display)].join(' ')
}

function commandOutcome(tool: ToolActivity): { code?: string; exitCode?: number; signal?: string; message?: string } {
  const job = record(tool.commandJob ?? tool.metadata?.commandJob)
  const error = record(job?.error)
  const exitCode = job?.exitCode ?? tool.metadata?.exitCode
  const signal = job?.signal ?? tool.metadata?.signal
  return {
    code: typeof error?.code === 'string' ? error.code : tool.error,
    message: typeof error?.message === 'string' ? error.message : undefined,
    exitCode: typeof exitCode === 'number' && Number.isInteger(exitCode) ? exitCode : undefined,
    signal: typeof signal === 'string' && signal ? signal : undefined
  }
}

/** A failing assertion is an executed command, whereas a spawn error never ran it. */
export function commandFailureLabel(tool: ToolActivity): string | undefined {
  if (tool.name !== 'execute_cmd' || tool.state !== 'error') return undefined
  const outcome = commandOutcome(tool)
  if (outcome.code === 'COMMAND_SPAWN_FAILED') return t('core.toolFeedback.spawnFailed')
  if (outcome.code === 'COMMAND_TIMEOUT') return t('core.toolFeedback.timeout')
  if (outcome.code === 'COMMAND_EXIT_FAILED' || (!outcome.code && outcome.exitCode !== undefined && outcome.exitCode !== 0)) {
    if (outcome.signal) return t('core.toolFeedback.terminatedBySignal', { signal: outcome.signal })
    return outcome.exitCode === undefined ? t('core.toolFeedback.nonZeroExit') : t('core.toolFeedback.exitCodeLabel', { exitCode: outcome.exitCode })
  }
  return undefined
}

export function toolFailureMessage(tool: ToolActivity): string | undefined {
  const label = commandFailureLabel(tool)
  if (!label) return tool.error
  const outcome = commandOutcome(tool)
  return [label, outcome.code ? `（${outcome.code}）` : '', outcome.message ? `：${outcome.message}` : ''].join('')
}

/** Retain both the first failure context and the final compiler/assertion summary. */
export function boundToolOutput(text: string, maxChars = 12000): string {
  if (text.length <= maxChars) return text
  const marker = t('core.toolFeedback.outputOmitted')
  const head = Math.floor((maxChars - marker.length) / 2)
  return text.slice(0, head) + marker + text.slice(-(maxChars - marker.length - head))
}

function outputBlock(text: string): string {
  const longestFence = Math.max(2, ...(text.match(/`+/g) ?? []).map(match => match.length))
  const fence = '`'.repeat(longestFence + 1)
  return `${fence}text\n${text}\n${fence}`
}

// Match only the complete legacy message, never a quote inside a transcript or command log.
export function denialSummary(code: string | undefined, message: string): string | undefined {
  const raw = message.trim()
  const legacy = raw === 'Tool execution was blocked' || raw === 'TOOL_NOT_ALLOWED'
  if (code !== 'TOOL_NOT_ALLOWED' && (code || !legacy)) return undefined
  const reason = sanitizeDiagnostic(raw).split(/\r?\n/, 1)[0]
  if (!legacy && /\p{Script=Han}/u.test(reason.replaceAll('[已隐藏]', '').replaceAll(t('core.diagnostics.redacted'), ''))) {
    return t('core.toolFeedback.deniedWithReason', { reason: reason.length > 140 ? reason.slice(0, 137) + '…' : reason })
  }
  return t('core.toolFeedback.deniedGeneric')
}

export function toolDenial(tool: ToolActivity): { summary: string; diagnostic: string } | undefined {
  if (tool.state !== 'error' || tool.subagent || tool.subagentRef) return undefined
  const error = record(tool.metadata?.error)
  const code = error?.code ?? tool.metadata?.code ?? (tool.error === 'TOOL_NOT_ALLOWED' ? tool.error : undefined)
  const message = typeof error?.message === 'string' ? error.message : tool.error === 'TOOL_NOT_ALLOWED' ? '' : tool.error
  const collaboration = tool.name === 'subagent' || tool.name.startsWith('subagent_')
  const summary = denialSummary(typeof code === 'string' ? code : undefined, message || (collaboration ? '' : tool.result))
  if (!summary) return undefined
  // A collaboration receipt may contain a child reply. Only the dispatch error is safe to show.
  const output = collaboration || message?.endsWith(tool.result) ? '' : tool.result
  const diagnostic = sanitizeDiagnostic([t('core.toolFeedback.errorCodeToolNotAllowed'), message, output].filter(Boolean).join('\n'))
  return { summary, diagnostic }
}

/** Copy/export must carry diagnostics, not just the machine-readable failure code. */
export function exportToolDiagnostics(tool: ToolActivity, { includeDeliveryReceipts = false } = {}): string {
  const denied = toolDenial(tool)
  if (denied) return denied.diagnostic
  const sections: string[] = []
  if (tool.name === 'execute_cmd') {
    const invocation = commandInvocation(tool.args)
    const cwd = argumentsRecord(tool.args)?.cwd ?? record(tool.metadata?.commandJob)?.cwd
    if (invocation) sections.push(t('core.toolFeedback.exportCommand', { command: boundToolOutput(invocation, 4000) }))
    if (typeof cwd === 'string' && cwd) sections.push(t('core.toolFeedback.exportCwd', { cwd }))
    const outcome = commandOutcome(tool)
    if (outcome.exitCode !== undefined) sections.push(t('core.toolFeedback.exportExitCode', { exitCode: outcome.exitCode }))
    if (outcome.signal) sections.push(t('core.toolFeedback.exportSignal', { signal: outcome.signal }))
  }
  const error = toolFailureMessage(tool)
  if (error) sections.push(t('core.toolFeedback.exportReason', { reason: error }))
  if (includeDeliveryReceipts && tool.name === 'deliver_files' && tool.state === 'done' && tool.result) {
    sections.push(t('core.toolFeedback.exportDeliveryReceipt', { output: outputBlock(tool.result) }))
  }
  // Successful source reads can be huge; failed tools and command evidence matter in a report.
  if (tool.result && (isCommandTool(tool.name) || tool.state === 'error' || tool.state === 'cancelled' || tool.state === 'interrupted')) {
    const receipts = parseCommandReceipts(tool.result, tool.name)
    const output = receipts ? receipts.map((item, index) => {
      if (!('type' in item)) return t('core.toolFeedback.exportCommandReadFailed', { index: index + 1, error: item.error })
      return [receipts.length > 1 ? t('core.toolFeedback.exportCommandIndex', { index: index + 1 }) : '',
        item.exitCode !== null ? t('core.toolFeedback.exportExitCode', { exitCode: item.exitCode }) : t('core.toolFeedback.exportStatus', { status: item.status }),
        item.signal ? t('core.toolFeedback.exportSignal', { signal: item.signal }) : '', item.notice ?? '',
        item.error ? item.error.message || item.error.code : '',
        item.truncated ? t('core.toolFeedback.exportTruncated') : '',
        item.entries.map(entry => entry.text).join(''),
        item.hasMore ? t('core.toolFeedback.exportHasMore') : ''].filter(Boolean).join('\n')
    }).join('\n\n') : commandLogText(tool.result, tool.name, tool.metadata)
    sections.push(t('core.toolFeedback.exportOutput', { output: outputBlock(boundToolOutput(output)) }))
  }
  return sections.join('\n\n')
}
