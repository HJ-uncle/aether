import type { ToolActivity } from '@renderer/core/engine/useChat'
import { t } from '@renderer/core/i18n'
import { isTaskPlanControl, receiptFailure } from '@renderer/core/engine/task-plan'
import { partialImageCounts, toolDenial } from '@renderer/core/engine/tool-feedback'
import type { RootRun } from '@shared/root-run'
import type { ChatFileContext } from './shared/chat-link'
import { isDeferredTool, isNotExecutedTool } from '@renderer/core/engine/subagent-state'
import { isSessionScratchPath, sessionWorkspacePathKey, validSessionWorkspacePath } from '../workspace/workspace-history'

export interface SessionToolFeedback {
  label: string
  detail: string
  kind: 'denied' | 'check' | 'command' | 'operation' | 'partial-success' | 'empty-directory' | 'missing-directory' | 'deferred' | 'not-executed'
  /** 命令已跑完、仅退出码非零：属于正常迭代，过程行不必另外提示。
   * 未启动/超时/被终止等真实异常不带这个标记，仍要显示。 */
  routine?: boolean
  /** A failure receipt, not independent output. Keep its original in diagnostics. */
  diagnosticOnly?: boolean
  /** Show a fixed explanation, never the internal receipt or copy action. */
  summaryOnly?: boolean
}

const COMMAND_TOOLS = new Set(['execute_cmd', 'exec_command', 'run_command', 'run_skill_script'])

export interface PartialBatchSummary {
  succeeded: number
  total: number
  failures: { path: string; reason?: string }[]
}

function batchFiles(value: Record<string, unknown> | undefined): Record<string, unknown>[] | undefined {
  if (!value || value.batch !== true || !Array.isArray(value.files) || !value.files.length) return undefined
  const rows = value.files.map(record)
  if (rows.some(row => !row || typeof row.path !== 'string' || typeof row.success !== 'boolean')) return undefined
  return rows as Record<string, unknown>[]
}

function failureReason(row: Record<string, unknown>): string | undefined {
  const output = record(row.output)
  const message = text(output?.message) ?? text(record(output?.error)?.message)
  if (message) return message
  const outputText = text(row.output)
  if (outputText && !/^[[{]/.test(outputText)) return outputText.length > 140 ? `${outputText.slice(0, 137)}…` : outputText
  const error = text(row.error) ?? text(record(row.error)?.message)
  return error && error.length > 140 ? `${error.slice(0, 137)}…` : error
}

/** A batch with both succeeded and failed items is a partial success, not a failed step.
 * Only structured per-file receipts count; unrelated JSON outputs keep their usual outcome. */
export function partialBatchSummary(tool: ToolActivity): PartialBatchSummary | null {
  if (!['read_file', 'write_file', 'edit_file', 'delete_file', 'office_inspect'].includes(tool.name)) return null
  let result: Record<string, unknown> | undefined
  const raw = text(tool.result)
  if (raw && /^[[{]/.test(raw)) {
    try { result = record(JSON.parse(raw)) } catch { /* Legacy result texts are not batch receipts. */ }
  }
  const rows = batchFiles(result) ?? batchFiles(record(tool.metadata))
  if (!rows) return null
  const succeeded = rows.filter(row => row.success === true).length
  const failures = rows.filter(row => row.success === false)
    .map(row => ({ path: row.path as string, reason: failureReason(row) }))
  if (succeeded < 1 || failures.length < 1) return null
  if (record(tool.metadata)?.batchStatus && record(tool.metadata)?.batchStatus !== 'partial_success') return null
  return { succeeded, total: rows.length, failures }
}

/** Neutral feedback for a partially successful batch step; true failures keep their existing outcome. */
export function partialBatchFeedback(tool: ToolActivity, state = tool.state): SessionToolFeedback | null {
  if (state !== 'error' && state !== 'done') return null
  const partial = partialImageCounts(tool, state) ?? partialBatchSummary(tool)
  if (!partial) return null
  return {
    kind: 'partial-success',
    label: t('conversation.core.toolFeedback.partialLabel', { succeeded: partial.succeeded, total: partial.total }),
    detail: t('conversation.core.toolFeedback.partialDetail', { succeeded: partial.succeeded, total: partial.total, failed: partial.total - partial.succeeded })
  }
}
const EXIT_CODES = new Set(['COMMAND_EXIT_FAILED', 'COMMAND_EXIT_NONZERO'])

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function inputOf(args: string): Record<string, unknown> | undefined {
  try { return record(JSON.parse(args)) } catch { return undefined }
}

function executable(value: string): string {
  return value.replace(/\\/g, '/').split('/').at(-1)?.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '') ?? ''
}

/** Only explicit runner invocations establish a test. A filename, log line or
 * shell fragment mentioning tests is not evidence that a test runner executed. */
function testInvocation(command: unknown, args: unknown, wrapped = false): boolean {
  if (typeof command !== 'string' || !Array.isArray(args) || !args.every(arg => typeof arg === 'string')) return false
  const name = executable(command), argv = args as string[]
  if (argv.some(arg => ['--help', '-h', '--version', '-V', '--listTests', '--collect-only'].includes(arg))) return false
  if (name === 'node' || name === 'nodejs') {
    if (argv.some(arg => ['-e', '--eval', '-p', '--print', '--run'].includes(arg) || /^(?:--(?:eval|print|run)=|-[ep].+)/.test(arg))) return false
    const index = argv.indexOf('--test')
    return index >= 0 && argv.slice(0, index).every(arg => arg.startsWith('-') &&
      !['--', '-e', '--eval', '-p', '--print', '--run'].includes(arg) && !/^--(?:eval|print|run)=/.test(arg))
  }
  if (/^python(?:\d+(?:\.\d+)*)?$/.test(name)) return argv[0] === '-m' && ['pytest', 'unittest'].includes(argv[1])
  if (['pytest', 'py.test', 'jest', 'mocha', 'ava'].includes(name)) return true
  if (name === 'vitest') return argv[0] === 'run'
  if (['playwright', 'go', 'cargo', 'dotnet', 'bun', 'deno'].includes(name)) return argv[0] === 'test'
  if (['npm', 'pnpm', 'yarn'].includes(name)) {
    const script = argv[0] === 'run' ? argv[1] : argv[0]
    return typeof script === 'string' && /^test(?::[\w-]+)*$/.test(script)
  }
  return !wrapped && name === 'npx' && argv.length > 0 && !argv[0].startsWith('-') && testInvocation(argv[0], argv.slice(1), true)
}

const INVALID_ARGUMENT_PATTERN = /\b(?:FULL_READ_RANGE_CONFLICT|INVALID_READ_RANGE|INVALID_ARGUMENTS?|INVALID_PARAMS)\b|invalid (?:parameters?|arguments?)/i

const failureRules: [RegExp, string][] = [
  [/\b(?:(?:EDIT|WRITE|FILE|COPY)_VERSION_CONFLICT|HASH_MISMATCH|EXPECTED_HASH_MISMATCH)\b|file (?:has )?changed since|expectedHash (?:does not match|mismatch)/i, 'conversation.core.toolFeedback.rule.versionConflict'],
  [/\b(?:EDIT_MATCH_AMBIGUOUS|MULTIPLE_MATCHES)\b|oldText.*(?:multiple|not unique|more than once)/i, 'conversation.core.toolFeedback.rule.multipleMatches'],
  [/\b(?:EDIT_MATCH_NOT_FOUND|EDIT_NO_MATCH|OLD_TEXT_NOT_FOUND)\b|oldText.*(?:not found|no match|does not match)/i, 'conversation.core.toolFeedback.rule.matchNotFound'],
  [/\bEDIT_MATCH_CONFLICT\b/i, 'conversation.core.toolFeedback.rule.matchConflict'],
  [/\b(?:ENOENT|FILE_NOT_FOUND|DIRECTORY_NOT_FOUND)\b|no such file or directory|file not found/i, 'conversation.core.toolFeedback.rule.notFound'],
  [/\b(?:EACCES|EPERM|PERMISSION_DENIED|ACCESS_DENIED)\b|permission denied|access (?:is )?denied|operation not permitted/i, 'conversation.core.toolFeedback.rule.permissionDenied'],
  [/\bEEXIST\b|file already exists/i, 'conversation.core.toolFeedback.rule.alreadyExists'],
  [/\bEBUSY\b|resource busy/i, 'conversation.core.toolFeedback.rule.resourceBusy'],
  [/\bENOSPC\b|no space left on device/i, 'conversation.core.toolFeedback.rule.noSpace'],
  [/\bINVALID_READ_RANGE\b/i, 'conversation.core.toolFeedback.rule.invalidReadRange'],
  [INVALID_ARGUMENT_PATTERN, 'conversation.core.toolFeedback.rule.invalidArguments'],
  [/\b(?:ETIMEDOUT|TIMEOUT|DEADLINE_EXCEEDED)\b|timed out/i, 'conversation.core.toolFeedback.rule.timeout'],
  [/\b(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b|failed to fetch|network error|socket hang up/i, 'conversation.core.toolFeedback.rule.networkError'],
  [/\b(?:RATE_LIMIT_EXCEEDED|TOO_MANY_REQUESTS)\b|too many requests|rate limit exceeded/i, 'conversation.core.toolFeedback.rule.rateLimit']
]

function failureText(value: string): string | undefined {
  const raw = value.trim()
  if (!raw.startsWith('{')) return raw
  if (raw.length > 16384) return undefined
  const receipt = inputOf(raw)
  if (!receipt || receipt.batch || receipt.success === true || receipt.ok === true || receipt.data || receipt.output || receipt.content) return undefined
  const error = record(receipt.error)
  return [receipt.code, error?.code, receipt.message, error?.message, receipt.error].map(text).filter(Boolean).join(' ') || undefined
}

function humanSummary(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const raw = value.trim()
  if (/^[\[{]/.test(raw)) {
    try {
      const parsed = record(JSON.parse(raw))
      return parsed ? humanSummary(parsed.message ?? record(parsed.error)?.message) : undefined
    } catch { /* Incomplete structured output belongs in the original detail. */ }
    return undefined
  }
  const line = value.split(/\r?\n/).map(part => part.trim()).find(part => part &&
    !/^[\[\]{}"<`]/.test(part) && !/^at\s/.test(part) &&
    !/^[A-Z][A-Z0-9_.:-]*(?:\s+[A-Z][A-Z0-9_.:-]*)*$/.test(part.replace(/^(?:error|code|reason)[：:]\s*/i, '')))
  if (!line || !/^\p{Script=Han}/u.test(line) || /\b[A-Z]+_[A-Z_]+\b/.test(line)) return undefined
  return line.length > 140 ? `${line.slice(0, 137)}…` : line
}

const missingOpendir = /^ENOENT: no such file or directory, opendir '([^\r\n]+)'$/
type DisplayListing = ToolActivity & { emptyDefaultDirectory?: 'only' | 'alongside-project' }

/** Old engines aborted the entire listing on a not-yet-created private root.
 * Project only that root onto the timeline; never rewrite stored tool output or model prose. */
export function presentDirectoryListing(tool: ToolActivity, context: ChatFileContext, run?: RootRun): DisplayListing {
  if (tool.name !== 'list_files' || tool.state !== 'error' || tool.metadata?.archiveOutputOnly ||
    context.receiptParentSessionId || run && run.sessionId !== context.sessionId) return tool
  const codes = [tool.metadata?.code, record(tool.metadata?.error)?.code]
  if (codes.some(code => code != null && code !== 'ENOENT')) return tool // A classified missing project/child is authoritative.
  const args = inputOf(tool.args)
  if (!args || Object.hasOwn(args, 'path') && !['.', '', './'].includes(args.path as string)) return tool
  const resultText = text(tool.result)
  const errorText = text(tool.error)
  if (errorText && errorText !== 'ENOENT' && errorText !== resultText) return tool
  const raw = resultText ?? (errorText === 'ENOENT' ? undefined : errorText)
  const path = raw && missingOpendir.exec(raw)?.[1]
  if (!path || !validSessionWorkspacePath(path) || !isSessionScratchPath(path)) return tool
  const key = sessionWorkspacePathKey(path), windows = /^(?:[a-z]:\/|\/\/)/.test(key)
  if (!windows && path.includes('\\')) return tool // Backslash can be a literal POSIX filename character.
  if (!key.endsWith(`/default/${windows ? context.sessionId.toLowerCase() : context.sessionId}`)) return tool
  const projects = run?.workspacePaths?.length ? run.workspacePaths : context.workspaceRoot ? [context.workspaceRoot] : []
  if (projects.some(project => {
    const root = sessionWorkspacePathKey(project)
    return root === key || args.recursive && key.startsWith(root.replace(/\/$/, '') + '/')
  })) return tool
  return { ...tool, state: 'done', error: undefined, result: '', emptyDefaultDirectory: projects.length ? 'alongside-project' : 'only' }
}

/** A modern complete zero-count receipt proves emptiness without parsing arbitrary filenames. */
export function directoryListingFeedback(tool: DisplayListing, state = tool.state): SessionToolFeedback | null {
  if (tool.name !== 'list_files') return null
  if (state === 'done' && tool.emptyDefaultDirectory) {
    const project = tool.emptyDefaultDirectory === 'alongside-project'
    return {
      kind: 'empty-directory',
      label: project ? t('conversation.core.toolFeedback.emptyDefaultDirectoryLabel') : t('conversation.core.toolFeedback.emptyDirectoryLabel'),
      detail: project ? t('conversation.core.toolFeedback.emptyDefaultDirectoryAlongsideDetail') : t('conversation.core.toolFeedback.emptyDefaultDirectoryDetail')
    }
  }
  if (state === 'done' && tool.metadata?.count === 0 && tool.metadata.truncated === false)
    return { kind: 'empty-directory', label: t('conversation.core.toolFeedback.emptyDirectoryLabel'), detail: t('conversation.core.toolFeedback.emptyDirectoryDetail') }
  if (state !== 'error') return null
  const code = text(tool.metadata?.code) ?? text(record(tool.metadata?.error)?.code)
  const missing = code === 'DIRECTORY_NOT_FOUND' || ((!code || code === 'ENOENT') &&
    [tool.result, tool.error].some(value => value && missingOpendir.test(value.trim())))
  return missing ? { kind: 'missing-directory', label: t('conversation.core.toolFeedback.missingDirectoryLabel'), detail: t('conversation.core.toolFeedback.missingDirectoryDetail') } : null
}

/** Work describes the outcome of this step without changing the engine's
 * failure evidence or promoting a failed command into a failed root task. */
export function sessionToolFeedback(tool: ToolActivity, state = tool.state): SessionToolFeedback | null {
  const plan = isTaskPlanControl(tool.name)
  if (plan || isNotExecutedTool(tool) || state === 'cancelled') {
    const failure = receiptFailure(tool)
    if (failure) {
      if (failure === 'TOOL_NOT_ALLOWED') return { kind: 'denied', label: t('conversation.core.toolFeedback.deniedLabel'), detail: t('conversation.core.toolFeedback.deniedDetail'), summaryOnly: true }
      const detail = failure === 'PLAN_REVISION_CONFLICT' ? t('conversation.core.toolFeedback.planRevisionConflict')
        : failure === 'USER_INPUT_CHECK_FAILED' ? t('conversation.core.toolFeedback.userInputCheckFailed')
        : failure === 'PENDING_PERSIST_FAILED' ? t('conversation.core.toolFeedback.pendingPersistFailed')
        : plan ? t('conversation.core.toolFeedback.planOpFailed') : isNotExecutedTool(tool) ? t('conversation.core.toolFeedback.precheckFailed') : t('conversation.core.toolFeedback.cancelError')
      return { kind: 'operation', label: t('conversation.core.toolFeedback.incompleteLabel'), detail, summaryOnly: true }
    }
  }
  if (isDeferredTool({ ...tool, state })) return { kind: 'deferred', label: t('conversation.core.toolFeedback.deferredLabel'), detail: t('conversation.core.toolFeedback.deferredDetail') }
  const denied = state === 'error' && toolDenial(tool)
  if (denied) return { kind: 'denied', label: t('conversation.core.toolFeedback.deniedLabel'), detail: denied.summary, diagnosticOnly: true }
  if (isNotExecutedTool(tool)) {
    const reason = tool.metadata?.notExecutedReason
    return {
      kind: 'not-executed',
      label: t('conversation.core.toolFeedback.notExecutedLabel'),
      detail: reason === 'sibling_rejected' ? t('conversation.core.toolFeedback.notExecutedSiblingRejected')
        : reason === 'user_input_pending' ? t('conversation.core.toolFeedback.notExecutedUserInputPending')
        : reason === 'collaboration_pending' ? t('conversation.core.toolFeedback.notExecutedCollaborationPending')
        : reason === 'run_cancelled' ? t('conversation.core.toolFeedback.notExecutedRunCancelled')
        : reason === 'run_ended' ? t('conversation.core.toolFeedback.notExecutedRunEnded')
        : ''
    }
  }
  const listing = directoryListingFeedback(tool, state)
  if (listing) return listing
  const partial = partialBatchFeedback(tool, state)
  if (partial) return partial
  if (state !== 'error' && state !== 'interrupted') return null
  const job = record(tool.commandJob) ?? record(tool.metadata?.commandJob)
  const error = record(job?.error) ?? record(tool.metadata?.error)
  const code = text(error?.code) ?? text(tool.metadata?.code) ?? text(tool.error)
  const exit = job && 'exitCode' in job ? job.exitCode : tool.metadata?.exitCode
  const exitCode = typeof exit === 'number' && Number.isInteger(exit) ? exit : undefined
  const signal = text(job && 'signal' in job ? job.signal : tool.metadata?.signal)
  const command = Boolean(job) || COMMAND_TOOLS.has(tool.name)
  const kind = command ? 'command' : 'operation'
  if (state === 'interrupted') return {
    label: t('conversation.core.toolFeedback.interruptedLabel'),
    detail: command && signal
      ? t('conversation.core.toolFeedback.commandInterruptedSignal', { signal })
      : t('conversation.core.toolFeedback.stepInterrupted'),
    kind
  }
  if (command) {
    // Transport outcomes take precedence over a test entry point or a nonzero
    // exit: an unstarted or terminated runner did not report failed assertions.
    if (code === 'COMMAND_SPAWN_FAILED') return { label: t('conversation.core.toolFeedback.commandSpawnFailedLabel'), detail: t('conversation.core.toolFeedback.commandSpawnFailedDetail'), kind }
    if (code === 'COMMAND_TIMEOUT' || job?.status === 'timed_out') return { label: t('conversation.core.toolFeedback.commandTimeoutLabel'), detail: t('conversation.core.toolFeedback.commandTimeoutDetail'), kind }
    if (signal) return { label: t('conversation.core.toolFeedback.commandTerminatedLabel'), detail: t('conversation.core.toolFeedback.commandTerminatedSignal', { signal }), kind }
    if (EXIT_CODES.has(code ?? '') || exitCode !== undefined && exitCode !== 0) {
      const input = inputOf(tool.args)
      const check = testInvocation(job?.command ?? input?.command, job?.args ?? input?.args)
      const detail = check
        ? exitCode === undefined
          ? t('conversation.core.toolFeedback.testNonZero')
          : t('conversation.core.toolFeedback.testExitCode', { exitCode })
        : exitCode === undefined
          ? t('conversation.core.toolFeedback.commandNonZero')
          : t('conversation.core.toolFeedback.commandExitCode', { exitCode })
      return {
        label: check ? t('conversation.core.toolFeedback.testFailedLabel') : t('conversation.core.toolFeedback.commandFailedLabel'),
        kind: check ? 'check' : 'command',
        routine: true,
        detail
      }
    }
  }
  const output = command ? undefined : failureText(tool.result)
  const reasons = [code, text(error?.message), text(tool.error), output].filter((entry): entry is string => Boolean(entry))
  const translate = (reason: string): string | undefined => {
    const key = failureRules.find(([pattern]) => pattern.test(reason.slice(0, 2048)))?.[1]
    return key ? t(key) : undefined
  }
  const mapped = reasons.map(translate).find(Boolean)
  const detail = mapped ?? humanSummary(error?.message) ?? humanSummary(tool.error) ?? t('conversation.core.toolFeedback.stepIncompleteDetail')
  const diagnosticOnly = output && (tool.result.trimStart().startsWith('{') || output === text(tool.error) || output === text(error?.message)
    || /^(?:[Ee]rror[:：]|[A-Z]+_[A-Z_]+\b|[A-Z]+: )/.test(output) || Boolean(!/[\r\n]/.test(output) && translate(output)))
  return { label: t('conversation.core.toolFeedback.incompleteLabel'), kind, detail, ...(diagnosticOnly ? { diagnosticOnly: true } : {}) }
}

/** 参数校验失败（如模型传错参数名或范围冲突），供过程流识别模型后续是否已自行纠正。 */
export function isInvalidArgumentFailure(tool: ToolActivity, state: ToolActivity['state'] = tool.state): boolean {
  if (state !== 'error' && !tool.error) return false
  const error = record(tool.metadata?.error)
  const code = text(tool.metadata?.code) ?? text(error?.code)
  const output = COMMAND_TOOLS.has(tool.name) ? undefined : failureText(tool.result)
  const reasons = [code, text(error?.message), text(tool.error), output].filter((entry): entry is string => Boolean(entry))
  return reasons.some(reason => INVALID_ARGUMENT_PATTERN.test(reason.slice(0, 2048)))
}

/** 若参数校验失败后同工具已有后续成功调用，说明模型已自行纠正，过程流不再醒目报错。 */
export function recoveredInvalidArgumentToolIds(tools: readonly ToolActivity[]): Set<string> {
  const recovered = new Set<string>()
  const succeededLater = new Set<string>()
  for (let i = tools.length - 1; i >= 0; i--) {
    const tool = tools[i]
    if (tool.state === 'done') {
      succeededLater.add(tool.name)
    } else if (succeededLater.has(tool.name) && isInvalidArgumentFailure(tool)) {
      recovered.add(tool.id)
    }
  }
  return recovered
}

