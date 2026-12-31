import type { ConversationAutomationTrigger, ConversationDisplayOptions, ConversationDisplayTurn, ConversationDisplayTurnOrigin, Message } from '../../core/agent-context/types.js'

export class DisplayHistoryAnchorNotFoundError extends Error {
  constructor() { super('请求的对话已删除，请刷新会话导航') }
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const identity = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 8192
export type DisplayOptions = ConversationDisplayOptions & { groupSteers?: boolean; deferBodies?: boolean; processPage?: import('./process-window.js').ProcessPage }

function validSteer(metadata: Record<string, unknown>): boolean {
  const { clientMessageId, steerSource, senderParticipantId, recipientParticipantId, rootRunId } = metadata
  if (!identity(clientMessageId) || !clientMessageId.trim() || metadata.collaborationDelivery !== undefined
    || (recipientParticipantId !== undefined && recipientParticipantId !== `root:${rootRunId}`)) return false
  if (steerSource === 'subagent_send') return identity(senderParticipantId) && /^child:[^\s:]+$/.test(senderParticipantId)
  return (steerSource === undefined || steerSource === 'user') && senderParticipantId === undefined
}

export interface DisplayUserIdentity {
  steer?: boolean
  rootUserMessageId?: string | null
  id: string
  rootRunId?: string
  turnId?: string
  conversationId?: string
  hasDelivery: boolean
  followup?: { rootRunId: string; recipientInvocationRunId: string }
}

/** Keep only small presentation identities during JSONL's index pass, never the message body. */
export function displayUserIdentity(message: Pick<Message, 'id' | 'metadata'> & { conversationId?: unknown }): DisplayUserIdentity {
  if (!message.id) throw new Error('Display history user message has no identity')
  const metadata = record(message.metadata) ? message.metadata : {}, delivery = metadata.collaborationDelivery
  return { id: message.id, hasDelivery: delivery !== undefined,
    ...(metadata.steer === true ? { steer: validSteer(metadata) } : {}),
    ...(metadata.rootUserMessageId !== undefined ? { rootUserMessageId: identity(metadata.rootUserMessageId) ? metadata.rootUserMessageId : null } : {}),
    ...(identity(metadata.rootRunId) && (metadata.runId === undefined || metadata.runId === metadata.rootRunId)
      ? { rootRunId: metadata.rootRunId } : {}),
    ...(identity(metadata.turnId) ? { turnId: metadata.turnId } : {}),
    ...(identity(message.conversationId) ? { conversationId: message.conversationId } : {}),
    ...(record(delivery) && delivery.version === 1 && delivery.source === 'user-controller'
      && identity(delivery.messageId) && identity(delivery.rootRunId) && identity(delivery.recipientInvocationRunId)
      ? { followup: { rootRunId: delivery.rootRunId, recipientInvocationRunId: delivery.recipientInvocationRunId } } : {}) }
}

/** Presentation only: metadata never grants execution authority. Unmatched or ambiguous users remain visible turns. */
export function displayUserTurnIds(users: readonly DisplayUserIdentity[], groupRootFollowups = false, groupSteers = false): Map<string, string> {
  if (new Set(users.map(user => user.id)).size !== users.length) throw new Error('Display history contains duplicate user message identities')
  const groups = new Map(users.map(user => [user.id, user.id]))
  if (!groupRootFollowups) return groups
  const key = (user: DisplayUserIdentity) => JSON.stringify([user.rootRunId, user.turnId])
  const anchors = new Map<string, { id: string; index: number } | null>()
  users.forEach((user, index) => {
    if (user.hasDelivery || !user.rootRunId || !user.turnId || user.conversationId !== user.turnId) return
    if (groupSteers && (user.steer !== undefined || (user.rootUserMessageId !== undefined && user.rootUserMessageId !== user.id))) return
    const binding = key(user)
    anchors.set(binding, anchors.has(binding) ? null : { id: user.id, index })
  })
  let currentAnchor: { id: string; index: number } | undefined
  users.forEach((user, index) => {
    const anchor = anchors.get(key(user))
    const continuation = groupSteers && user.steer !== undefined
      ? user.steer && (user.rootUserMessageId === undefined || user.rootUserMessageId === anchor?.id)
      : user.followup && user.followup.rootRunId === user.rootRunId
    if (continuation && user.turnId && user.conversationId === user.turnId
      && anchor && anchor === currentAnchor && anchor.index < index) {
      groups.set(user.id, anchor.id)
      return
    }
    // Every independent user starts a new physical segment. Never jump backwards across that boundary.
    currentAnchor = !user.hasDelivery && anchor?.id === user.id ? anchor : undefined
  })
  return groups
}

export function selectDisplayTurnIds(ids: string[], options: DisplayOptions = {}, userTurns?: ReadonlyMap<string, string>): string[] {
  const limit = options.limit ?? 2
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10) throw new Error('Display history limit must be an integer between 1 and 10')
  if (new Set(ids).size !== ids.length) throw new Error('Display history contains duplicate user message identities')
  if (options.anchorMessageId !== undefined) {
    // A bookmark saved by an older client can point inside a newly grouped turn.
    const anchor = options.groupRootFollowups && options.groupSteers ? userTurns?.get(options.anchorMessageId) : undefined
    const start = ids.indexOf(anchor ?? options.anchorMessageId)
    if (start < 0) throw new DisplayHistoryAnchorNotFoundError()
    return ids.slice(start, start + limit)
  }
  return ids.slice(-limit)
}

// Earlier forks replaced the reserved peer: ID with randomUUID(). A UUID and
// a pasted envelope alone are not evidence of collaboration delivery.
const forkUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function displayTurnOrigin(message: Message): ConversationDisplayTurnOrigin {
  if (message.role !== 'user') return 'human'
  const delivery: unknown = message.metadata?.collaborationDelivery
  const modern = record(delivery) && delivery.version === 1 && delivery.source === 'peer-agent' && delivery.kind === 'peer_message'
  const uuid = forkUuid.test(message.id ?? '')
  if (modern && !uuid) return 'peer'
  if (!uuid && !message.id?.startsWith('peer:')) return 'human'
  if (delivery !== undefined || uuid) {
    if (!record(delivery) || delivery.version !== 1 || !identity(delivery.messageId)
      || !identity(delivery.rootRunId) || !identity(delivery.recipientInvocationRunId)) return 'human'
    if (modern ? delivery.recipientParticipantId !== `root:${delivery.rootRunId}` : Object.keys(delivery).length !== 4) return 'human'
  }
  const prefix = '[对等 Agent 消息]\n'
  if (typeof message.content !== 'string' || !message.content.startsWith(prefix)) return 'human'
  const end = message.content.indexOf('\n\n', prefix.length)
  if (end <= prefix.length) return 'human'
  try {
    const envelope: unknown = JSON.parse(message.content.slice(prefix.length, end))
    if (!record(envelope) || !identity(envelope.sender) || !identity(envelope.messageId)) return 'human'
    if (delivery === undefined) return 'peer'
    if (!record(delivery) || envelope.messageId !== delivery.messageId || !identity(envelope.invocation)) return 'human'
    if (modern && (!envelope.sender.startsWith('child:') || delivery.senderParticipantId !== envelope.sender
      || delivery.senderInvocationRunId !== envelope.invocation)) return 'human'
    return 'peer'
  } catch {
    return 'human'
  }
}

function parseAutomationTrigger(metadata: unknown): ConversationAutomationTrigger | undefined {
  if (!record(metadata) || !record(metadata.automationTrigger)) return undefined
  const raw = metadata.automationTrigger
  const kind = raw.kind === 'scheduled' || raw.kind === 'manual' ? raw.kind : null
  const jobId = typeof raw.jobId === 'string' && raw.jobId.trim() ? raw.jobId.trim() : null
  const runId = typeof raw.runId === 'string' && raw.runId.trim() ? raw.runId.trim() : null
  if (!kind || !jobId || !runId) return undefined
  const jobName = typeof raw.jobName === 'string' && raw.jobName.trim() ? raw.jobName.trim() : undefined
  return { kind, jobId, runId, ...(jobName ? { jobName } : {}) }
}

function stripAutomationPreviewWrappers(text: string): string {
  const withoutComments = text.replace(/<!--aether-[a-z0-9_:-]+-->[\s\S]*?<!--\/aether-[a-z0-9_:-]+-->/gi, '').trim()
  if (withoutComments.startsWith('<heartbeat>') && withoutComments.endsWith('</heartbeat>')) {
    const match = /<instructions>([\s\S]*?)<\/instructions>/.exec(withoutComments)
    if (match) return match[1].trim()
  }
  const lines = withoutComments.split('\n')
  if (
    lines.length >= 5 &&
    lines[0].startsWith('Automation: ') &&
    lines[1].startsWith('Automation ID: ') &&
    lines[2].startsWith('Automation memory: ') &&
    lines[3].startsWith('Last run: ') &&
    lines[4].trim() === ''
  ) {
    const body = lines.slice(5).join('\n').trim()
    if (body) return body
  }
  return withoutComments
}

export function displayTurn(message: Message): ConversationDisplayTurn {
  if (!message.id) throw new Error('Display history user message has no identity')
  // Attachment/provider bodies can be megabytes; navigation only needs bounded display text.
  let content: unknown = message.content
  if (typeof content === 'string' && /^\s*\[\s*\{/.test(content)) {
    if (content.length <= 64 * 1024) {
      try { const parsed: unknown = JSON.parse(content); if (Array.isArray(parsed)) content = parsed } catch { /* Keep ordinary user text. */ }
    } else if (/"type"\s*:\s*"(?:text|input_text|image_url|image|input_image)"/.test(content.slice(0, 2048))) {
      // Old stringified image messages can contain multi-megabyte base64 strings.
      content = []
    }
  }
  const rawText = typeof content === 'string' ? content.slice(0, 2048) : Array.isArray(content) ? content
    .filter((part: unknown): part is { text: string } => Boolean(part && typeof part === 'object' && 'type' in part
      && (part.type === 'text' || part.type === 'input_text') && 'text' in part && typeof part.text === 'string'))
    .slice(0, 4).map(part => part.text.slice(0, 512)).join(' ') : ''
  const text = stripAutomationPreviewWrappers(rawText)
  const preview = text.replace(/data:[^\s]*;base64,[^\s]*/g, '[附件]').replace(/\s+/g, ' ').trim().slice(0, 160) || '附件消息'
  const conversationId = (message as Message & { conversationId?: string }).conversationId
  const origin = displayTurnOrigin(message)
  const automationTrigger = parseAutomationTrigger(message.metadata)
  return { userMessageId: message.id, preview, origin,
    ...(automationTrigger ? { automationTrigger } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(typeof message.createdAt === 'number' && Number.isFinite(message.createdAt) ? { createdAt: message.createdAt } : {}) }
}

export const ORPHAN_DISPLAY_TURN_PREFIX = 'display-orphan:'
export const ORPHAN_DISPLAY_TURN_NOTICE = '（本轮用户提问已被上下文压缩归档）'

/**
 * Synthesize a display-only turn anchor when visible assistant/tool rows remain
 * without a preceding user message (for example after mid-turn compaction).
 * Never persisted to storage; keeps /conversation/display non-empty and compliant
 * with the client turn-indexing protocol.
 */
export function buildOrphanDisplayTurn(
  firstMessage: Message & { conversationId?: string },
  previewMessage: Message = firstMessage,
  existingUserIds?: ReadonlyMap<string, string>,
): { turn: ConversationDisplayTurn; message: Message & { conversationId?: string } } {
  if (!firstMessage.id) throw new Error('Display history orphan message has no identity')
  let id = `${ORPHAN_DISPLAY_TURN_PREFIX}${firstMessage.id}`
  if (existingUserIds?.has(id)) {
    let suffix = 2
    while (existingUserIds.has(`${id}:${suffix}`)) suffix += 1
    id = `${id}:${suffix}`
  }
  const conversationId = firstMessage.conversationId
    ?? (typeof firstMessage.metadata?.turnId === 'string' && firstMessage.metadata.turnId ? firstMessage.metadata.turnId : undefined)
  const createdAt = typeof firstMessage.createdAt === 'number' && Number.isFinite(firstMessage.createdAt)
    ? firstMessage.createdAt
    : undefined
  const previewSource = displayTurn({ ...previewMessage, id, role: 'user' }).preview
  const preview = previewSource && previewSource !== '附件消息' ? previewSource : '已压缩的历史对话'
  const turn: ConversationDisplayTurn = {
    userMessageId: id,
    preview,
    origin: 'system',
    ...(conversationId ? { conversationId } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  }
  const message: Message & { conversationId?: string } = {
    id,
    role: 'user',
    content: ORPHAN_DISPLAY_TURN_NOTICE,
    ...(conversationId ? { conversationId } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    metadata: {
      syntheticDisplayTurn: true,
      ...(conversationId ? { turnId: conversationId } : {}),
    },
  }
  return { turn, message }
}

