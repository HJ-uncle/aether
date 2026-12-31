import type { CommandJobOutput, CommandJobSnapshot, CommandJobStatus, CommandOutputEntry } from '@shared/command-job'
import type { ChatMessage, ToolActivity } from './useChat'
import { commandInvocation } from './tool-feedback'
import { mergeFileChanges } from './tool-file-changes'

/** One session's background jobs, merged by engine version before partitioning. */
import { t } from '../i18n'
export function partitionCommandJobs(jobs: readonly CommandJobSnapshot[], sessionId: string): { running: CommandJobSnapshot[]; history: CommandJobSnapshot[] } {
  const byId = new Map<string, CommandJobSnapshot>()
  for (const job of jobs) {
    if (!job.background || job.sessionId !== sessionId) continue
    byId.set(job.jobId, mergeCommandJob(byId.get(job.jobId), job))
  }
  const services = [...byId.values()].sort((left, right) => right.updatedAt - left.updatedAt)
  return { running: services.filter(commandJobActive), history: services.filter(job => !commandJobActive(job)) }
}

const statuses: CommandJobStatus[] = ['running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'timed_out', 'interrupted']
export const commandStatusLabels: Record<CommandJobStatus, string> = {
  get running() { return t('core.commandJob.statusRunning') },
  get cancelling() { return t('core.commandJob.statusCancelling') },
  get succeeded() { return t('core.commandJob.statusSucceeded') },
  get failed() { return t('core.commandJob.statusFailed') },
  get cancelled() { return t('core.commandJob.statusCancelled') },
  get timed_out() { return t('core.commandJob.statusTimedOut') },
  get interrupted() { return t('core.commandJob.statusInterrupted') }
}
export function isCommandJobSandboxBlocked(job: CommandJobSnapshot): boolean {
  return Boolean(job.sandbox?.blocked || job.sandbox?.blockedCategory)
}

/** A deliberate stop is a normal control action in the transcript, not an error. */
export function commandJobDisplayLabel(job: CommandJobSnapshot): string {
  if (isCommandJobSandboxBlocked(job)) return t('core.commandJob.statusSandboxBlocked')
  return job.status === 'cancelled' ? t('core.commandJob.statusStopped') : commandStatusLabels[job.status]
}
export function commandJobStopMessage(job: CommandJobSnapshot): string | undefined {
  if (job.status !== 'cancelled' || (job.error && job.error.code !== 'COMMAND_CANCELLED')) return undefined
  if (job.error?.message === 'Stopped by cancel_command') return t('core.commandJob.stoppedByAgent')
  if (job.error?.message === 'Cancelled by user') return t('core.commandJob.stoppedByUser')
  return t('core.commandJob.stoppedGeneric')
}
export function commandJobInvocation(job: CommandJobSnapshot): string {
  return commandInvocation(JSON.stringify({ command: job.command, args: job.args })) ?? job.command
}
// Tool registration precedes serial dispatch. Live output can arrive before the job snapshot.
export function commandAwaitingLaunch(tool: ToolActivity): boolean {
  return tool.name === 'execute_cmd' && tool.state === 'running' && !tool.commandJob && !tool.liveOutput
}
export function commandJobActive(job: CommandJobSnapshot): boolean { return job.status === 'running' || job.status === 'cancelling' }
export function normalizeCommandJob(value: unknown): CommandJobSnapshot | undefined {
  if (!value || typeof value !== 'object') return undefined
  const job = value as CommandJobSnapshot
  if (job.schemaVersion !== 1 || [job.jobId, job.sessionId, job.ownerSessionId].some(id => typeof id !== 'string' || !id) ||
    !Number.isSafeInteger(job.version) || job.version < 1 || !statuses.includes(job.status) ||
    typeof job.command !== 'string' || !Array.isArray(job.args) || job.args.some(arg => typeof arg !== 'string') ||
    typeof job.cwd !== 'string' || typeof job.background !== 'boolean' ||
    [job.runId, job.ownerRunId, job.turnId, job.toolCallId].some(id => id !== undefined && (typeof id !== 'string' || !id)) ||
    [job.createdAt, job.updatedAt].some(stamp => typeof stamp !== 'number' || !Number.isFinite(stamp) || stamp < 0) ||
    (job.finishedAt !== undefined && (typeof job.finishedAt !== 'number' || !Number.isFinite(job.finishedAt) || job.finishedAt < 0)) ||
    (job.error !== undefined && (!job.error || typeof job.error !== 'object' || typeof job.error.code !== 'string' || typeof job.error.message !== 'string')) ||
    !Number.isSafeInteger(job.cursor) || !Number.isSafeInteger(job.earliestCursor) || job.earliestCursor < 0 || job.cursor < job.earliestCursor ||
    (job.exitCode !== null && !Number.isInteger(job.exitCode)) || (job.signal !== null && typeof job.signal !== 'string')) return undefined
  return job
}
export function sameCommandOwner(a: CommandJobSnapshot, b: CommandJobSnapshot): boolean {
  return a.jobId === b.jobId && a.sessionId === b.sessionId && a.ownerSessionId === b.ownerSessionId &&
    a.runId === b.runId && a.ownerRunId === b.ownerRunId && a.turnId === b.turnId && a.toolCallId === b.toolCallId
}
export function mergeCommandJob(previous: CommandJobSnapshot | undefined, incoming: CommandJobSnapshot): CommandJobSnapshot {
  if (!previous) return incoming
  if (!sameCommandOwner(previous, incoming) || incoming.version <= previous.version ||
    (!commandJobActive(previous) && incoming.status !== previous.status) || incoming.cursor < previous.cursor) return previous
  return incoming
}
export function commandToolState(job: CommandJobSnapshot): ToolActivity['state'] {
  if (isCommandJobSandboxBlocked(job)) return 'error'
  return commandJobActive(job) ? 'running' : job.status === 'succeeded' ? 'done' : job.status === 'cancelled' ? 'cancelled' : job.status === 'interrupted' ? 'interrupted' : 'error'
}
/** Retained diagnostics must not recreate cards after their owning conversation turn is deleted. */
function ownsMessage(job: CommandJobSnapshot, message: ChatMessage): boolean {
  if (job.runId && message.runId) return job.runId === message.runId && (!job.turnId || !message.conversationId || job.turnId === message.conversationId)
  return Boolean(job.turnId && job.turnId === message.conversationId)
}
export function visibleChildCommandJobs(messages: ChatMessage[], jobs: CommandJobSnapshot[], sessionId: string): CommandJobSnapshot[] {
  return jobs.filter(job => job.background && job.sessionId === sessionId && job.ownerSessionId !== sessionId &&
    messages.some(message => ownsMessage(job, message)))
}
export function attachCommandJobs(messages: ChatMessage[], jobs: CommandJobSnapshot[], sessionId: string): ChatMessage[] {
  let changed = false
  const next = messages.map(message => {
    let messageChanged = false
    const tools = message.tools.map(tool => {
      if (tool.name !== 'execute_cmd') return tool
      const incoming = jobs.find(job => job.background && job.sessionId === sessionId && job.ownerSessionId === sessionId &&
        job.toolCallId === tool.id && ownsMessage(job, message))
      if (!incoming) return tool
      const commandJob = mergeCommandJob(tool.commandJob, incoming)
      if (commandJob === tool.commandJob) return tool
      messageChanged = changed = true
      return { ...tool, commandJob, changes: mergeFileChanges(tool.change, tool.changes, commandJob.changes), state: commandToolState(commandJob), error: commandJob.error?.message,
        finishedAt: commandJob.finishedAt, metadata: { ...tool.metadata, commandJob } }
    })
    return messageChanged ? { ...message, tools } : message
  })
  return changed ? next : messages
}

export interface CommandOutputState { entries: CommandOutputEntry[]; cursor: number; cursorOffset: number; truncated: boolean; tail: boolean; initialized: boolean; hasMore: boolean; bytes: number }
export const emptyCommandOutput: CommandOutputState = { entries: [], cursor: 0, cursorOffset: 0, truncated: false, tail: false, initialized: false, hasMore: false, bytes: 0 }
const outputLimit = 256 * 1024
/** Cursor is the last consumed entry sequence, never a character offset or the job's latest cursor. */
export function mergeCommandOutput(previous: CommandOutputState, page: CommandJobOutput): CommandOutputState {
  const offset = page.nextOffset ?? 0
  if (!Number.isSafeInteger(page.nextCursor) || page.nextCursor < previous.cursor || !Number.isSafeInteger(offset) || offset < 0 ||
    page.nextCursor === previous.cursor && offset < previous.cursorOffset ||
    !Array.isArray(page.entries) || page.entries.some((entry, index) => !Number.isSafeInteger(entry.seq) || entry.seq <= 0 ||
      (entry.seq > page.nextCursor && !(index === page.entries.length - 1 && offset > 0)) ||
      !['stdout', 'stderr'].includes(entry.stream) || typeof entry.text !== 'string')) throw new Error(t('core.commandJob.invalidOutput'))
  const fresh = page.entries.filter(entry => entry.seq > previous.cursor)
  if (fresh.some((entry, index) => index > 0 && entry.seq <= fresh[index - 1].seq)) throw new Error(t('core.commandJob.invalidOrder'))
  // Idle services often have nothing new. Preserve the snapshot so readers do
  // not rebuild their log DOM or restore scroll position on every poll.
  const advances = page.nextCursor > previous.cursor || offset > previous.cursorOffset
  if (previous.initialized && !advances && (!page.truncated || previous.truncated) &&
    (!page.tail || previous.tail) && page.hasMore === previous.hasMore) return previous
  let entries = [...previous.entries]
  let bytes = previous.bytes
  if (advances) for (const entry of fresh) {
    const last = entries.at(-1)
    if (last?.seq === entry.seq) {
      if (!previous.cursorOffset || last.stream !== entry.stream) throw new Error(t('core.commandJob.chunkMismatch'))
      entries[entries.length - 1] = { ...entry, text: last.text + entry.text }
    } else entries.push(entry)
    bytes += new TextEncoder().encode(entry.text).byteLength
  }
  let dropped = 0
  while ((bytes > outputLimit || entries.length - dropped > 2048) && entries.length - dropped > 1) {
    bytes -= new TextEncoder().encode(entries[dropped++].text).byteLength
  }
  if (dropped) entries = entries.slice(dropped)
  if (bytes > outputLimit && entries.length === 1) {
    const encoded = new TextEncoder().encode(entries[0].text)
    let start = encoded.length - outputLimit
    while (start < encoded.length && (encoded[start] & 0xc0) === 0x80) start++
    entries = [{ ...entries[0], text: new TextDecoder('utf-8', { fatal: true }).decode(encoded.subarray(start)) }]
    bytes = encoded.length - start
    dropped++
  }
  return { entries, bytes, cursor: page.nextCursor, cursorOffset: offset, initialized: true,
    hasMore: page.hasMore, tail: previous.tail || page.tail === true || dropped > 0, truncated: previous.truncated || page.truncated }
}
function exportCommandSandboxSummary(job: CommandJobSnapshot): string {
  const sbx = job.sandbox
  if (!sbx) return ''
  if (sbx.blocked || sbx.blockedCategory) {
    return t('core.commandJob.summarySandboxBlocked', {
      category: sbx.blockedCategory ?? 'policy',
      mechanism: sbx.mechanism
    })
  }
  if (sbx.enforced) {
    return t('core.commandJob.summarySandboxEnforced', { mechanism: sbx.mechanism })
  }
  if (sbx.requestedMode === 'none') {
    return t('core.commandJob.summarySandboxUnsandboxed')
  }
  return ''
}

export function exportCommandJob(job: CommandJobSnapshot): string {
  return [t('core.commandJob.summaryStatus', { status: commandJobDisplayLabel(job) }), exportCommandSandboxSummary(job), commandJobStopMessage(job) ?? '', t('core.commandJob.summaryCwd', { cwd: job.cwd }), t('core.commandJob.summaryCommand', { command: commandJobInvocation(job) }),
    job.exitCode === null ? '' : t('core.commandJob.summaryExitCode', { exitCode: job.exitCode }), job.signal ? t('core.commandJob.summarySignal', { signal: job.signal }) : '',
    job.error ? t('core.commandJob.summaryReason', { code: job.error.code, message: job.error.message }) : '', t('core.commandJob.summaryJob', { jobId: job.jobId })].filter(Boolean).join('\n')
}
