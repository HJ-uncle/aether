import type { Message } from '../../core/agent-context/types.js'

/** Count complete invocations, not raw rows: parallel calls may finish out of order. */
export const PROCESS_PAGE_SIZE = 50
export class InvalidProcessPage extends Error {}
export type ProcessPage = 'summary' | number
export interface ProcessWindow {
  total: number
  start: number
  end: number
  pageSize: number
  assistantId: string
  startedAt?: number
}

type ProcessRow = { messageId: string; turn?: string } & (
  | { kind: 'user' }
  | { kind: 'result'; call: string; planCandidate: boolean }
  | { kind: 'assistant'; call?: string; plan: boolean; owner: string; id: string; createdAt?: number; usage?: Message['usage'] }
)

/** A result still has to match a plan_update call in this turn. Legacy results
 * can omit their tool name, but a conflicting name or a failed write never qualifies. */
export function isPlanReceiptCandidate(row: Message): boolean {
  const meta = row.metadata
  return row.role === 'tool' && !!row.toolCallId && !meta?.error && !meta?.notExecuted && !meta?.interrupted &&
    (!row.toolName || row.toolName === 'plan_update') && (!meta?.toolName || meta.toolName === 'plan_update') &&
    (meta?.success === true || meta?.status === 'succeeded') && meta.success !== false &&
    (meta.status == null || meta.status === 'succeeded')
}

/** Only the identifiers and counters used to prove a safe cut. Never retain tool payloads. */
export function processRow(row: Message & { conversationId?: string }): ProcessRow | undefined {
  if (typeof row.id !== 'string' || !row.id) return
  const identity = { messageId: row.id, turn: row.conversationId ?? row.metadata?.turnId }
  if (row.role === 'user') return { kind: 'user', ...identity }
  if (row.role === 'tool' && typeof row.toolCallId === 'string' && row.toolCallId && !row.metadata?.subagent)
    return { kind: 'result', ...identity, call: row.toolCallId, planCandidate: isPlanReceiptCandidate(row) }
  if (row.role !== 'assistant') return
  const { metadata, toolCall } = row
  if (metadata?.executionContinuation || metadata?.outputContinuation ||
    (metadata?.assistantSegmentId != null && typeof metadata.assistantSegmentId !== 'string')) return
  if (!toolCall && !metadata?.finalResult && !(typeof row.content === 'string' && row.content.trim())) return
  // Never hide intermediate text, standalone agent cards, media or interactive requests.
  if (toolCall && (typeof toolCall.id !== 'string' || !toolCall.id || typeof toolCall.name !== 'string' || !toolCall.name || row.content !== '' || metadata?.finalResult ||
    /^(?:subagent|ask_user|generate_|transcribe_)/.test(toolCall.name))) return
  return { kind: 'assistant', ...identity, id: metadata?.assistantSegmentId || row.id, call: toolCall?.id, plan: toolCall?.name === 'plan_update',
    owner: JSON.stringify([row.conversationId ?? metadata?.turnId, metadata?.runId ?? metadata?.rootRunId,
      metadata?.attemptId ?? metadata?.rootAttemptId, metadata?.assistantSegmentId]),
    createdAt: row.createdAt, usage: row.usage }
}

export interface ProcessIndex {
  steps: Int32Array
  total: number
  usage?: Record<string, number>
  assistantId: string
  startedAt?: number
}

/** Be conservative about retries, grouped admissions, dangling results and ambiguous history. */
export function indexProcess(rows: readonly (ProcessRow | undefined)[]): ProcessIndex | undefined {
  if (rows.length <= 2 * PROCESS_PAGE_SIZE + 2 || rows[0]?.kind !== 'user') return
  const first = rows[1], answer = rows.at(-1)
  if (first?.kind !== 'assistant' || answer?.kind !== 'assistant' || answer.call) return
  const calls = new Map<string, number>(), finished = new Set<string>()
  let planCall = -1, planResult = -1
  const identities = new Set([rows[0].messageId])
  const steps = new Int32Array(rows.length).fill(-1)
  let usage: Record<string, number> | undefined
  for (let index = 1; index < rows.length; index++) {
    const row = rows[index]
    if (!row || identities.has(row.messageId) || row.turn && answer.turn && row.turn !== answer.turn) return
    identities.add(row.messageId)
    if (row.kind === 'result') {
      const callIndex = calls.get(row.call)
      if (callIndex === undefined || finished.has(row.call)) return
      steps[index] = steps[callIndex]
      const call = rows[callIndex]
      if (row.planCandidate && call?.kind === 'assistant' && call.plan) {
        planCall = callIndex
        planResult = index
      }
      finished.add(row.call)
      continue
    }
    if (row.kind !== 'assistant' || row.owner !== answer.owner) return
    if (row !== answer) {
      if (!row.call || calls.has(row.call)) return
      steps[index] = calls.size
      calls.set(row.call, index)
    }
    // History stores per-iteration deltas. Only the final row on a windowed page
    // owns the aggregate, otherwise changing the visible steps changes billing.
    if (row.usage) {
      usage ??= Object.create(null) as Record<string, number>
      if ((row.usage.currentPromptTokens !== undefined || row.usage.promptTokens !== undefined) && row.usage.contextWindow === undefined) delete usage.contextWindow
      if (row.usage.currentPromptTokens === undefined && Number.isFinite(row.usage.promptTokens))
        usage.currentPromptTokens = row.usage.promptTokens
      for (const [key, value] of Object.entries(row.usage)) {
        if (typeof value !== 'number' || !Number.isFinite(value)) continue
        usage[key] = ['currentPromptTokens', 'contextWindow', 'requestInputTokenEstimate'].includes(key)
          ? value : (usage[key] ?? 0) + value
      }
    }
  }
  if (calls.size !== finished.size || calls.size <= PROCESS_PAGE_SIZE) return
  // Pin just the last successful pair on every page, including summary. Keep its
  // original ordinal in the counts so navigation and aggregate usage are unchanged.
  if (planResult >= 0) steps[planCall] = steps[planResult] = -1
  return { steps, total: calls.size, usage, assistantId: first.id, startedAt: first.createdAt }
}

export function processWindow(index: ProcessIndex, page: ProcessPage): ProcessWindow {
  const { total, assistantId, startedAt } = index
  const end = page === 'summary' ? total : total - page * PROCESS_PAGE_SIZE
  if (end <= 0 || end > total || !Number.isSafeInteger(end)) throw new InvalidProcessPage()
  const start = page === 'summary' ? total : Math.max(0, end - PROCESS_PAGE_SIZE)
  return { total, start, end, pageSize: PROCESS_PAGE_SIZE, assistantId, startedAt }
}

export function includeProcessRow(step: number, window: ProcessWindow): boolean {
  return step < 0 || (step >= window.start && step < window.end)
}

export function stampProcess(rows: Message[], index: ProcessIndex, window: ProcessWindow): void {
  const answer = rows.at(-1)!
  for (const row of rows) if (row !== answer && row.role === 'assistant') delete row.usage
  if (index.usage) answer.usage = { ...answer.usage, ...index.usage }
  Object.assign(answer, { processWindow: window })
}

/** SQLite has already materialized the page. JSONL applies the same plan before reading bodies. */
export function windowProcessMessages(messages: Message[], loadedTurnIds: string[], page: ProcessPage): Message[] {
  const owners = new Set(loadedTurnIds)
  const result: Message[] = []
  let start = 0
  for (let end = 1; end <= messages.length; end++) {
    if (end < messages.length && !(messages[end].role === 'user' && owners.has(messages[end].id!))) continue
    const rows = messages.slice(start, end)
    const index = rows.length > 2 * PROCESS_PAGE_SIZE + 2 ? indexProcess(rows.map(processRow)) : undefined
    if (index) {
      const window = processWindow(index, page)
      const visible = rows.filter((_, i) => includeProcessRow(index.steps[i], window)).map(row => ({ ...row }))
      stampProcess(visible, index, window)
      result.push(...visible)
    } else {
      for (const row of rows) result.push(row)
    }
    start = end
  }
  return result
}
