import type { ChatMessage } from '@renderer/core/engine/useChat'
import { t } from '@renderer/core/i18n'
import type { SubagentRun } from '@shared/subagent'
import { asUsageFrame, BILLING_KEYS, getSubagentUsageNote, hasCompleteUsageDetails, hasUsageDenominatorGap, summarizeSubagentUsage, sumUsage, type SubagentUsageSample, type UsageDetailRow, type UsageTotal } from './usage'

export interface SessionSubagentUsage {
  totalTokens: number
  count: number
  unknown: number
  finishedAt?: number
}

export interface SessionUsageAnchor {
  publishedChildren?: import('@shared/published-child').PublishedChildUsage
  parent?: Record<string, number>
  children?: SessionSubagentUsage
  visible: UsageTotal
  visibleParent: Record<string, number>
  alignedChildren?: ReadonlyMap<string, ChildUsageSnapshot>
  /** Only confirmed post-snapshot turns can introduce new IDs while history is incomplete. */
  newChildTurns?: ReadonlySet<string>
}

interface ChildUsageSnapshot extends SubagentUsageSample {
  parentTurnId: string
  totalTokens: number
  unknown: boolean
  lastSeq: number
}

/** Recreate this anchor whenever the same source/session receives a new authoritative snapshot or archive window. */
export function createSessionUsageAnchor(
  messages: ChatMessage[],
  parent?: Record<string, number>,
  children?: SessionSubagentUsage,
  alignedChildRuns?: readonly SubagentRun[],
  publishedChildren?: import('@shared/published-child').PublishedChildUsage
): SessionUsageAnchor | null {
  const parentUsage = billingUsage(parent)
  const authoritativeChildren = publishedChildren?.scalar ?? children
  const childUsage = authoritativeChildren && {
    totalTokens: nonnegative(authoritativeChildren.totalTokens),
    count: Math.floor(nonnegative(authoritativeChildren.count)),
    unknown: Math.floor(nonnegative(authoritativeChildren.unknown)),
    ...(authoritativeChildren.finishedAt !== undefined && Number.isFinite(authoritativeChildren.finishedAt)
      ? { finishedAt: authoritativeChildren.finishedAt } : {})
  }
  if (!parentUsage && !childUsage) return null
  const visible = sumUsage(messages)
  // Live stores can be newer than the snapshot cursor, while old history can
  // be older than authoritative child billing. Pair the baseline with the
  // server's exact run selection instead of either independently sampled view.
  // A zero-run scalar is the only legacy snapshot with provably empty coverage.
  const coveredRuns = alignedChildRuns ?? (childUsage?.count === 0 && childUsage.totalTokens === 0 && childUsage.unknown === 0 ? [] : undefined)
  const alignedChildren = publishedChildren || coveredRuns === undefined ? undefined : childSnapshots(coveredRuns)
  // Initial display can return [] even when the scalar already includes historical runs.
  const partial = alignedChildren && childUsage && alignedChildren.size < childUsage.count
  return {
    ...(publishedChildren ? { publishedChildren } : {}),
    ...(parentUsage ? { parent: parentUsage } : {}),
    ...(childUsage ? { children: childUsage } : {}),
    visible,
    visibleParent: visibleParentUsage(messages),
    ...(alignedChildren === undefined ? {} : { alignedChildren }),
    ...(partial ? { newChildTurns: new Set<string>() } : {})
  }
}

/** The authority already contains the anchor's visible calls; only later observed growth can be added. */
export function sessionUsageTotal(messages: ChatMessage[], anchor?: SessionUsageAnchor | null): UsageTotal {
  if (!anchor) return sumUsage(messages)
  const visible = sumUsage(messages)
  const currentParent = visibleParentUsage(messages)
  const parentUsage = anchor.parent ? { ...anchor.parent } : currentParent
  if (anchor.parent) {
    for (const key of BILLING_KEYS) {
      // Missing counters must stay missing: a fabricated zero input would erase observed cache usage.
      if (anchor.parent[key] === undefined && currentParent[key] === undefined &&
        anchor.visibleParent[key] === undefined) continue
      parentUsage[key] = (anchor.parent[key] ?? 0) + Math.max(0,
        (currentParent[key] ?? 0) - (anchor.visibleParent[key] ?? 0))
    }
  }
  // Reuse the ordinary parent billing breakdown instead of maintaining a second
  // set of summary labels or treating context snapshots as consumption.
  const parent = sumUsage(anchor.parent ? [{
    id: 'session-usage-parent', role: 'assistant', content: '', thinking: '',
    tools: [], items: [], status: 'done', createdAt: 0, usage: parentUsage
  }] : messages.map(message => ({ ...message, tools: [], usage: billingUsage(message.usage) })))
  const aligned = !anchor.publishedChildren && anchor.children && anchor.alignedChildren
    ? mergeChildUsage(messages, anchor.children, anchor.alignedChildren, anchor.newChildTurns)
    : undefined
  const children = anchor.publishedChildren?.scalar ?? aligned?.usage ?? anchor.children ??
    { totalTokens: visible.subagentTotal, count: childCount(messages), unknown: visible.unknownSubagents }
  const summary: UsageDetailRow[] = parent.summary.map(row => {
    if (!anchor.parent || !row.child) return row
    const side = row.group === 'output' ? 'output' : 'input'
    if (!hasUsageDenominatorGap(anchor.visible, side) && !hasUsageDenominatorGap(visible, side)) return row
    // Flattening the authority into one synthetic frame must not turn missing
    // per-call counters into a verified denominator. This limits the detail's
    // percentage only; it does not invalidate the authoritative billing total.
    const gap = t('conversation.s2.usage.loadedDenominatorGap', {
      side: side === 'input' ? t('conversation.s2.usage.sideInput') : t('conversation.s2.usage.sideOutput')
    })
    return { ...row, shareOf: null, title: row.title ? `${row.title} ${gap}` : gap }
  })
  if (children.count > 0 || children.totalTokens > 0 || children.unknown > 0) {
    if (!hasCompleteUsageDetails(parent) || parentUsage.promptTokens === undefined || parentUsage.completionTokens === undefined ||
      (parentUsage.promptTokens + parentUsage.completionTokens) !== parent.parentTotal) {
      summary.unshift({ kind: 'parent_subtotal', label: t('conversation.s2.usage.parentSelf'), group: 'input', tokens: parent.parentTotal, subtotal: true,
        title: t('conversation.s2.usage.parentSubtotalTitle') })
    }
    const visibleSubagent = !anchor.publishedChildren && !anchor.children
      ? visible.summary.find(row => row.kind === 'subagent_summary' || (!row.kind && row.label === t('conversation.s2.usage.subagentKnown')))
      : undefined
    const alignedSubagent = aligned?.details
      ? summarizeSubagentUsage(
        aligned.details.values(),
        {
          expectedCount: children.count,
          authoritativeTotal: children.totalTokens,
          authoritativeUnknown: children.unknown
        }
      )
      : undefined
    const subagentTitle = alignedSubagent?.title ?? visibleSubagent?.title ?? getSubagentUsageNote()
    const subagentBreakdown = alignedSubagent?.breakdown.length
      ? alignedSubagent.breakdown
      : visibleSubagent?.breakdown?.length
        ? visibleSubagent.breakdown
        : undefined
    summary.push({
      kind: 'subagent_summary',
      label: t('conversation.s2.usage.subagentKnown'),
      group: 'subagent',
      tokens: children.totalTokens,
      title: subagentTitle,
      ...(subagentBreakdown ? { breakdown: subagentBreakdown } : {})
    })
    if (children.unknown > 0) {
      summary.push({ kind: 'subagent_unknown', label: t('conversation.s2.usage.subagentMissingCount', { count: children.unknown }), group: 'subagent', tokens: 0, unknown: true })
    }
  }
  const startedAt = earliest(anchor.visible.startedAt, visible.startedAt)
  const endedAt = latest(anchor.visible.endedAt, visible.endedAt, anchor.publishedChildren?.scalar.finishedAt ?? anchor.children?.finishedAt)
  return {
    total: parent.parentTotal + children.totalTokens,
    parentTotal: parent.parentTotal,
    subagentTotal: children.totalTokens,
    unknownSubagents: children.unknown,
    input: parent.input,
    output: parent.output,
    rounds: visible.rounds,
    summary,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {})
  }
}

function billingUsage(raw: unknown): Record<string, number> | null {
  const frame = asUsageFrame(raw)
  if (!frame) return null
  const usage: Record<string, number> = {}
  const values = frame as Record<string, number>
  for (const key of BILLING_KEYS) {
    if (values[key] !== undefined && values[key] >= 0) usage[key] = values[key]
  }
  if (!Object.keys(usage).length) return null
  usage.totalTokens ??= (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0)
  return usage
}

function visibleParentUsage(messages: ChatMessage[]): Record<string, number> {
  const usage: Record<string, number> = {}
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    const frame = billingUsage(message.usage)
    if (!frame) continue
    for (const [key, value] of Object.entries(frame)) usage[key] = (usage[key] ?? 0) + value
  }
  return usage
}

function childCount(messages: ChatMessage[]): number {
  const runs = new Set<string>()
  for (const message of messages) for (const tool of message.tools) {
    if (tool.subagent) runs.add(tool.subagent.runId)
  }
  return runs.size
}

function childSnapshots(runs: Iterable<SubagentRun>): Map<string, ChildUsageSnapshot> {
  const snapshots = new Map<string, ChildUsageSnapshot>()
  for (const run of runs) {
    const previous = snapshots.get(run.runId)
    if (previous && previous.lastSeq >= run.lastSeq) continue
    const usage = run.usage
    const tokens = usage.totalTokens ?? (usage.inputTokens !== undefined && usage.outputTokens !== undefined
      ? usage.inputTokens + usage.outputTokens : undefined)
    snapshots.set(run.runId, {
      parentTurnId: run.parentConversationId,
      totalTokens: tokens === undefined ? 0 : nonnegative(tokens),
      unknown: usage.unknown === true || tokens === undefined || !Number.isFinite(tokens),
      lastSeq: run.lastSeq,
      usage,
      ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {})
    })
  }
  return snapshots
}

function mergeChildUsage(
  messages: ChatMessage[],
  scalar: SessionSubagentUsage,
  baseline: ReadonlyMap<string, ChildUsageSnapshot>,
  newTurns?: ReadonlySet<string>
): { usage: SessionSubagentUsage; details?: ReadonlyMap<string, ChildUsageSnapshot> } {
  const details = new Map(baseline)
  const current = childSnapshots(messages.flatMap(message => message.tools.flatMap(tool => tool.subagent ? [tool.subagent] : [])))
  let { totalTokens, count, unknown } = scalar
  for (const [runId, observed] of current) {
    const previous = baseline.get(runId)
    // Old archive rows cannot roll an authoritative run back to unknown or
    // make already billed usage appear as new consumption.
    if (previous && observed.lastSeq < previous.lastSeq) continue
    if (!previous || observed.lastSeq > previous.lastSeq || observed.totalTokens > previous.totalTokens) {
      details.set(runId, observed)
    }
    // A late historical card supplies detail, not another charge. New turns are
    // identified by the send acknowledgement, never by arrival order or time.
    if (!previous && newTurns && !newTurns.has(observed.parentTurnId)) continue
    totalTokens += Math.max(0, observed.totalTokens - (previous?.totalTokens ?? 0))
    if (!previous) count++
    unknown += Number(observed.unknown) - Number(previous?.unknown ?? false)
  }
  const usage = { totalTokens, count, unknown: Math.max(0, unknown) }
  if (newTurns && details.size >= count) {
    // Once all IDs are present the aggregate can advance, but stale history
    // must not lower the snapshot or supply percentages for a different total.
    if (details.size > count) return { usage }
    let observedTotal = 0, observedUnknown = 0
    for (const item of details.values()) {
      observedTotal += item.totalTokens
      observedUnknown += Number(item.unknown)
    }
    if (observedTotal < totalTokens || observedUnknown > usage.unknown) return { usage }
    usage.totalTokens = observedTotal
    usage.unknown = observedUnknown
  }
  return { usage, details }
}

function nonnegative(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0
}

function earliest(...values: Array<number | undefined>): number | undefined {
  const observed = values.filter((value): value is number => value !== undefined)
  return observed.length ? Math.min(...observed) : undefined
}

function latest(...values: Array<number | undefined>): number | undefined {
  const observed = values.filter((value): value is number => value !== undefined)
  return observed.length ? Math.max(...observed) : undefined
}
