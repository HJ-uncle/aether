import { commandAwaitingLaunch, commandJobDisplayLabel } from './command-job-state'
import { commandFailureLabel, partialImageCounts } from './tool-feedback'
import { toolDisplayName } from './tool-labels'
import { subagentResultPresentation } from './subagent-result'
import {
  SUBAGENT_STATUS_LABELS,
  errorText,
  isSubagentActive,
  isSubagentNeedsUser,
  isSubagentWaitingForRoot,
  mergeSubagentRun,
  normalizeSubagentRun,
  subagentStopReasonLabel
} from '@shared/subagent-reducer'
import type {
  SubagentDiscoveryRef,
  SubagentRun,
  SubagentRunStatus
} from '@shared/subagent'
import type { ChatMessage, ToolActivity } from './useChat'

import { t } from '../i18n'
export * from '@shared/subagent-reducer'

function statusLabel(status: SubagentRunStatus): string {
  const key = `core.subagentStatus.${status}`
  const translated = t(key)
  return translated === key ? (SUBAGENT_STATUS_LABELS[status] ?? status) : translated
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function runToolState(run: SubagentRun): ToolActivity['state'] {
  if (isSubagentActive(run.status)) return 'running'
  if (isSubagentNeedsUser(run) || isSubagentWaitingForRoot(run)) return 'waiting'
  if (run.status === 'succeeded') return 'done'
  if (run.status === 'cancelled') return 'cancelled'
  return 'error'
}


export function isDeferredTool(tool: ToolActivity): boolean {
  return tool.state === 'waiting' && tool.metadata?.deferred === true
}

export function isNotExecutedTool(tool: ToolActivity): boolean {
  return tool.metadata?.notExecuted === true
}

const PARTIAL_BATCH_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'delete_file', 'office_inspect'])

function partialBatchCounts(tool: ToolActivity): { succeeded: number; total: number } | null {
  if (!PARTIAL_BATCH_TOOLS.has(tool.name)) return null
  if (tool.state !== 'error' && tool.state !== 'done') return null
  let parsed: Record<string, unknown> | undefined
  if (typeof tool.result === 'string' && /^[[{]/.test(tool.result.trim())) {
    try { parsed = record(JSON.parse(tool.result)) } catch { /* ignore non-JSON */ }
  }
  const meta = record(tool.metadata)
  const source = parsed?.batch === true && Array.isArray(parsed.files)
    ? parsed
    : meta?.batch === true && Array.isArray(meta.files) ? meta : undefined
  if (!source) return null
  if (meta?.batchStatus && meta.batchStatus !== 'partial_success') return null
  const rows = (source.files as unknown[]).map(record)
  if (!rows.length || rows.some(row => !row || typeof row.path !== 'string' || typeof row.success !== 'boolean')) return null
  const succeeded = rows.filter(row => row!.success === true).length
  if (succeeded < 1 || succeeded >= rows.length) return null
  return { succeeded, total: rows.length }
}

export function toolStatusLabel(tool: ToolActivity): string {
  if (isDeferredTool(tool)) return t('core.toolStatus.deferred')
  if (isNotExecutedTool(tool)) return t('core.toolStatus.notExecuted')
  if (tool.subagentDeletion) return t('core.toolStatus.recordDeleted')
  const commandFailure = commandFailureLabel(tool)
  if (commandFailure) return commandFailure
  if (tool.commandJob) return commandJobDisplayLabel(tool.commandJob)
  if (commandAwaitingLaunch(tool)) return tool.guardianReview?.phase === 'started' ? t('core.toolStatus.guardianReviewing') : t('core.toolStatus.awaitingLaunch')
  const partial = partialImageCounts(tool) ?? partialBatchCounts(tool)
  if (partial) return t('core.toolStatus.partialBatch', { succeeded: partial.succeeded, total: partial.total })
  if (tool.state === 'done' && (tool.name === 'generate_image' || tool.name === 'generate_video' || tool.name === 'generate_audio' || tool.name === 'generate_music' || tool.name === 'transcribe_audio')) return t('core.toolStatus.completed')
  if (tool.state === 'done' && tool.name === 'subagent_followup') return t('core.toolStatus.accepted')
  if (tool.state === 'done' && tool.name === 'subagent_wait') return t('core.toolStatus.read')
  if (tool.subagent) return isSubagentNeedsUser(tool.subagent) ? t('core.toolStatus.needsInput') : isSubagentWaitingForRoot(tool.subagent) ? t('core.toolStatus.waitingForRoot') : statusLabel(tool.subagent.status)
  if (tool.state === 'unknown') return t('core.toolStatus.unknown')
  if (tool.state === 'waiting') return t('core.toolStatus.waiting')
  if (tool.state === 'interrupted') return t('core.toolStatus.interrupted')
  if (tool.state === 'cancelled') return t('core.toolStatus.cancelled')
  if (tool.state === 'error') return t('core.toolStatus.failed')
  return tool.state === 'running' ? t('core.toolStatus.running') : t('core.toolStatus.succeeded')
}

export function subagentStatusLabel(status: SubagentRunStatus): string {
  return statusLabel(status)
}

/** Child dispatch status requires evidence; ordinary legacy tools keep their existing compatibility. */
export function toolResultState(raw: unknown, name: string): ToolActivity['state'] {
  const r = record(raw) ?? {}
  const nested = record(r.metadata) ?? {}
  const run = normalizeSubagentRun(r.subagent ?? nested.subagent)
  if (run) return runToolState(run)
  const status = r.status ?? nested.status
  if (status === 'waiting') return 'waiting'
  if (status === 'interrupted') return 'interrupted'
  if (status === 'running') return 'running'
  if (status === 'succeeded') return 'done'
  if (status === 'failed') return 'error'
  const success = r.success ?? nested.success
  if (r.status === 'cancelled' || nested.status === 'cancelled') return 'cancelled'
  if (
    success === false ||
    r.isError === true ||
    r.is_error === true ||
    errorText(r.error ?? nested.error)
  )
    return 'error'
  if (success === true) return 'done'
  return name === 'subagent' || name === 'subagent_start' ? 'unknown' : 'done'
}

/** Own snapshots by the dispatch ID, including events arriving after a later parent turn starts. */
export function applySubagentDeletions(messages: ChatMessage[], refs: readonly SubagentDiscoveryRef[]): ChatMessage[] {
  const deleted = refs.filter(ref => ref.deleted)
  if (!deleted.length) return messages
  let changed = false
  const result = messages.map(message => {
    const tools = message.tools.map(tool => {
      const ref = deleted.find(ref => tool.id === ref.parentToolCallId && (
        tool.subagent
          ? ['runId', 'tenantId', 'parentSessionId', 'rootSessionId', 'parentConversationId', 'parentToolCallId', 'childSessionId']
            .every(key => tool.subagent![key as keyof SubagentRun] === ref[key as keyof SubagentDiscoveryRef])
          : tool.name === 'subagent' && !tool.subagentDeletion &&
            (message.id === ref.parentMessageId || message.conversationId === ref.parentConversationId)
      ))
      if (!ref || tool.subagentDeletion) return tool
      changed = true
      // Keep the invocation for diagnostics, but retire its actionable card.
      // A later cached snapshot must not turn the same dispatch back to running.
      return { ...tool, subagentDeletion: ref, state: 'unknown' as const, hidden: true }
    })
    return tools.some((tool, index) => tool !== message.tools[index]) ? { ...message, tools } : message
  })
  return changed ? result : messages
}

export function attachSubagentRuns(
  messages: ChatMessage[],
  runs: readonly SubagentRun[],
  restoreMissing = false
): ChatMessage[] {
  let result = messages
  for (const incoming of runs) {
    let owner = result.findIndex((m) =>
      m.tools.some((tool) => tool.id === incoming.parentToolCallId)
    )
    if (owner < 0)
      owner = result.findIndex(
        (m) =>
          m.role === 'assistant' &&
          (m.id === incoming.parentMessageId ||
            Boolean(
              incoming.parentConversationId && m.conversationId === incoming.parentConversationId
            ))
      )
    if (owner < 0) {
      if (!restoreMissing) continue
      // A committed dispatch can outlive an interrupted transcript projection. Restore the persisted parent identity.
      const restored: ChatMessage = {
        id: incoming.parentMessageId || `subagent-${incoming.runId}`,
        role: 'assistant',
        content: '',
        thinking: '',
        tools: [],
        items: [],
        status: 'done',
        createdAt: incoming.createdAt,
        conversationId: incoming.parentConversationId || undefined
      }
      const nextIndex = result.findIndex((m) => m.createdAt > incoming.createdAt)
      owner = nextIndex < 0 ? result.length : nextIndex
      result = [...result.slice(0, owner), restored, ...result.slice(owner)]
    }
    const message = result[owner]
    // A recovered prefix has fixed child evidence; independent inventory may be newer.
    if (message.publishedChildFence) continue
    const index = message.tools.findIndex((tool) => tool.id === incoming.parentToolCallId)
    const previous = index >= 0 ? message.tools[index] : undefined
    if (previous?.subagentDeletion) continue
    const run = mergeSubagentRun(previous?.subagent, incoming)
    if (previous?.subagent === run) continue
    const tool: ToolActivity = {
      ...previous,
      id: run.parentToolCallId,
      planStepId: previous?.planStepId ?? run.planStepId,
      name: 'subagent',
      args: previous?.args || JSON.stringify({ task: run.task, description: run.description }),
      result: run.resultSummary ?? run.partialOutput ?? previous?.result ?? '',
      state: runToolState(run),
      subagent: run,
      error: run.error?.message,
      startedAt: run.startedAt ?? run.createdAt
    }
    const tools = [...message.tools]
    if (index < 0) tools.push(tool)
    else tools[index] = tool
    const next = {
      ...message,
      tools,
      items: index < 0 ? [...message.items, { kind: 'tool' as const, id: tool.id }] : message.items
    }
    result = [...result.slice(0, owner), next, ...result.slice(owner + 1)]
  }
  return result
}

export function exportSubagentDetails(tool: ToolActivity): string {
  const run = tool.subagent
  const reason = run?.error?.message ?? tool.error
  const lines = [reason ? t('core.subagentExport.failureReason', { reason }) : '']
  if (run) {
    lines.push(t('core.subagentExport.task', { task: run.task }))
    if (run.stopReason) lines.push(t('core.subagentExport.stopReason', { reason: subagentStopReasonLabel(run.stopReason) }))
    if (run.externalEffectStatus === 'unknown') lines.push(t('core.subagentExport.externalEffectUnknown'))
    const runTerminal = run.status !== 'running' && run.status !== 'queued' && run.status !== 'cancelling'
    for (const call of run.toolCalls) {
      const statusText =
        call.status === 'succeeded'
          ? t('core.toolStatus.succeeded')
          : call.status === 'failed'
            ? t('core.toolStatus.failed')
            : call.status === 'cancelled'
              ? t('core.toolStatus.cancelled')
              : runTerminal
                ? run.status === 'cancelled' ? t('core.toolStatus.cancelled') : t('core.toolStatus.interrupted')
                : t('core.toolStatus.running')
      lines.push(
        t('core.subagentExport.toolLine', {
          name: toolDisplayName(call.name),
          status: statusText,
          error: call.error?.message ? t('core.subagentExport.toolErrorSuffix', { error: call.error.message }) : ''
        })
      )
      if (call.args !== undefined)
        lines.push(
          t('core.subagentExport.args', { args: typeof call.args === 'string' ? call.args : JSON.stringify(call.args) })
        )
      if (call.output) lines.push(t('core.subagentExport.output', { output: call.output }))
      if ('detailTruncated' in call && call.detailTruncated) lines.push(t('core.subagentExport.detailTruncated'))
    }
    const result = subagentResultPresentation(run)
    if (result.notice) lines.push(t('core.subagentExport.integrity', { notice: result.notice }))
    if (result.referenced) lines.push(t('core.subagentExport.fullRef', { ref: run.resultRef ?? '', bytes: run.resultBytes ?? 0, hash: run.resultHash ?? '', partial: result.partial ? t('core.subagentExport.partialSuffix') : '' }))
    if (run.resultSummary || run.partialOutput)
      lines.push(run.resultSummary ?? run.partialOutput ?? '')
    const tokens = run.usage.unknown ? t('core.subagentExport.unknown') : (run.usage.totalTokens ?? t('core.subagentExport.unknown'))
    lines.push(
      run.schemaVersion === 2
        ? t('core.subagentExport.toolSummaryV2', { count: run.toolCount, loaded: run.toolCalls.length, seq: run.lastSeq, completeness: run.coverage.completeness, tokens })
        : t('core.subagentExport.toolSummaryV1', { count: run.toolCalls.length, tokens })
    )
    if (run.schemaVersion === 2 && (run.coverage.hasMore || run.coverage.completeness !== 'complete'))
      lines.push(t('core.subagentExport.incompleteRecords'))
    if (run.durationMs !== undefined) lines.push(t('core.subagentExport.duration', { seconds: (run.durationMs / 1000).toFixed(1) }))
  } else if (tool.name === 'subagent') {
    lines.push(t('core.subagentExport.legacyNoDetails'))
    if (tool.result) lines.push(tool.result.split('__SUBAGENT_META__')[0].trim())
  }
  return lines.filter(Boolean).join('\n')
}
