import type { EngineTodo } from '@shared/ipc'
import type { ChatMessage } from '@renderer/core/engine/useChat'

export interface SessionTurnTodoFrame {
  todos: EngineTodo[]
  runId?: string
  turnId?: string
}

export interface SessionTurnTodoLedgerSnapshot {
  owners: ReadonlyMap<string, string>
  latest: EngineTodo[]
  plans?: ReadonlyMap<string, EngineTodo[]>
}

interface TodoGroup {
  id: string
  identity?: string
  owners?: readonly string[]
  messages?: readonly ChatMessage[]
}

const PLAN_TOOLS = new Set(['plan_update', 'todo_create', 'todo_update', 'todo_delete'])

/** The whole table remains the source of truth. Each task keeps its originating
 * turn; a later turn may add a separate card without stealing the old plan. */
export class SessionTurnTodoLedger {
  private owners = new Map<string, string>()
  private latest: EngineTodo[] = []
  // Snapshots of the session table. Older history is derived from the visible
  // messages, so paging, rollback and forks never need a second persistent store.
  private plans = new Map<string, EngineTodo[]>()

  update(frame: SessionTurnTodoFrame, fallbackOwner?: string, toolOwner?: string): void {
    const previousIds = new Set(this.latest.map(todo => todo.id))
    const explicit = frame.turnId ? `conversation:${frame.turnId}` : frame.runId ? `run:${frame.runId}` : undefined
    const owner = explicit ?? toolOwner ?? fallbackOwner
    this.latest = frame.todos
    if (!owner) return
    for (const todo of frame.todos) {
      // The engine re-sends the whole session table at each turn start. Only
      // genuinely new ids may claim this frame's turn; an older id seen before
      // (even without recorded origin) predates it and must not be stolen.
      if (!previousIds.has(todo.id) && !this.owners.has(todo.id)) this.owners.set(todo.id, owner)
    }
    this.remember(owner)
  }

  private remember(current?: string): void {
    // Each frame is a replacement, not a delta. Keep the last known version
    // of absent turns, but respect an explicit clear in the updating turn.
    const seen = new Set<string>()
    for (const todo of this.latest) {
      const owner = this.owners.get(todo.id)
      if (!owner) continue
      if (!seen.has(owner)) {
        this.plans.set(owner, [])
        seen.add(owner)
      }
      this.plans.get(owner)!.push(todo)
    }
    if (current && !seen.has(current) && this.plans.has(current)) this.plans.set(current, [])
  }

  /** Recovery replays the whole session table without per-item frames. Only
   * creation receipts prove an origin; a later plan touch must not steal it. */
  attribute(origins: ReadonlyMap<string, string>): void {
    for (const todo of this.latest) {
      const owner = origins.get(todo.id)
      if (owner && !this.owners.has(todo.id)) this.owners.set(todo.id, owner)
    }
    this.remember()
  }

  reset(): void { this.owners.clear(); this.plans.clear(); this.latest = [] }

  snapshot(): SessionTurnTodoLedgerSnapshot {
    return { owners: new Map(this.owners), latest: [...this.latest], plans: new Map(this.plans) }
  }

  restore(state: SessionTurnTodoLedgerSnapshot): void {
    this.owners = new Map(state.owners)
    this.latest = [...state.latest]
    this.plans = new Map(state.plans)
    if (!state.plans) this.remember()
  }

  assign(groups: readonly TodoGroup[]): Map<string, EngineTodo[]> {
    const result = new Map<string, EngineTodo[]>()
    const byOwner = new Map<string, string>()
    const receipts = new Map<string, EngineTodo[]>()
    const origins = new Map<string, string>()
    for (const group of groups) {
      for (const key of [group.id, group.identity, ...(group.owners ?? [])]) {
        if (key && !byOwner.has(key)) byOwner.set(key, group.id)
      }
      // Includes turns loaded later by viewport paging, not just the initial snapshot.
      const plan = group.messages && lastSavedPlan(group.messages)
      if (!plan) continue
      for (const item of plan) if (!origins.has(item.id)) origins.set(item.id, group.id)
      receipts.set(group.id, plan)
    }
    const unowned: EngineTodo[] = []
    for (const todo of this.latest) {
      if (this.owners.has(todo.id)) continue
      const group = origins.get(todo.id)
      if (!group) { unowned.push(todo); continue }
      const todos = result.get(group) ?? []
      todos.push(todo)
      result.set(group, todos)
    }
    for (const [owner, plan] of this.plans) {
      const group = byOwner.get(owner)
      if (!group) continue
      receipts.delete(group)
      if (!plan.length) continue
      const prior = result.get(group)
      result.set(group, prior ? [...prior, ...plan] : plan)
    }
    for (const [group, plan] of receipts) {
      if (result.has(group)) continue
      const own = plan.filter(item => {
        const owner = this.owners.get(item.id)
        return (owner ? byOwner.get(owner) : origins.get(item.id)) === group
      })
      if (own.length) result.set(group, own)
    }
    // A legacy snapshot with no origin is kept visible rather than assigned to
    // an arbitrary last turn. Known cards are never duplicated at the tail.
    if (unowned.length && !result.size) result.set('', unowned)
    return result
  }
}

// Tool rows are immutable. Avoid parsing historical JSON again on every streamed token.
const savedPlans = new WeakMap<ChatMessage['tools'][number], EngineTodo[] | null>()

function savedPlan(tool: ChatMessage['tools'][number]): EngineTodo[] | undefined {
  const cached = savedPlans.get(tool)
  if (cached !== undefined) return cached ?? undefined
  const parsed = parseSavedPlan(tool.result)
  savedPlans.set(tool, parsed ?? null)
  return parsed
}

function parseSavedPlan(result: string): EngineTodo[] | undefined {
  if (!result) return
  let plan: unknown
  try { plan = JSON.parse(result)?.plan } catch { return }
  if (!Array.isArray(plan) || plan.length > 100) return
  const todos: EngineTodo[] = []
  const ids = new Set<string>()
  for (const row of plan) {
    if (!row || typeof row.id !== 'string' || !row.id || ids.has(row.id) ||
      typeof row.step !== 'string' || !row.step.trim()) return
    const status = row.status === 'completed' ? 'done' : row.status
    if (!['pending', 'in_progress', 'done', 'cancelled'].includes(status)) return
    ids.add(row.id)
    todos.push({ id: row.id, title: row.step, status, priority: 'medium',
      kind: row.kind === 'goal' || row.kind === 'step' ? row.kind : undefined,
      parentId: typeof row.parentId === 'string' ? row.parentId : undefined,
      progressText: typeof row.progressText === 'string' ? row.progressText : undefined,
      resultText: typeof row.resultText === 'string' ? row.resultText : undefined })
  }
  return todos
}

function lastSavedPlan(messages: readonly ChatMessage[]): EngineTodo[] | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role !== 'assistant') continue
    const receipt = message.tools.findLast(tool => tool.name === 'plan_update' && tool.state === 'done')
    // A clear, damaged or deferred final receipt is not evidence for an older revision.
    if (receipt) return savedPlan(receipt)
  }
  return undefined
}

/** Per-item creation evidence for recovery: the first successful receipt that
 * introduces an id owns it. plan_update returns the whole plan, so later
 * updates mention old ids without creating them; todo_create names its id. */
export function sessionTodoOrigins(messages: readonly ChatMessage[]): Map<string, string> {
  const origins = new Map<string, string>()
  const claim = (id: unknown, owner: string): void => {
    if (typeof id === 'string' && id && !origins.has(id)) origins.set(id, owner)
  }
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    const owner = message.conversationId ? `conversation:${message.conversationId}` : message.runId ? `run:${message.runId}` : undefined
    if (!owner) continue
    for (const tool of message.tools) {
      if (tool.state !== 'done') continue
      if (tool.name === 'plan_update') {
        let plan: unknown = savedPlan(tool)
        if (!Array.isArray(plan)) {
          try { plan = (JSON.parse(tool.args) as { plan?: unknown }).plan } catch { plan = undefined }
        }
        if (Array.isArray(plan)) for (const item of plan) claim((item as { id?: unknown } | null)?.id, owner)
      } else if (tool.name === 'todo_create') {
        claim(/\[([^\]]+)\]/.exec(tool.result)?.[1], owner)
      }
    }
  }
  return origins
}

/** Old servers omit turn identity from todo frames. Only successful plan tools
 * are evidence: a failed or merely requested plan cannot claim ownership. */
export function sessionTodoToolOwners(messages: readonly ChatMessage[]): Map<string, string> {
  const owners = new Map<string, string>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const tool of message.tools) {
      if (!PLAN_TOOLS.has(tool.name) || tool.state !== 'done') continue
      if (message.conversationId) owners.set(tool.id, `conversation:${message.conversationId}`)
      else if (message.runId) owners.set(tool.id, `run:${message.runId}`)
    }
  }
  return owners
}
