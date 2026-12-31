import type { AgentContext, Message, ToolResult } from '../agent-context/types.js'
import { appendRunHistory } from '../agent-loop/append-run-history.js'
import { assertOwnedDispatch } from '../collaboration/execution-owner.js'
import { finalResults } from '../../storage/results/index.js'
import { rootRunStore } from '../../storage/root-runs/index.js'

// Only the trusted image tool can mint these in-process receipts. A successful plugin or a model's string output is not proof of delivery.
const singleImageReceipt = Object.freeze({}),
  componentImageReceipt = Object.freeze({})
export const imageDeliveryReceipt = (imageIsOnlyDeliverable: boolean): Record<string, unknown> =>
  imageIsOnlyDeliverable ? singleImageReceipt : componentImageReceipt
export function deliveredImageScope(receipt: ToolResult): 'only' | 'part' | undefined {
  if (receipt.success && receipt.metadata === singleImageReceipt) return 'only'
  if (receipt.success && receipt.metadata === componentImageReceipt) return 'part'
  return undefined
}

/** A terminal upstream rejection, content filter, or bad credential is not a truncated text stream. */
export function isInterruptedImageCloseout(error: unknown, streamStarted: boolean): boolean {
  let cause = error
  for (let depth = 0; depth < 4 && cause && typeof cause === 'object'; depth++) {
    const { code, cause: inner } = cause as { code?: unknown; cause?: unknown }
    if (
      code === 'INCOMPLETE_STREAM' ||
      (streamStarted && (code === 'ECONNRESET' || code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'UND_ERR_SOCKET'))
    )
      return true
    cause = inner
  }
  return false
}

/**
 * Conservative semantic guard: if the user prompt asks for accompanying prose,
 * analysis, code, questions, or out-of-spec dimensions that need model explanation,
 * never short-circuit the follow-up LLM turn.
 */
export function userPromptRequiresTextFollowup(prompt: string): boolean {
  const text = prompt.trim()
  if (!text) return true
  if (/[?？]/.test(text)) return true
  if (/(?:配文|文案|标题|说明|解释|分析|总结|对比|评价|点评|建议|大纲|报告|文档|表格|代码|脚本|提示词|prompt|写一段|写一首|并写|再写|顺便|列出|为什么|怎么|能否|可以吗|是不是|行不行|8\s*k|16\s*k|300\s*dpi|矢量|svg|分批|分镜表|然后(?:写|给|发|做))/i.test(text)) {
    return true
  }
  return false
}

export interface OnlyImageFastCloseoutCheck {
  savedImage: 'only' | 'part' | undefined
  iteration: number
  registeredToolCount: number
  hasOtherWork: boolean
  failedToPersist: boolean
  yieldedForUserInput: boolean
  hasPendingSteer: boolean
  isSubagent: boolean
  hasOpenTodos: boolean
  userPrompt: string
}

/**
 * Strict conservative gate for skipping the post-tool LLM closeout turn.
 * Only triggers on pure single-step image-only requests with no other work,
 * no open plan items, no pending steer, and no text-followup intent.
 */
export function canFastCloseOnlyImageDeliverable(check: OnlyImageFastCloseoutCheck): boolean {
  if (check.savedImage !== 'only') return false
  if (check.iteration !== 0) return false
  if (check.registeredToolCount !== 1 || check.hasOtherWork) return false
  if (check.failedToPersist || check.yieldedForUserInput || check.hasPendingSteer) return false
  if (check.isSubagent) return false
  if (check.hasOpenTodos) return false
  if (userPromptRequiresTextFollowup(check.userPrompt)) return false
  return true
}

function formatOnlyImageCloseoutText(items: ReadonlyArray<{ width?: number; height?: number }>): string {
  const count = items.length
  const dims = items
    .filter((item): item is { width: number; height: number } => typeof item.width === 'number' && typeof item.height === 'number' && item.width > 0 && item.height > 0)
    .map(item => `${item.width}×${item.height}`)
  const uniqueDims = [...new Set(dims)]
  const dimSuffix =
    dims.length === count && uniqueDims.length > 0
      ? uniqueDims.length === 1
        ? `（${uniqueDims[0]}）`
        : `（${dims.join('、')}）`
      : ''
  return count === 1
    ? `已生成并保存原图${dimSuffix}。`
    : `已生成并保存 ${count} 张原图${dimSuffix}。`
}

/**
 * Deterministic closeout for verified image-only Work turns.
 * Writes a properly closed assistant message to durable history (`user -> assistant(tool_call) -> tool -> assistant(text)`)
 * without mutating any prior prompt prefix, preserving Prompt Cache stability on subsequent turns.
 */
export async function deliverOnlyImageCloseout(
  ctx: AgentContext,
  expectedCount?: number,
  alreadyEmittedOutput = false
): Promise<string[] | undefined> {
  if (!ctx.executionOwner || ctx.signal?.aborted || !ctx.rootRunId || !ctx.turnId || !ctx.assistantMessageId) {
    return undefined
  }
  const requested = (await rootRunStore.get(ctx.tenantId, ctx.rootRunId))?.imageBatch?.frames
  if (!requested?.length || requested.length < (expectedCount ?? 1) || requested.some((frame) => frame.state !== 'succeeded' || !frame.assetId)) {
    return undefined
  }
  let result: Awaited<ReturnType<typeof finalResults.prepare>>
  try {
    result = await finalResults.prepare(ctx, '', ctx.assistantMessageId)
  } catch {
    return undefined
  }
  const initial = result
  if (
    !initial ||
    initial.presentation !== 'generated-image' ||
    initial.items.length !== requested.length ||
    !requested.every((frame) => initial.items.some((item) => item.kind === 'image' && frame.assetId === item.assetId))
  ) {
    return undefined
  }
  const text = formatOnlyImageCloseoutText(initial.items)
  try {
    result = await finalResults.prepare(ctx, text, ctx.assistantMessageId)
  } catch {
    return undefined
  }
  if (!result) return undefined
  assertOwnedDispatch(ctx.executionOwner)
  const answerItemId = `${ctx.turnId}:w0:i1:text`
  const answer: Message & { conversationId: string } = {
    id: ctx.assistantMessageId,
    role: 'assistant',
    modelId: ctx.resolvedModel?.model ?? ctx.modelName,
    content: text,
    createdAt: Date.now(),
    metadata: {
      rootRunId: ctx.rootRunId,
      turnId: ctx.turnId,
      finalResult: result,
      turnItemId: answerItemId,
      turnItemKind: 'answer',
      fastImageCloseout: true
    },
    conversationId: ctx.turnId
  }
  await appendRunHistory(answer, ctx)
  await ctx.runObserver?.onOutcome?.({
    status: 'succeeded',
    stopReason: 'image_only_deliverable',
    output: text,
    finalOutput: text
  })
  const run = await rootRunStore.get(ctx.tenantId, result.runId)
  if (run?.status !== 'succeeded' || run.sessionId !== result.sessionId || run.turnId !== result.turnId) return []
  return [
    `\x00__turn_item__${JSON.stringify({ itemId: answerItemId, turnId: ctx.turnId, kind: 'answer', phase: 'started' })}`,
    `\x00__assistant_msg_id__${ctx.assistantMessageId}`,
    (alreadyEmittedOutput ? '\n\n' : '') + text,
    `\x00__turn_item__${JSON.stringify({ itemId: answerItemId, turnId: ctx.turnId, kind: 'answer', phase: 'completed', role: 'answer' })}`,
    `\x00__final_result__${JSON.stringify(result)}`
  ]
}

/** Only a previously prepared, validated original is deliverable after its text-only follow-up disconnects. */
export async function deliverImageAfterTextInterruption(ctx: AgentContext, expectedCount?: number): Promise<string[] | undefined> {
  if (!ctx.executionOwner || ctx.signal?.aborted || !ctx.rootRunId || !ctx.turnId || !ctx.assistantMessageId)
    return undefined
  const requested = (await rootRunStore.get(ctx.tenantId, ctx.rootRunId))?.imageBatch?.frames
  if (!requested?.length || requested.length < (expectedCount ?? 1) || requested.some((frame) => frame.state !== 'succeeded' || !frame.assetId)) return undefined
  const text = '原图已生成并保存。后续文字回复中断，无需重新出图。'
  let result
  try {
    result = await finalResults.prepare(ctx, text, ctx.assistantMessageId)
  } catch {
    return undefined
  } // The user may have changed the file or cancelled; the provider failure remains authoritative.
  if (
    result?.presentation !== 'generated-image' ||
    result.items.length !== requested.length ||
    !requested.every((frame) => result.items.some((item) => item.kind === 'image' && frame.assetId === item.assetId))
  )
    return undefined
  assertOwnedDispatch(ctx.executionOwner)
  const answer: Message & { conversationId: string } = {
    id: ctx.assistantMessageId,
    role: 'assistant',
    modelId: ctx.resolvedModel?.model ?? ctx.modelName,
    content: text,
    createdAt: Date.now(),
    metadata: { rootRunId: ctx.rootRunId, turnId: ctx.turnId, finalResult: result, textInterrupted: true },
    conversationId: ctx.turnId
  }
  await appendRunHistory(answer, ctx)
  await ctx.runObserver?.onOutcome?.({
    status: 'succeeded',
    stopReason: 'image_delivered_text_interrupted',
    output: text,
    finalOutput: text
  })
  const run = await rootRunStore.get(ctx.tenantId, result.runId)
  if (run?.status !== 'succeeded' || run.sessionId !== result.sessionId || run.turnId !== result.turnId) return []
  return [
    `\x00__assistant_msg_id__${ctx.assistantMessageId}`,
    '\n\n' + text,
    `\x00__final_result__${JSON.stringify(result)}`
  ]
}
