import type { SubagentRun } from '@shared/subagent'
import type { ChatMessage, ToolActivity } from '@renderer/core/engine/useChat'
import { isSubagentActive } from '@renderer/core/engine/subagent-state'
import { sumUsage, type UsageDetailRow } from '../conversation/shared/usage'

interface SubagentMeterData {
  total: number
  summary: UsageDetailRow[]
  rounds: number
  messages: ChatMessage[]
  partial: boolean
}

/** Run counters are cumulative. Replay and live snapshots of the same run
 * replace each other; the transcript is an alternative source, never added. */
export function subagentMeterData(tools: readonly ToolActivity[], archive?: ChatMessage[], published = false): SubagentMeterData | null {
  const runs = new Map<string, SubagentRun>()
  for (const { subagent: run } of tools) {
    if (run && (runs.get(run.runId)?.lastSeq ?? -1) < run.lastSeq) runs.set(run.runId, run)
  }
  const messages: ChatMessage[] = []
  let partial = false
  for (const run of runs.values()) {
    const { inputTokens, outputTokens, cacheReadTokens, totalTokens, unknown } = run.usage
    const total = totalTokens ?? (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined)
    const known = total !== undefined && Number.isFinite(total) && total >= 0
    partial ||= !!unknown || !known
    messages.push({
      id: run.runId, role: 'assistant', content: '', thinking: '', tools: [], items: [],
      status: isSubagentActive(run.status) ? 'streaming' : 'done', createdAt: run.createdAt,
      startedAt: run.startedAt, endedAt: run.finishedAt,
      usage: known ? { totalTokens: total, promptTokens: inputTokens, completionTokens: outputTokens, cacheHitTokens: cacheReadTokens } : undefined
    })
  }
  const usage = sumUsage(messages)
  // Published references only identify the original run. The independent
  // conversation archive includes its subsequent rounds as well.
  if (archive?.length && (published || !usage.total)) {
    const history = sumUsage(archive)
    if (history.total > 0) return { total: history.total, summary: history.summary, rounds: history.rounds, messages: archive, partial: false }
  }
  if (!usage.total) return null
  return { total: usage.total, summary: usage.summary, rounds: runs.size, messages, partial }
}
