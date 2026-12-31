import type { ChatMessage } from '@renderer/core/engine/useChat'
import { isRootAdmission } from '@renderer/core/engine/root-followup-message'
import type { TurnUsageInfo } from './ConversationUsage'
import { sessionMessageRunning } from '../tool-presentation'
import { sumUsage } from './usage'
import { sessionExecutionTiming } from './session-duration'

/** Work groups durable turns by conversation identity, so aggregate the whole
 * group once instead of summing smaller groups and charging a child twice. */
export function summarizeTurnUsage(messages: ChatMessage[], finalAssistant?: ChatMessage): TurnUsageInfo | undefined {
  const assistants = messages.filter(message => message.role === 'assistant')
  if (!assistants.length) return undefined
  const total = sumUsage(messages)
  // A resumed answer can span several attempts separated by long idle gaps.
  const timing = assistants.some(message => message.run?.previousExecutionIntervals?.length)
    ? sessionExecutionTiming(messages) : undefined
  const askedAt = messages.find(isRootAdmission)?.createdAt
    ?? messages.find(message => message.role === 'user' && !message.collaborationOrigin)?.createdAt ?? assistants[0].createdAt
  if (total.total <= 0 && total.unknownSubagents === 0) {
    return finalAssistant ? {
      timing,
      tokens: 0,
      summary: total.summary,
      askedAt,
      // A supplement splits the stream, not the execution clock. The newest
      // segment may be newer than the last clock tick, hiding the timer row.
      startedAt: (finalAssistant.runId && assistants.length > 1 && messages.some(message => message.rootFollowup)
        ? assistants.find(message => message.runId === finalAssistant.runId && message.startedAt)?.startedAt : undefined)
        ?? finalAssistant.startedAt ?? finalAssistant.run?.startedAt,
      endedAt: finalAssistant.endedAt ?? finalAssistant.run?.finishedAt,
      model: finalAssistant.modelId ?? finalAssistant.run?.modelId,
      streaming: sessionMessageRunning(finalAssistant)
    } : undefined
  }
  const starts = assistants.map(message => message.startedAt ?? message.run?.startedAt ?? message.createdAt)
    .filter(value => Number.isFinite(value) && value > 0)
  const ends = assistants.map(message => message.endedAt ?? message.run?.finishedAt ?? message.createdAt)
    .filter(value => Number.isFinite(value) && value > 0)
  if (total.endedAt !== undefined) ends.push(total.endedAt)
  const startedAt = starts.length ? Math.min(...starts) : undefined
  const endedAt = ends.length ? Math.max(...ends) : undefined
  const streaming = assistants.some(message => message.status === 'streaming' || message.status === 'waiting')
  return {
    timing,
    tokens: total.total,
    composition: total.composition,
    partialComposition: total.partialComposition,
    summary: total.summary,
    askedAt,
    // Old archives can retain a single timestamp; that is not a measured duration.
    ...(startedAt !== undefined && (streaming || endedAt !== undefined && endedAt > startedAt) ? { startedAt } : {}),
    ...(endedAt !== undefined && startedAt !== undefined && endedAt > startedAt ? { endedAt } : {}),
    model: assistants.findLast(message => Boolean(message.modelId))?.modelId,
    streaming
  }
}
