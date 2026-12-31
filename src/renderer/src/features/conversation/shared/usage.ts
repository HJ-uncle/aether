/**
 * 会话用量统计
 *
 * 引擎每轮结束会下发一份 usage 帧（QA 日志的同一份结构），字段很多且多为
 * 可选 —— 老后端可能缺字段，因此这里全部按可选处理，缺失即视为 0。
 * 界面需要的是「累计 + 分组」，分组口径与引擎 QA 日志一致：
 * 输入 promptTokens / 输出 completionTokens / 总 totalTokens。
 */
import type { ChatMessage } from '@renderer/core/engine/useChat'
import { isRootFollowupFor } from '@renderer/core/engine/root-followup-message'
import { t } from '@renderer/core/i18n'

/** 引擎下发的单轮用量帧（对齐 observability/qa-logger.ts 的 usage 结构） */
export interface UsageFrame {
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  /**
   * 单次调用口径：本轮最后一次 LLM 调用的真实输入 token（当前上下文占用快照）。
   * 区别于 promptTokens——后者是本次请求内跨 ReAct 迭代累加值，多轮工具调用后
   * 会成倍膨胀，不能当「当前上下文大小」用；用量环分子应取这个字段。
   */
  currentPromptTokens?: number
  /** 当前模型的上下文窗口上限（引擎能力表解析结果），用量环分母；缺失时前端回退估算值 */
  contextWindow?: number
  /** 输入构成（引擎侧细分，属于「输入」组） */
  systemPromptTokens?: number
  systemToolsTokens?: number
  messagesTokens?: number
  skillTokens?: number
  ragTokens?: number
  builtinToolsTokens?: number
  mcpToolsTokens?: number
  toolResultsTokens?: number
  userInputTokens?: number
  /** 缓存是输入的复用情况，与提示词构成是不同维度，不额外计入总用量。 */
  cacheHitTokens?: number
  cacheMissTokens?: number
  /** 输出细分（属于「输出」组） */
  reasoningTokens?: number
}

export const BILLING_KEYS = [
  'promptTokens', 'completionTokens', 'totalTokens',
  'systemPromptTokens', 'systemToolsTokens', 'messagesTokens', 'skillTokens', 'ragTokens', 'builtinToolsTokens',
  'mcpToolsTokens', 'toolResultsTokens', 'userInputTokens', 'cacheHitTokens',
  'cacheMissTokens', 'reasoningTokens'
] as const

export interface UsageDetailBreakdownItem {
  label: string
  group: 'input' | 'output' | 'cache'
  tokens: number
  child?: boolean
  title?: string
  shareOf?: { tokens: number | null; label: string } | null
}

export type UsageDetailRowKind =
  | 'prompt_input'
  | 'system_prompt'
  | 'messages'
  | 'tool_results'
  | 'builtin_tools'
  | 'mcp_tools'
  | 'skill_prompt'
  | 'rag'
  | 'cache_hit'
  | 'cache_miss'
  | 'completion_output'
  | 'reasoning'
  | 'parent_subtotal'
  | 'subagent_summary'
  | 'subagent_unknown'

export interface UsageDetailRow {
  /** 稳定语义标识，用于统计与展示筛选，不随显示语言变化。 */
  kind?: UsageDetailRowKind
  label: string
  /** 输入、输出、子代理是同级主项；缓存命中属于输入下的构成明细，不单独参与加总。 */
  group: 'input' | 'output' | 'cache' | 'subagent'
  tokens: number
  /** 缩进的子项（输入的二级构成） */
  child?: boolean
  unknown?: boolean
  title?: string
  /** 小计说明，不再作为另一项消耗加入总量。 */
  subtotal?: boolean
  /** Children name their own billing denominator. Null keeps a missing or
   * incomparable denominator distinct from a reported zero; top-level rows
   * omit this field and use the displayed total. */
  shareOf?: { tokens: number | null; label: string } | null
  /** 聚合项（如子代理）的可观测细分构成，供列表展开与悬停详情展示。 */
  breakdown?: UsageDetailBreakdownItem[]
}

export function getSubagentUsageNote(): string {
  return t('conversation.s2.usage.subagentUsageNote')
}

export interface UsageComposition {
  input: number
  hit: number
}

/** Complete, cache-reported subset used only as a live/partial meter when full turn accounting is not yet ready. */
export interface PartialUsageComposition {
  input: number
  hit: number
  output: number
  missingSubagents: number
  excludedSubagentTokens: number
  incompleteParent: boolean
}

export interface UsageTotal {
  composition?: UsageComposition
  partialComposition?: PartialUsageComposition
  /** 累计总 token（各轮 totalTokens 之和；引擎缺该字段时按输入+输出兜底） */
  total: number
  input: number
  output: number
  parentTotal: number
  subagentTotal: number
  unknownSubagents: number
  /** 已加载的用户轮次数，不按 assistant 帧数计数 */
  rounds: number
  /** 按累计值排序、只保留非零项的分组明细 */
  summary: UsageDetailRow[]
  /** 已观测消息的最早起点；跨轮首尾跨度不能用作累计耗时 */
  startedAt?: number
  /** 已观测消息的最晚终点，保留给单轮边界使用 */
  endedAt?: number
}

/** 把 unknown 的 usage 帧安全收窄成 UsageFrame（引擎字段可能缺失） */
export function asUsageFrame(raw: unknown): UsageFrame | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const frame: UsageFrame = {}
  for (const key of Object.keys(record)) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      frame[key as keyof UsageFrame] = value
    }
  }
  return Object.keys(frame).length > 0 ? frame : null
}

export interface ContextUsageSnapshot {
  used: number
  estimated?: boolean
  provisional?: boolean
  requestInputTokenEstimate?: number
  contextWindow?: number
  modelId?: string
}

/** Latest model input and its window belong to the same invocation, never billing totals or a future composer model. */
export function latestContextUsage(messages: ChatMessage[]): ContextUsageSnapshot | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role !== 'assistant') continue
    const frame = asUsageFrame(message.usage)
    if (!frame) continue
    // Explicit turn billing is cumulative and cannot stand in for an unknown
    // invocation input (for example an approval seed after compaction).
    if ((message.usage as Record<string, unknown>).usageScope === 'turn' && frame.currentPromptTokens === undefined) continue
    const used = frame.currentPromptTokens ?? frame.promptTokens
    if (used === undefined || used < 0) continue
    const raw = message.usage as Record<string, unknown>
    const estimated = message.contextUsageEstimated ??
      (typeof raw.contextUsageEstimated === 'boolean' ? raw.contextUsageEstimated : undefined)
    return {
      used,
      ...(estimated === undefined ? {} : { estimated }),
      ...(typeof raw.contextUsageProvisional === 'boolean' ? { provisional: raw.contextUsageProvisional } : {}),
      ...(typeof raw.requestInputTokenEstimate === 'number' && Number.isFinite(raw.requestInputTokenEstimate) && raw.requestInputTokenEstimate >= 0
        ? { requestInputTokenEstimate: raw.requestInputTokenEstimate } : {}),
      ...(frame.contextWindow && frame.contextWindow > 0 ? { contextWindow: frame.contextWindow } : {}),
      ...((message.contextModelId ?? message.modelId) ? { modelId: message.contextModelId ?? message.modelId } : {})
    }
  }
  return null
}

/** 明细行的展示顺序与标签（对齐引擎 QA 日志描述，便于两边对照排查） */
const DETAIL_ROWS: ReadonlyArray<{
  key: keyof UsageFrame
  kind: UsageDetailRowKind
  labelKey: string
  group: UsageDetailRow['group']
  child?: boolean
}> = [
  { key: 'promptTokens', kind: 'prompt_input', labelKey: 'conversation.s2.usage.promptInput', group: 'input' },
  { key: 'systemPromptTokens', kind: 'system_prompt', labelKey: 'conversation.s2.usage.systemPrompt', group: 'input', child: true },
  { key: 'messagesTokens', kind: 'messages', labelKey: 'conversation.s2.usage.messages', group: 'input', child: true },
  { key: 'toolResultsTokens', kind: 'tool_results', labelKey: 'conversation.s2.usage.toolResults', group: 'input', child: true },
  { key: 'builtinToolsTokens', kind: 'builtin_tools', labelKey: 'conversation.s2.usage.builtinTools', group: 'input', child: true },
  { key: 'mcpToolsTokens', kind: 'mcp_tools', labelKey: 'conversation.s2.usage.mcpTools', group: 'input', child: true },
  { key: 'skillTokens', kind: 'skill_prompt', labelKey: 'conversation.s2.usage.skillPrompt', group: 'input', child: true },
  { key: 'ragTokens', kind: 'rag', labelKey: 'conversation.s2.usage.rag', group: 'input', child: true },
  { key: 'cacheHitTokens', kind: 'cache_hit', labelKey: 'conversation.s2.usage.cacheHit', group: 'cache', child: true },
  { key: 'cacheMissTokens', kind: 'cache_miss', labelKey: 'conversation.s2.usage.cacheMiss', group: 'input', child: true },
  { key: 'completionTokens', kind: 'completion_output', labelKey: 'conversation.s2.usage.completionOutput', group: 'output' },
  { key: 'reasoningTokens', kind: 'reasoning', labelKey: 'conversation.s2.usage.reasoning', group: 'output', child: true }
]

interface DisplayInputUsage {
  hit: number
  reportedHit: number
  inputKnown: boolean
  inputMissing: boolean
  inputInvalid: boolean
  outputKnown: boolean
  outputMissing: boolean
  outputInvalid: boolean
  capped: boolean
  frames: number
}

// Keep display completeness out of billing snapshots and IPC structures.
const detailCompleteness = new WeakMap<UsageTotal, boolean>()
const denominatorGaps = new WeakMap<UsageTotal, { input: boolean; output: boolean }>()

/** A subtotal is redundant only when every contributing frame reported both billing counters. */
export function hasCompleteUsageDetails(total: UsageTotal): boolean {
  return detailCompleteness.get(total) === true
}

/** Only observed gaps are evidence. An empty visible window cannot establish
 * whether an authoritative session-wide counter is complete. */
export function hasUsageDenominatorGap(total: UsageTotal, side: 'input' | 'output'): boolean {
  return denominatorGaps.get(total)?.[side] === true
}

/** The breakdown keeps the provider's complete prompt total and nests cache details beneath it. */
function usageDetails(acc: Record<string, number>, display: DisplayInputUsage): UsageDetailRow[] {
  const { reportedHit, inputKnown, inputMissing, capped, frames } = display

  return DETAIL_ROWS.map((row): UsageDetailRow => {
    const detail: UsageDetailRow = {
      kind: row.kind,
      label: t(row.labelKey),
      group: row.group,
      child: row.child,
      tokens: acc[row.key] ?? 0
    }
    if (row.child) {
      const output = row.group === 'output'
      const known = output ? display.outputKnown && !display.outputMissing && !display.outputInvalid
        : inputKnown && !inputMissing && !display.inputInvalid
      detail.shareOf = known ? {
        tokens: acc[output ? 'completionTokens' : 'promptTokens'] ?? 0,
        label: output ? t('conversation.s2.usage.cumulativeOutput') : t('conversation.s2.usage.cumulativeInput')
      } : null
    }
    if (row.key === 'promptTokens') {
      detail.tokens = acc.promptTokens ?? 0
      if (inputMissing && inputKnown) detail.title = t('conversation.s2.usage.promptPartialMissingNote')
      else if (reportedHit > 0) detail.title = t('conversation.s2.usage.promptIncludesCacheNote')
    } else if (row.key === 'cacheHitTokens') {
      detail.tokens = display.hit
      detail.title = !inputKnown ? t('conversation.s2.usage.cacheHitInputUnreported')
        : inputMissing
          ? capped
            ? t('conversation.s2.usage.cacheHitPartialMissingCapped', { reported: reportedHit.toLocaleString('en-US') })
            : t('conversation.s2.usage.cacheHitPartialMissing')
        : capped && frames === 1 ? t('conversation.s2.usage.cacheHitSingleCapped', { reported: reportedHit.toLocaleString('en-US') })
        : capped ? t('conversation.s2.usage.cacheHitMultiCapped', { reported: reportedHit.toLocaleString('en-US') })
        : t('conversation.s2.usage.cacheHitReusedNote')
    } else if (row.key === 'cacheMissTokens') {
      const promptTokens = acc.promptTokens ?? 0
      if (inputKnown && !inputMissing && !display.inputInvalid && (display.hit > 0 || detail.tokens > 0)) {
        // Uncached input must stay closed against complete prompt totals across
        // multi-step turns (e.g. cold first step omitting cache fields, or legacy
        // Anthropic frames whose cacheMissTokens only recorded cache creation).
        detail.tokens = Math.max(0, promptTokens - display.hit)
        detail.title = t('conversation.s2.usage.cacheMissDerivedNote')
      } else if (detail.tokens > 0) {
        detail.title = t('conversation.s2.usage.cacheMissPartialInputNote')
      }
    } else if (row.group === 'input' && row.child) {
      detail.title = t('conversation.s2.usage.localEstimateNote')
    }
    return detail
  }).filter(row => row.tokens > 0 || (reportedHit > 0 &&
    (row.kind === 'cache_hit' || (inputKnown && row.kind === 'prompt_input'))))
}

/**
 * 汇总整条会话的用量。
 *
 * 只统计 assistant 消息（usage 挂在那里）；用户消息不含用量。
 * startedAt/endedAt 仅保留观测边界；会话累计耗时独立合并执行区间。
 */
export function sumUsage(messages: ChatMessage[]): UsageTotal {
  const acc: Record<string, number> = {}
  const display: DisplayInputUsage = {
    hit: 0, reportedHit: 0, inputKnown: false, inputMissing: false,
    inputInvalid: false, outputKnown: false, outputMissing: false, outputInvalid: false,
    capped: false, frames: 0
  }
  let completeDetails = true
  let completeCache = true
  let partialInput = 0
  let partialHit = 0
  let partialOutput = 0
  let incompleteParent = false
  let total = 0
  let rounds = 0
  let admission: ChatMessage | undefined
  let startedAt: number | undefined
  let endedAt: number | undefined

  for (const message of messages) {
    if (startsUserTurn(message, admission)) {
      admission = message
      rounds++
    }
    if (message.role !== 'assistant') continue

    if (message.startedAt && (startedAt === undefined || message.startedAt < startedAt)) {
      startedAt = message.startedAt
    }
    if (message.endedAt && (endedAt === undefined || message.endedAt > endedAt)) {
      endedAt = message.endedAt
    }

    const frame = asUsageFrame(message.usage)
    // 请求开始时只有上下文快照，不是缺少输入量的账单。等计数到达再更新占比。
    if (!frame || !BILLING_KEYS.some(key => frame[key] !== undefined)) continue

    display.frames += 1
    // 明细会过滤零值；在这里区分明确的零命中和未报告缓存的调用。
    if (frame.promptTokens) completeCache &&= frame.cacheHitTokens !== undefined && frame.cacheHitTokens >= 0
    const reportedHit = Math.max(0, frame.cacheHitTokens ?? 0)
    display.reportedHit += reportedHit
    if (frame.promptTokens !== undefined) {
      const input = Math.max(0, frame.promptTokens)
      const hit = Math.min(input, reportedHit)
      display.inputKnown = true
      display.inputInvalid ||= frame.promptTokens < 0
      display.hit += hit
      display.capped ||= reportedHit > input
    } else {
      // One invocation's known input cannot cap cache reported by a different invocation.
      display.inputMissing = true
      display.hit += reportedHit
    }
    if (frame.completionTokens !== undefined) {
      display.outputKnown = true
      display.outputInvalid ||= frame.completionTokens < 0
    } else display.outputMissing = true
    completeDetails &&= frame.promptTokens !== undefined && frame.completionTokens !== undefined
    for (const [key, value] of Object.entries(frame)) {
      acc[key] = (acc[key] ?? 0) + (value as number)
    }
    const frameTotal = frame.totalTokens ?? (frame.promptTokens ?? 0) + (frame.completionTokens ?? 0)
    total += frameTotal
    const frameInput = frame.promptTokens
    const frameOutput = frame.completionTokens
    const frameCacheOk = frameInput === 0 || (frame.cacheHitTokens !== undefined && frame.cacheHitTokens >= 0)
    if (frameInput !== undefined && frameOutput !== undefined && frameInput >= 0 && frameOutput >= 0
      && frameCacheOk && frameInput + frameOutput === frameTotal) {
      partialInput += frameInput
      partialHit += Math.min(frameInput, Math.max(0, frame.cacheHitTokens ?? 0))
      partialOutput += frameOutput
    } else {
      incompleteParent = true
    }
  }

  const summary = usageDetails(acc, display)

  const children = subagentUsage(messages)
  const detail: UsageDetailRow[] = [...summary]
  if (children.count > 0) {
    if (!completeDetails || acc.promptTokens === undefined || acc.completionTokens === undefined ||
      (acc.promptTokens + acc.completionTokens) !== total) {
      detail.unshift({ label: t('conversation.s2.usage.parentSelf'), group: 'input', tokens: total, subtotal: true,
        title: t('conversation.s2.usage.parentSubtotalTitle') })
    }
    detail.push({
      kind: 'subagent_summary',
      label: t('conversation.s2.usage.subagentKnown'),
      group: 'subagent',
      tokens: children.total,
      title: children.title,
      ...(children.breakdown.length ? { breakdown: children.breakdown } : {})
    })
    if (children.unknown > 0) detail.push({ kind: 'subagent_unknown', label: t('conversation.s2.usage.subagentMissingCount', { count: children.unknown }), group: 'subagent', tokens: 0, unknown: true })
    if (children.finishedAt && (endedAt === undefined || children.finishedAt > endedAt)) endedAt = children.finishedAt
  }

  const result: UsageTotal = {
    total: total + children.total,
    parentTotal: total,
    subagentTotal: children.total,
    unknownSubagents: children.unknown,
    input: acc.promptTokens ?? 0,
    output: acc.completionTokens ?? 0,
    // Legacy billing-only inputs contain no user rows, only completed calls.
    rounds: rounds || display.frames,
    summary: detail,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {})
  }
  if (completeDetails && completeCache && !display.inputInvalid && !display.outputInvalid &&
    result.input + result.output === total && (!children.count || children.composition)) {
    const input = result.input + (children.composition?.input ?? 0)
    const hit = display.hit + (children.composition?.hit ?? 0)
    if (input > 0 && Number.isFinite(result.total)) result.composition = { input, hit }
  } else {
    const childPartial = children.partialComposition
    const input = partialInput + (childPartial?.input ?? 0)
    const hit = partialHit + (childPartial?.hit ?? 0)
    const output = partialOutput + (childPartial?.output ?? 0)
    if (input > 0 && Number.isFinite(input + output) && input + output > 0) {
      result.partialComposition = {
        input,
        hit,
        output,
        missingSubagents: childPartial?.missing ?? children.count,
        excludedSubagentTokens: childPartial?.excludedTokens ?? children.total,
        incompleteParent
      }
    }
  }
  detailCompleteness.set(result, display.frames > 0 && completeDetails)
  denominatorGaps.set(result, {
    input: display.inputMissing || display.inputInvalid,
    output: display.outputMissing || display.outputInvalid
  })
  return result
}

export interface SubagentUsageSample {
  usage: {
    inputTokens?: number
    outputTokens?: number
    totalTokens?: number
    cacheReadTokens?: number
    unknown?: boolean
  }
  finishedAt?: number
}

export interface SubagentUsageSummary {
  composition?: UsageComposition
  partialComposition?: {
    input: number
    hit: number
    output: number
    missing: number
    excludedTokens: number
  }
  total: number
  unknown: number
  count: number
  finishedAt?: number
  breakdown: UsageDetailBreakdownItem[]
  partialBreakdown: boolean
  title: string
}

/** Aggregate deduplicated subagent usage samples into totals and optional input/cache/output breakdown. */
export function summarizeSubagentUsage(
  samples: Iterable<SubagentUsageSample>,
  options?: { expectedCount?: number; authoritativeTotal?: number; authoritativeUnknown?: number }
): SubagentUsageSummary {
  let total = 0
  let unknown = 0
  let count = 0
  let finishedAt: number | undefined
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let inputCount = 0
  let outputCount = 0
  let cacheReadCount = 0
  let cacheCapped = false
  let completeCache = true
  let partialInput = 0
  let partialHit = 0
  let partialOutput = 0
  let partialCompleteCount = 0
  let partialMissing = 0
  let excludedTokens = 0
  for (const sample of samples) {
    count++
    const usage = sample.usage
    const tokens = usage.totalTokens ?? (usage.inputTokens !== undefined && usage.outputTokens !== undefined
      ? usage.inputTokens + usage.outputTokens : undefined)
    if (usage.unknown || tokens === undefined || !Number.isFinite(tokens)) unknown++
    // Unknown totals may still contain an observed lower bound; display that part without inventing zero usage.
    if (tokens !== undefined && Number.isFinite(tokens) && tokens >= 0) total += tokens
    const hasInput = typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0
    if (hasInput) {
      inputTokens += usage.inputTokens!
      inputCount++
    }
    const cached = usage.cacheReadTokens
    const cacheReported = typeof cached === 'number' && Number.isFinite(cached) && cached >= 0
    if (usage.inputTokens && !cacheReported) completeCache = false
    if (cacheReported) {
      if (hasInput) {
        const capped = Math.min(usage.inputTokens!, cached)
        cacheReadTokens += capped
        if (cached > usage.inputTokens!) cacheCapped = true
      } else {
        cacheReadTokens += cached
      }
      cacheReadCount++
    }
    if (typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0) {
      outputTokens += usage.outputTokens
      outputCount++
    }
    const childComplete = !usage.unknown && tokens !== undefined && Number.isFinite(tokens) && tokens >= 0
      && hasInput && typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0
      && (usage.inputTokens === 0 || cacheReported)
      && usage.inputTokens! + usage.outputTokens === tokens
    if (childComplete) {
      partialInput += usage.inputTokens!
      partialHit += cacheReported ? Math.min(usage.inputTokens!, cached) : 0
      partialOutput += usage.outputTokens!
      partialCompleteCount++
    } else {
      partialMissing++
      if (tokens !== undefined && Number.isFinite(tokens) && tokens >= 0) excludedTokens += tokens
    }
    if (sample.finishedAt && (finishedAt === undefined || sample.finishedAt > finishedAt)) finishedAt = sample.finishedAt
  }
  const effectiveCount = Math.max(count, options?.expectedCount ?? 0)
  const effectiveTotal = options?.authoritativeTotal ?? total
  const effectiveUnknown = options?.authoritativeUnknown ?? unknown
  const inputComplete = effectiveCount > 0 && inputCount === effectiveCount
  const outputComplete = effectiveCount > 0 && outputCount === effectiveCount
  const totalBasis: { tokens: number | null; label: string } = effectiveUnknown === 0
    ? { tokens: effectiveTotal, label: t('conversation.s2.usage.subagentUsage') }
    : effectiveTotal > 0
      ? { tokens: effectiveTotal, label: t('conversation.s2.usage.subagentKnownUsage') }
      : { tokens: null, label: t('conversation.s2.usage.subagentUsage') }

  const breakdown: UsageDetailBreakdownItem[] = []
  if (inputCount > 0 && (inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0)) {
    const shareOf: { tokens: number | null; label: string } = inputComplete
      ? totalBasis
      : { tokens: null, label: t('conversation.s2.usage.subagentUsage') }
    breakdown.push({
      label: t('conversation.s2.usage.inputLabel'),
      group: 'input',
      tokens: inputTokens,
      shareOf
    })
  }
  if (cacheReadCount > 0 && cacheReadTokens > 0) {
    const shareOf: { tokens: number | null; label: string } = inputComplete
      ? { tokens: inputTokens, label: t('conversation.s2.usage.subagentInput') }
      : { tokens: null, label: t('conversation.s2.usage.subagentInput') }
    breakdown.push({
      label: t('conversation.s2.usage.cacheHit'),
      group: 'cache',
      tokens: cacheReadTokens,
      child: inputCount > 0,
      shareOf,
      ...(cacheCapped ? { title: t('conversation.s2.usage.subagentCacheCappedNote') } : {})
    })
    if (inputComplete && inputTokens > cacheReadTokens) {
      breakdown.push({
        label: t('conversation.s2.usage.cacheMiss'),
        group: 'input',
        tokens: inputTokens - cacheReadTokens,
        child: inputCount > 0,
        shareOf: { tokens: inputTokens, label: t('conversation.s2.usage.subagentInput') },
        title: t('conversation.s2.usage.subagentCacheMissNote')
      })
    }
  }
  if (outputCount > 0 && (outputTokens > 0 || inputTokens > 0)) {
    const shareOf: { tokens: number | null; label: string } = outputComplete
      ? totalBasis
      : { tokens: null, label: t('conversation.s2.usage.subagentUsage') }
    breakdown.push({
      label: t('conversation.s2.usage.outputLabel'),
      group: 'output',
      tokens: outputTokens,
      shareOf
    })
  }
  const partialBreakdown = breakdown.length > 0 && (
    (inputCount > 0 && inputCount < effectiveCount) ||
    (outputCount > 0 && outputCount < effectiveCount)
  )
  const baseNote = getSubagentUsageNote()
  const title = partialBreakdown
    ? t('conversation.s2.usage.subagentPartialBreakdownNote', { base: baseNote })
    : baseNote
  const result: SubagentUsageSummary = { total, unknown, count, finishedAt, breakdown, partialBreakdown, title }
  if (!unknown && inputComplete && outputComplete && completeCache && inputTokens + outputTokens === total) {
    result.composition = { input: inputTokens, hit: cacheReadTokens }
  } else if (effectiveCount > 0) {
    result.partialComposition = {
      input: partialCompleteCount > 0 ? partialInput : 0,
      hit: partialCompleteCount > 0 ? partialHit : 0,
      output: partialCompleteCount > 0 ? partialOutput : 0,
      missing: partialMissing + Math.max(0, effectiveCount - count),
      excludedTokens
    }
  }
  return result
}

/** Snapshots can appear in both replay and live data; count each run only once, never as context occupancy. */
function subagentUsage(messages: ChatMessage[]): SubagentUsageSummary {
  const runs = new Map<string, NonNullable<ChatMessage['tools'][number]['subagent']>>()
  for (const message of messages) for (const tool of message.tools) {
    const run = tool.subagent
    if (run && (!runs.has(run.runId) || runs.get(run.runId)!.lastSeq < run.lastSeq)) runs.set(run.runId, run)
  }
  return summarizeSubagentUsage(runs.values())
}

/**
 * 一次用户提问 + 其后的全部 AI 输出 = 一个 turn
 *
 * 引擎一轮问答会拆成多条 assistant 消息（思考 / 执行命令 / 再思考 …），
 * 按用户消息切成组，才能给出"一问一答的总消耗"。
 */
export interface ChatTurn {
  /** 组内首条消息的 id，用作 React key */
  id: string
  messages: ChatMessage[]
  /** 该轮所有 assistant 消息的 token 累计 */
  tokens: number
  /** 该轮的明细行（口径同会话累计，供展开查看） */
  summary: UsageDetailRow[]
  /** 用户提问发起的时刻，用于展示「对话时间」 */
  askedAt: number
  /** 该轮最早的 assistant 开始时刻；缺失表示尚未开始 */
  startedAt?: number
  /** 该轮最晚的 assistant 结束时刻；缺失表示仍在进行中 */
  endedAt?: number
  /** 该轮实际使用的模型 id（取组内 assistant 消息的记名） */
  modelId?: string
}

function startsUserTurn(message: ChatMessage, admission?: ChatMessage): boolean {
  return message.role === 'user' && !message.collaborationOrigin && !isRootFollowupFor(message, admission)
}

export function groupIntoTurns(messages: ChatMessage[]): ChatTurn[] {
  const turns: ChatTurn[] = []

  for (const message of messages) {
    const current = turns.at(-1)
    if (!current || startsUserTurn(message, current.messages[0])) {
      turns.push({ id: message.id, messages: [message], tokens: 0, summary: [], askedAt: message.createdAt })
    } else current.messages.push(message)
  }

  // 组内逐条累计明细：明细行依赖全组求和，分组完成后才能算
  for (const turn of turns) {
    const total = sumUsage(turn.messages)
    turn.tokens = total.total
    turn.summary = total.summary

    // 任务耗时取该轮 assistant 的最早开始 ~ 最晚结束
    let earliest = Number.POSITIVE_INFINITY
    let latest = Number.NEGATIVE_INFINITY
    for (const message of turn.messages) {
      if (message.role !== 'assistant') continue
      if (
        message.startedAt &&
        (turn.startedAt === undefined || message.startedAt < turn.startedAt)
      ) {
        turn.startedAt = message.startedAt
      }
      if (message.endedAt && (turn.endedAt === undefined || message.endedAt > turn.endedAt)) {
        turn.endedAt = message.endedAt
      }
      // 组内换了模型时以最后一条为准：同一轮中途换模型是异常路径，
      // 展示「最终生效的那个」比展示旧的更贴近实际
      if (message.modelId) turn.modelId = message.modelId
      // 回放历史时只有 createdAt（引擎不存逐轮的起止点），
      // 用组内消息的时间跨度兜底，否则「任务耗时」在重启后全部消失
      if (message.createdAt) {
        if (message.createdAt < earliest) earliest = message.createdAt
        if (message.createdAt > latest) latest = message.createdAt
      }
    }
    if (turn.startedAt === undefined && earliest !== Number.POSITIVE_INFINITY) {
      turn.startedAt = earliest
    }
    if (turn.endedAt === undefined && latest !== Number.NEGATIVE_INFINITY) {
      turn.endedAt = latest
    }
    // 跨度不足 1s（或只剩起点）时不算耗时，避免显示成 0s 的噪声
    if (
      turn.startedAt !== undefined &&
      turn.endedAt !== undefined &&
      turn.endedAt <= turn.startedAt
    ) {
      turn.startedAt = undefined
      turn.endedAt = undefined
    }
  }

  return turns
}

/**
 * 把 token 数格式化成带 k / M 单位的紧凑形式。
 * 千分位在大数下会糊成一片（372,825 要数位才知道量级），
 * 用 372.8k / 1.2M 一眼就能比较。
 * 保留 1 位小数，但整数时省掉 .0（45k 而不是 45.0k）。
 */
export function formatTokens(value: number): string {
  const abs = Math.abs(value)
  const trim = (n: number): string => {
    const s = n.toFixed(1)
    return s.endsWith('.0') ? s.slice(0, -2) : s
  }
  if (abs >= 1_000_000) return `${trim(value / 1_000_000)}M`
  if (abs >= 1_000) return `${trim(value / 1_000)}k`
  return String(value)
}

/** 把毫秒格式化成紧凑的中文运行时间；无效值返回 null。 */
export const MIN_VISIBLE_USAGE_DURATION_MS = 30 * 60_000

export function formatDuration(startedAt?: number, endedAt?: number): string | null {
  if (!startedAt || !endedAt || endedAt < startedAt) return null
  return formatElapsedDuration(endedAt - startedAt)
}

/** Runtime is intentionally omitted for short sessions to keep the compact row quiet. */
export function formatVisibleDuration(startedAt?: number, endedAt?: number): string | null {
  if (!startedAt || !endedAt || endedAt < startedAt) return null
  return formatVisibleElapsedDuration(endedAt - startedAt)
}

/** Runtime is intentionally omitted for short sessions to keep the compact row quiet. */
export function formatVisibleElapsedDuration(ms?: number): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms <= MIN_VISIBLE_USAGE_DURATION_MS) return null
  return formatElapsedDuration(ms)
}

/**
 * Aggregate execution time has no single start/end pair. Keep the compact
 * clock readable as the duration grows: 秒、分秒、时分秒，再到天时分秒。
 */
export function formatElapsedDuration(ms?: number): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return null
  if (ms < 1000) return t('conversation.s2.usage.durationUnderOneSec')
  const totalSeconds = Math.round(ms / 1000)
  const pad = (value: number): string => String(value).padStart(2, '0')
  if (totalSeconds < 60) return t('conversation.s2.usage.durationSeconds', { seconds: totalSeconds })
  const seconds = totalSeconds % 60
  const totalMinutes = Math.floor(totalSeconds / 60)
  if (totalMinutes < 60) return t('conversation.s2.usage.durationMinutesSeconds', { minutes: pad(totalMinutes), seconds: pad(seconds) })
  const minutes = totalMinutes % 60
  const totalHours = Math.floor(totalMinutes / 60)
  if (totalHours < 24) return t('conversation.s2.usage.durationHoursMinutesSeconds', { hours: pad(totalHours), minutes: pad(minutes), seconds: pad(seconds) })
  const hours = totalHours % 24
  const days = Math.floor(totalHours / 24)
  return t('conversation.s2.usage.durationDaysHoursMinutesSeconds', { days, hours: pad(hours), minutes: pad(minutes), seconds: pad(seconds) })
}

/** 把毫秒格式化成「2026-09-26 14:05:33」这类本地时间戳；无效值返回 null */
export function formatTimestamp(at?: number): string | null {
  if (!at || at <= 0) return null
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return null
  const p = (n: number): string => String(n).padStart(2, '0')
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  )
}
