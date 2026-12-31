import type { ChatSsePayload, EngineCommandOutputDelta } from '@shared/ipc'
import type { ChatMessage, TimelineItem } from './useChat'
import { finishTool, normalizeTool } from './chat-history'
import { commandToolState, mergeCommandJob, normalizeCommandJob } from './command-job-state'
import { mergePending, normalizePending } from './pending'
import { retainConfirmedContext } from './context-input'
import { mergeFileChanges } from './tool-file-changes'
import { applyFinalResult } from './final-result'
import {
  clearPendingGuardianReview,
  guardianReviewToDecisionMeta,
  normalizeGuardianReviewEvent,
  toToolGuardianReviewState
} from './security'
import { t } from '../i18n'
function newId(): string { return globalThis.crypto.randomUUID() }

function appendTimeline(items: TimelineItem[], kind: 'thinking' | 'content', text: string): boolean {
  const last = items[items.length - 1]
  if (last && last.kind === kind && last.phase !== 'completed') {
    const wasEmptyPlaceholder = last.text.length === 0
    // 浅拷贝的数组与上一帧共享条目对象：合并时必须换出新对象，不能原地改
    items[items.length - 1] = { ...last, text: last.text + text }
    return wasEmptyPlaceholder
  }
  items.push({ kind, text })
  return true
}

function applyTurnItemEvent(items: TimelineItem[], event: NonNullable<ChatSsePayload['turnItem']>): TimelineItem[] {
  const next = [...items]
  if (event.kind === 'reasoning') {
    if (event.phase === 'started') {
      const existing = next.findIndex((item) => item.kind === 'thinking' && item.itemId === event.itemId)
      if (existing < 0) next.push({ kind: 'thinking', text: '', itemId: event.itemId, phase: 'streaming' })
      return next
    }
    if (event.phase === 'completed' || event.phase === 'failed') {
      for (let i = next.length - 1; i >= 0; i--) {
        const item = next[i]
        if (item.kind === 'thinking' && (!item.itemId || item.itemId === event.itemId)) {
          next[i] = { ...item, itemId: item.itemId ?? event.itemId, phase: 'completed' }
          break
        }
      }
      return next
    }
  }
  if (event.kind === 'answer' || event.kind === 'narration') {
    const role = event.role ?? (event.kind === 'narration' ? 'process' : undefined)
    if (event.phase === 'started') {
      const existing = next.findIndex((item) => item.kind === 'content' && item.itemId === event.itemId)
      if (existing < 0) {
        next.push({ kind: 'content', text: '', itemId: event.itemId, ...(role ? { role } : {}), phase: 'streaming' })
      }
      return next
    }
    if (event.phase === 'completed' || event.phase === 'failed') {
      for (let i = next.length - 1; i >= 0; i--) {
        const item = next[i]
        if (item.kind === 'content' && (!item.itemId || item.itemId === event.itemId)) {
          next[i] = {
            ...item,
            itemId: item.itemId ?? event.itemId,
            ...(role ? { role } : {}),
            phase: 'completed'
          }
          break
        }
      }
      return next
    }
  }
  return next
}

function markPrecedingContentAsProcess(items: TimelineItem[]): void {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.kind === 'tool') break
    if (item.kind === 'content' && item.role !== 'process') {
      items[i] = { ...item, role: 'process', phase: 'completed' }
    }
  }
}

function appendSeparatedText(existing: string, incoming: string, startedNewBlock: boolean): string {
  if (!existing) return incoming
  if (!incoming) return existing
  if (!startedNewBlock || !incoming.trim()) return existing + incoming
  if (existing.endsWith('\n\n') || incoming.startsWith('\n\n')) return existing + incoming
  if (existing.endsWith('\n') || incoming.startsWith('\n')) {
    return existing.replace(/\n$/, '') + '\n\n' + incoming.replace(/^\n/, '')
  }
  return `${existing}\n\n${incoming}`
}

export const DEFAULT_LIVE_TOOL_OUTPUT_LIMIT = 64 * 1024

export function commandOutputDeltaKey(delta: EngineCommandOutputDelta): string {
  return delta.toolCallId ? `call:${delta.toolCallId}` : `job:${delta.jobId}`
}

export function mergeCommandOutputDelta(
  prev: EngineCommandOutputDelta,
  next: EngineCommandOutputDelta
): EngineCommandOutputDelta {
  const dropped = (prev.droppedBytes ?? 0) + (next.droppedBytes ?? 0)
  const pty = prev.pty || next.pty ? true : next.pty ?? prev.pty
  return {
    ...prev,
    ...next,
    toolCallId: next.toolCallId ?? prev.toolCallId,
    jobId: next.jobId || prev.jobId,
    delta: `${prev.delta}${next.delta}`,
    offset: next.offset,
    seq: next.seq,
    ...(dropped > 0 ? { droppedBytes: dropped } : {}),
    ...(pty !== undefined ? { pty } : {})
  }
}

export function appendLiveToolOutput(
  prev: string,
  delta: string,
  limit = DEFAULT_LIVE_TOOL_OUTPUT_LIMIT
): { text: string; truncated: boolean } {
  const combined = prev ? (delta ? `${prev}${delta}` : prev) : delta
  if (limit <= 0) return { text: '', truncated: combined.length > 0 }
  if (combined.length <= limit) return { text: combined, truncated: false }
  const cutIndex = combined.length - limit
  let tail = combined.slice(cutIndex)
  // 若裁切点落在行中，尽量对齐其后的首个 \n 避免首行半截（且保证不会把仅有一行的输出裁空）
  if (combined[cutIndex - 1] !== '\n') {
    const firstNewline = tail.indexOf('\n')
    if (firstNewline >= 0 && firstNewline + 1 < tail.length) {
      tail = tail.slice(firstNewline + 1)
    } else if (tail.length > 1) {
      // 避免裁切点恰好拆开 UTF-16 代理对，丢弃孤立的低代理码元
      const firstCode = tail.charCodeAt(0)
      if (firstCode >= 0xdc00 && firstCode <= 0xdfff) tail = tail.slice(1)
    }
  }
  return { text: tail, truncated: true }
}

export function reducePayload(message: ChatMessage, payload: ChatSsePayload,
  receipt?: { now: number; fallbackId: string }): ChatMessage {
  const rawRetry = payload.capacityRetry
  if (rawRetry === 0) {
    return { ...message, capacityRetry: undefined, capacityRetryMax: undefined }
  }
  if (typeof rawRetry === 'number' && Number.isInteger(rawRetry) && rawRetry > 0) {
    return { ...message, capacityRetry: rawRetry, capacityRetryMax: undefined }
  }
  if (rawRetry && typeof rawRetry === 'object') {
    const { attempt, maxAttempts } = rawRetry
    if (attempt === 0) {
      return { ...message, capacityRetry: undefined, capacityRetryMax: undefined }
    }
    if (typeof attempt === 'number' && Number.isInteger(attempt) && attempt > 0) {
      const validMax = typeof maxAttempts === 'number' && Number.isInteger(maxAttempts) && maxAttempts > 0
        ? maxAttempts : undefined
      return { ...message, capacityRetry: attempt, capacityRetryMax: validMax }
    }
  }
  const base = clearRecoveredCapacityRetry(message, payload)

  if (payload.finalResult) return applyFinalResult(base, payload.finalResult)
  if (payload.turnItem && typeof payload.turnItem === 'object' && typeof payload.turnItem.itemId === 'string') {
    return { ...base, items: applyTurnItemEvent(base.items, payload.turnItem) }
  }
  const payloadError = (payload as { error?: unknown }).error
  if (typeof payloadError === 'string' && payloadError) {
    return {
      ...base,
      status: 'error',
      error: payloadError,
      endedAt: base.endedAt ?? (receipt?.now ?? Date.now())
    }
  }

  if (typeof payload.content === 'string') {
    const items = [...base.items]
    const startedNewBlock = appendTimeline(items, 'content', payload.content)
    return { ...base, content: appendSeparatedText(base.content, payload.content, startedNewBlock), items }
  }

  if (typeof payload.thinking === 'string') {
    const items = [...base.items]
    const startedNewBlock = appendTimeline(items, 'thinking', payload.thinking)
    return { ...base, thinking: appendSeparatedText(base.thinking, payload.thinking, startedNewBlock), items }
  }

  if (payload.usage && typeof payload.usage === 'object') {
    // Live usage is cumulative. A model-only frame must neither clear counters nor charge them again.
    const previous = message.usage && typeof message.usage === 'object' ? message.usage : {}
    const next = payload.usage as Record<string, unknown>
    const usage = { ...previous, ...next }
    const hasInput = typeof next.currentPromptTokens === 'number' || typeof next.promptTokens === 'number'
    const previousInput = typeof (previous as Record<string, unknown>).currentPromptTokens === 'number' ||
      typeof (previous as Record<string, unknown>).promptTokens === 'number'
    const contextModelId = typeof next.contextModelId === 'string' && next.contextModelId ? next.contextModelId
      : hasInput ? (typeof next.modelId === 'string' && next.modelId ? next.modelId : message.modelId)
        : message.contextModelId ?? (previousInput ? message.modelId : undefined)
    const contextUsageEstimated = hasInput
      ? (typeof next.contextUsageEstimated === 'boolean' ? next.contextUsageEstimated : undefined)
      : message.contextUsageEstimated ?? (typeof (previous as Record<string, unknown>).contextUsageEstimated === 'boolean'
        ? (previous as Record<string, unknown>).contextUsageEstimated as boolean : undefined)
    // A new input snapshot must not borrow another invocation's window. A
    // model-only frame carries no new input and leaves the last snapshot intact.
    if (hasInput) {
      if (typeof next.currentPromptTokens !== 'number') delete usage.currentPromptTokens
      if (typeof next.contextWindow !== 'number') delete usage.contextWindow
    }
    // Source belongs to the same input sample. Missing source on a new
    // invocation is unknown, and model-only announcements cannot relabel it.
    if (contextUsageEstimated === undefined) delete usage.contextUsageEstimated
    else usage.contextUsageEstimated = contextUsageEstimated
    if (hasInput) {
      // Older engines publish a start-frame input before their final billing frame.
      // An explicit new protocol flag wins; absence alone is never confirmation.
      const provisional = typeof next.contextUsageProvisional === 'boolean' ? next.contextUsageProvisional
        : contextUsageEstimated === false && next.currentPromptTokens !== undefined && next.promptTokens === undefined && next.totalTokens === undefined
      if (typeof next.contextUsageProvisional === 'boolean' || provisional) usage.contextUsageProvisional = provisional
      else delete usage.contextUsageProvisional
      if (typeof next.requestInputTokenEstimate === 'number' && Number.isFinite(next.requestInputTokenEstimate) && next.requestInputTokenEstimate >= 0) {
        usage.requestInputTokenEstimate = next.requestInputTokenEstimate
      } else if (contextUsageEstimated === true) {
        usage.requestInputTokenEstimate = next.currentPromptTokens
      } else if (!provisional) delete usage.requestInputTokenEstimate
      const confirmed = retainConfirmedContext(previous, { ...next, contextUsageProvisional: provisional }, { modelId: contextModelId, estimated: contextUsageEstimated })
      if (confirmed) usage.confirmedContext = confirmed
      else delete usage.confirmedContext
    }
    return { ...message, usage, contextModelId, contextUsageEstimated,
      modelId: typeof next.modelId === 'string' && next.modelId ? next.modelId : message.modelId }
  }

  // Guardian 实时安全评估帧（started 评估中 / completed 放行或升级人工确认）
  const guardianReview = normalizeGuardianReviewEvent((payload as { guardianReview?: unknown }).guardianReview)
  if (guardianReview) {
    const tools = [...message.tools]
    const index = tools.findIndex((tool) => tool.id === guardianReview.toolCallId)
    const nextReview = toToolGuardianReviewState(guardianReview)
    if (index >= 0) {
      const current = tools[index]
      // 工具已结束时绝不重新进入 started 评估态，避免出现幽灵态
      if (nextReview.phase === 'started' && current.state !== 'running' && current.state !== 'waiting') {
        return message
      }
      tools[index] = { ...current, guardianReview: nextReview }
      return { ...message, tools }
    }
    if (nextReview.phase === 'started') {
      const items = [...message.items, { kind: 'tool' as const, id: guardianReview.toolCallId }]
      tools.push({
        id: guardianReview.toolCallId,
        name: guardianReview.toolName || t('core.tool.unnamed'),
        args: '',
        result: '',
        state: 'waiting',
        startedAt: guardianReview.startedAt || (receipt?.now ?? Date.now()),
        guardianReview: nextReview
      })
      return { ...message, tools, items }
    }
    return message
  }

  // 交互帧优先于工具帧判断：授权场景会同时携带 toolStart/toolEnd，
  // 若先走工具分支就不会生成待应答项，UI 又会卡住
  const pending = normalizePending(payload)
  if (pending) {
    const existing = message.interactions ?? (message.pending ? [message.pending] : [])
    const existingIndex = existing.findIndex(item => item.toolCallId === pending.toolCallId)
    const previous = existingIndex >= 0 ? existing[existingIndex] : undefined
    const rawPermissionToolCallId =
      payload.permissionRequest && typeof payload.permissionRequest === 'object' && typeof (payload.permissionRequest as Record<string, unknown>).toolCallId === 'string'
        ? (payload.permissionRequest as Record<string, unknown>).toolCallId as string
        : undefined
    const matchedToolIds = new Set([pending.toolCallId, rawPermissionToolCallId].filter((id): id is string => Boolean(id)))
    const matchedTool = message.tools.find(tool => matchedToolIds.has(tool.id))
    const mergedBase = mergePending(previous, pending)
    const backfilledGuardian = mergedBase.kind === 'permission' && !mergedBase.guardianReview
      ? guardianReviewToDecisionMeta(matchedTool?.guardianReview)
      : undefined
    const merged = {
      ...mergedBase,
      ...(backfilledGuardian ? { guardianReview: backfilledGuardian } : {}),
      status: mergedBase.status ?? previous?.status ?? ('pending' as const),
      ...(previous?.runId && !mergedBase.runId ? { runId: previous.runId } : {}),
      ...(previous?.requestId && !mergedBase.requestId ? { requestId: previous.requestId } : {})
    }
    const interactions = existingIndex >= 0
      ? existing.map((item, index) => (index === existingIndex ? merged : item))
      : [...existing, merged]
    const nextPending = interactions.find(item => item.status !== 'answered') ?? merged
    const sameInteraction = existingIndex >= 0
    const items = [...message.items]
    if (!sameInteraction) items.push({ kind: 'interaction' })
    return {
      ...message,
      interactions,
      pending: nextPending,
      items,
      tools: message.tools.map(tool => {
        if (!matchedToolIds.has(tool.id)) return tool
        const nextGuardianReview = merged.kind === 'permission' && merged.guardianReview
          ? {
              phase: 'completed' as const,
              startedAt: tool.guardianReview?.startedAt ?? merged.guardianReview.reviewedAt ?? 0,
              decision: merged.guardianReview.decision,
              riskLevel: merged.guardianReview.riskLevel,
              reason: merged.guardianReview.reason,
              modelKey: merged.guardianReview.modelKey,
              durationMs: merged.guardianReview.durationMs,
              fallback: merged.guardianReview.fallback,
              fallbackCode: merged.guardianReview.fallbackCode,
              reviewedAt: merged.guardianReview.reviewedAt
            }
          : tool.guardianReview?.phase === 'started'
            ? undefined
            : tool.guardianReview
        return {
          ...tool,
          state: 'waiting' as const,
          batchProgress: undefined,
          preparingArgs: undefined,
          hidden: tool.name === 'ask_user' ? true : tool.hidden,
          guardianReview: nextGuardianReview
        }
      }),
      // 换了新的交互时清掉上一次的应答回显
      answered: sameInteraction ? message.answered : undefined
    }
  }

  const toolFrame = pickToolFrame(payload)

  // 文件改动帧：把改动记录挂到对应的工具条目上（write_file/delete_file 的 diff 卡片），同时汇总到本轮消息
  const fileChange = payload.fileChange
  if (fileChange) {
    const fileChanges = mergeFileChanges(message.fileChanges, fileChange)
    if (fileChange.toolCallId) {
      const tools = [...message.tools]
      const index = tools.findIndex((tool) => tool.id === fileChange.toolCallId)
      if (index >= 0) {
        tools[index] = { ...tools[index], change: tools[index].change ?? fileChange,
          changes: mergeFileChanges(tools[index].change, tools[index].changes, fileChange) }
        return { ...message, tools, fileChanges }
      }
    }
    if (fileChanges.length > (message.fileChanges?.length ?? 0)) {
      return { ...message, fileChanges }
    }
  }

  if (toolFrame) {
    const [kind, raw] = toolFrame
    const normalized = normalizeTool(raw)
    const tools = [...base.tools]
    const index = normalized.id ? tools.findIndex((tool) => tool.id === normalized.id) : -1
    // A fresh invocation can follow the durable answered run before that run
    // frame reaches the renderer. Restore its receipt without waiting for it.
    const isNonBlockingAsk = normalized.name === 'ask_user' && (
      normalized.metadata?.askUserMode === 'non_blocking' ||
      (() => {
        if (!normalized.args) return false
        try {
          const parsed = JSON.parse(normalized.args) as Record<string, unknown>
          return parsed?.blocking === false
        } catch {
          return false
        }
      })()
    )
    const invocation = { hidden: normalized.name === 'ask_user' && !isNonBlockingAsk ? true : undefined,
      planStepId: normalized.planStepId ?? tools[index]?.planStepId }

    if (kind === 'start') {
      const items = [...base.items]
      markPrecedingContentAsProcess(items)
      const preparingArgs = payload.toolStart && !normalized.args ? true : undefined
      if (index >= 0) {
        const previous = tools[index]
        const metadata = { ...previous.metadata, ...normalized.metadata }
        // A resumed invocation reuses its original row, not its parked receipt.
        for (const key of ['deferred', 'notExecuted', 'notExecutedReason', 'waitingReason']) delete metadata[key]
        tools[index] = { ...previous, ...normalized, args: normalized.args || previous.args, state: 'running', metadata,
          batchProgress: undefined, preparingArgs, finishedAt: undefined, error: undefined, ...invocation }
      } else {
        const id = normalized.id || (receipt?.fallbackId ?? newId())
        tools.push({
          id,
          name: normalized.name || t('core.tool.unnamed'),
          args: normalized.args || '',
          result: '',
          state: 'running',
          preparingArgs,
          startedAt: (receipt?.now ?? Date.now()),
          ...invocation
        })
        items.push({ kind: 'tool', id })
      }
      return { ...base, tools, items }
    }

    // args 帧可能先于 start 帧到达（引擎侧顺序不保证），此时先占位。
    // 引擎的 __tool_args__ 携带的是流式**增量片段**，必须追加：覆盖会让参数
    // 只剩最后一个片段（曾出现参数只显示一个 "}" 的卡片）。
    // 完整参数随后会由 __tool_start__/__tool_call__ 整串覆盖，不会重复累积。
    if (kind === 'args') {
      if (index >= 0) {
        tools[index] = {
          ...tools[index],
          planStepId: invocation.planStepId,
          args: `${tools[index].args}${normalized.args ?? ''}`,
          preparingArgs: true,
          batchProgress: undefined
        }
        return { ...base, tools }
      }
      // args 先于 start：此刻就是该工具真实开始的时间点，占位工具同步进时间线
      const id = normalized.id || (receipt?.fallbackId ?? newId())
      tools.push({
        id,
        name: normalized.name || t('core.tool.unnamed'),
        args: normalized.args || '',
        result: '',
        state: 'running',
        preparingArgs: true,
        startedAt: (receipt?.now ?? Date.now()),
        ...invocation
      })
      return { ...base, tools, items: [...base.items, { kind: 'tool', id }] }
    }

    // end / result
    if (index >= 0) {
      tools[index] = finishTool(tools[index], raw)
      return { ...base, tools }
    }
    // 只有孤立的 end/result 帧：此刻才知道这个工具存在，补进时间线末尾
    const id = normalized.id || (receipt?.fallbackId ?? newId())
    tools.push(finishTool({
      id,
      name: normalized.name || t('core.tool.unnamed'),
      args: normalized.args || '',
      result: normalized.result || '',
      state: 'unknown'
    }, raw))
    return { ...base, tools, items: [...base.items, { kind: 'tool', id }] }
  }

  if (payload.fileBatchProgress) {
    const { toolCallId, processed, total } = payload.fileBatchProgress
    if (
      !toolCallId ||
      typeof processed !== 'number' ||
      typeof total !== 'number' ||
      !Number.isSafeInteger(processed) ||
      !Number.isSafeInteger(total) ||
      total < 2 ||
      processed < 0 ||
      processed >= total
    ) return message
    const index = message.tools.findIndex((tool) => tool.id === toolCallId)
    if (index < 0) return message
    const target = message.tools[index]
    if (target.state !== 'running') return message
    const previous = target.batchProgress
    if (previous && previous.total === total && processed <= previous.processed) return message
    const tools = message.tools.slice()
    tools[index] = { ...target, preparingArgs: undefined, batchProgress: { processed, total } }
    return { ...message, tools }
  }

  if (payload.commandJob) {
    const job = normalizeCommandJob(payload.commandJob)
    if (!job) return message
    let index = -1
    if (job.toolCallId) {
      index = message.tools.findIndex((tool) => tool.id === job.toolCallId)
    }
    if (index < 0) {
      index = message.tools.findIndex((tool) => tool.commandJob?.jobId === job.jobId)
    }
    if (index < 0) {
      for (let i = message.tools.length - 1; i >= 0; i -= 1) {
        const candidate = message.tools[i]
        if ((candidate.state === 'running' || candidate.state === 'waiting') && candidate.name === 'execute_cmd') {
          index = i
          break
        }
      }
    }
    if (index < 0) return message
    const target = message.tools[index]
    if (target.state !== 'running' && target.state !== 'waiting') return message
    const merged = mergeCommandJob(target.commandJob, job)
    const nextState = target.state === 'waiting' ? commandToolState(merged) : target.state
    if (merged === target.commandJob && nextState === target.state) return message
    const tools = message.tools.slice()
    tools[index] = {
      ...target,
      commandJob: merged,
      state: nextState
    }
    return { ...message, tools }
  }

  if (payload.commandOutputDelta) {
    const delta = payload.commandOutputDelta
    let index = -1
    if (delta.toolCallId) {
      index = message.tools.findIndex((tool) => tool.id === delta.toolCallId)
    }
    if (index < 0 && delta.jobId) {
      index = message.tools.findIndex((tool) => tool.commandJob?.jobId === delta.jobId)
    }
    if (index < 0) {
      for (let i = message.tools.length - 1; i >= 0; i -= 1) {
        const candidate = message.tools[i]
        if (candidate.state === 'running' && candidate.name === 'execute_cmd') {
          index = i
          break
        }
      }
    }
    if (index < 0) return message
    const target = message.tools[index]
    if (target.state !== 'running') return message
    const appended = appendLiveToolOutput(target.liveOutput ?? '', delta.delta)
    const droppedBytes = (target.liveOutputDroppedBytes ?? 0) + (delta.droppedBytes ?? 0)
    const liveOutputTruncated = Boolean(target.liveOutputTruncated || appended.truncated)
    const liveOutputPty = delta.pty !== undefined ? delta.pty : target.liveOutputPty
    const tools = message.tools.slice()
    tools[index] = {
      ...target,
      liveOutput: appended.text,
      liveOutputTruncated,
      ...(droppedBytes > 0 ? { liveOutputDroppedBytes: droppedBytes } : {}),
      ...(liveOutputPty !== undefined ? { liveOutputPty } : {})
    }
    return { ...message, tools }
  }

  const terminalPayload = payload as { done?: unknown; error?: unknown }
  if (
    (terminalPayload.done || terminalPayload.error) &&
    base.tools.some((tool) => tool.guardianReview?.phase === 'started' || tool.batchProgress || tool.preparingArgs)
  ) {
    return {
      ...base,
      tools: base.tools.map((tool) => {
        const cleared = clearPendingGuardianReview(tool)
        if (!cleared.batchProgress && !cleared.preparingArgs) return cleared
        const { batchProgress: _batchProgress, preparingArgs: _preparingArgs, ...rest } = cleared
        return rest
      })
    }
  }

  return base
}

/** 退避只发生在模型开始输出之前。收到真实产出/终态即证明请求已恢复；
 * 换模型续跑、备用模型回退或旧引擎不会补发清零帧，必须就地清掉，
 * 否则任务已正常运行仍挂着「正在重试」。用量等控制帧不算恢复证据。 */
export function clearRecoveredCapacityRetry(message: ChatMessage, payload: ChatSsePayload): ChatMessage {
  if (message.capacityRetry === undefined) return message
  const recovered = Boolean(payload.finalResult) ||
    typeof (payload as { error?: unknown }).error === 'string' ||
    Boolean((payload as { done?: unknown }).done) ||
    typeof payload.content === 'string' || typeof payload.thinking === 'string' ||
    Boolean(payload.toolStart || payload.toolCall || payload.toolArgs || payload.toolEnd || payload.toolResult)
  return recovered ? { ...message, capacityRetry: undefined, capacityRetryMax: undefined } : message
}

function pickToolFrame(payload: ChatSsePayload): ['start' | 'args' | 'end', unknown] | null {
  if (payload.toolStart) return ['start', payload.toolStart]
  if (payload.toolCall) return ['start', payload.toolCall]
  if (payload.toolArgs) return ['args', payload.toolArgs]
  if (payload.toolEnd) return ['end', payload.toolEnd]
  if (payload.toolResult) return ['end', payload.toolResult]
  return null
}
