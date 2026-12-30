import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import type { Client } from '@libsql/client'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { ConversationHistory, Message } from '../../../core/agent-context/types.js'
import type { FinalResult, FinalResultItem } from '../../../core/final-result.js'
import { clearSecurityMode, getExplicitSecurityMode, setSecurityMode } from '../../../security/policy-engine.js'
import { displayTurnOrigin } from '../../../storage/conversation/display-history.js'
import { storedRetainedContext } from '../../../core/agent-loop/retained-context.js'
import { storedVisualEvidence } from '../../../core/agent-loop/visual-evidence.js'
import { isClearedToolMessage } from '../../../core/utils/tool-evidence.js'
import { isSessionHistoryCompressing, isSessionHistoryMutating, withSessionHistoryLocks } from '../../../storage/conversation/serialization.js'
import { sessionMediaAssets } from '../../../storage/media-assets/index.js'
import { memoryDbUnavailable, peekMemoryDb, resolveMemoryDbPath } from '../../../storage/memory/db.js'
import { getSessionMemorySettings, setSessionMemoryEnabled } from '../../../storage/memory/settings.js'
import { finalResults } from '../../../storage/results/index.js'
import { rootRunStore, type StoredRun } from '../../../storage/root-runs/index.js'
import { forkLineageStore } from '../../../storage/session/fork-lineage.js'
import { SessionStore } from '../../../storage/session/index.js'
import { ensureSessionToolkitsSchema, getSessionToolkits, persistSessionToolkits } from '../../../storage/session/toolkits.js'
import { getDb } from '../../../storage/sqlite/db.js'
import { workspaceManager } from '../../../workspace/index.js'
import { fail, success } from '../response.js'
import { copyForkAttachments, rebindForkAttachmentLinks, rollbackForkAttachments } from './conversation-fork-attachments.js'

type HistoryMessage = Message & { conversationId?: string; dbId?: number }

export interface ConversationForkRequest {
  sourceSessionId: string
  targetSessionId?: string
  sourceTitle?: string
  anchorMessageId?: string
  anchorTurnId?: string
  anchorRunId?: string
  includeMetadata?: {
    workspace?: boolean
    toolkits?: boolean
    securityMode?: boolean
    memorySettings?: boolean
  }
  requestKey?: string
}

export interface ConversationForkResult {
  sessionId: string
  sourceSessionId: string
  anchor: {
    turnId: string | null
    runId: string | null
    assistantMessageId: string
    mappedTurnId: string | null
    mappedRunId: string | null
    mappedAssistantMessageId: string
  }
  copiedMessages: number
  copiedRuns: number
  inheritedSeqWatermark?: number
  inheritedTurnCount?: number
  compacted: boolean
  forkedAt: number
  workspaceRoot?: string
  modelId?: string
}

class ForkHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly errorCode: number,
    message: string,
    readonly data: Record<string, unknown> | null = null,
  ) {
    super(message)
    this.name = 'ForkHttpError'
  }
}

const receiptSchemas = new WeakMap<Client, Promise<void>>()

function ensureForkReceiptsSchema(db: Client): Promise<void> {
  let pending = receiptSchemas.get(db)
  if (!pending) {
    pending = db.execute(`CREATE TABLE IF NOT EXISTS conversation_fork_receipts (
      tenant_id TEXT NOT NULL,
      request_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      response TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (tenant_id, request_key)
    )`).then(() => {}).catch(error => { receiptSchemas.delete(db); throw error })
    receiptSchemas.set(db, pending)
  }
  return pending
}

function isSafeSessionSegment(value: string): boolean {
  if (typeof value !== 'string' || !value || value.length > 200) return false
  if (value === '.' || value === '..') return false
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(value)) return false
  if (/[. ]$/.test(value)) return false
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(value)) return false
  return true
}

function isCompactSummaryMessage(message: Message): boolean {
  return message.role === 'system' && message.metadata?.isCompactSummary === true
}

function isIncompleteAssistantMetadata(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object') return false
  const record = metadata as Record<string, unknown>
  return record.isError === true
    || record.error === true
    || record.partial === true
    || record.interrupted === true
    || record.cancelled === true
    || record.streaming === true
}

function hasUnclosedToolCalls(messages: HistoryMessage[]): boolean {
  const open = new Set<string>()
  for (const msg of messages) {
    if (isCompactSummaryMessage(msg)) continue
    if (msg.role === 'assistant' && msg.toolCall?.id) {
      open.add(msg.toolCall.id)
    } else if (msg.role === 'tool' && msg.toolCallId) {
      open.delete(msg.toolCallId)
    }
  }
  return open.size > 0
}

function messageTurnId(message: HistoryMessage): string | undefined {
  if (typeof message.conversationId === 'string' && message.conversationId) return message.conversationId
  return typeof message.metadata?.turnId === 'string' && message.metadata.turnId ? message.metadata.turnId : undefined
}

/** Keep archived rows in chronological order. The summary is a storage fence,
 * not a substitute for the rows before it. Never take a summary from the future. */
async function buildForkPrefix(
  prefix: HistoryMessage[], anchor: HistoryMessage, projection: HistoryMessage[],
  retainsArchive: boolean, loadArchive: () => Promise<HistoryMessage[]>,
) {
  const retainedIds: string[] = []
  const clearedTools: Message[] = []
  const summary = prefix.find(isCompactSummaryMessage)
  const cleared = prefix.filter(isClearedToolMessage)
  if (!retainsArchive || (!summary && !cleared.length)) {
    return { messages: extractCompleteTurnPrefix(prefix, anchor.id).messages, retainedIds, clearedTools }
  }
  const archive = await loadArchive()
  const end = archive.findIndex(msg => msg.id === anchor.id)
  if (end < 0 || !anchor.id) throw new ForkHttpError(409, 40902, '归档中无法确认分支点，请重试')
  const messages = archive.slice(0, end + 1)
  const archivedIds = new Set(messages.map(msg => msg.id))
  for (const msg of cleared) if (msg.id && archivedIds.has(msg.id)) clearedTools.push(msg)
  const leaf = summary?.metadata?.compactionLeafSeq
  if (summary && typeof leaf === 'number' && (anchor.dbId ?? 0) > leaf) {
    // Keep a split turn intact, including the user input and matching tool calls.
    let boundary = messages.findIndex(msg => (msg.dbId ?? 0) > leaf)
    const first = messages[boundary]
    if (first && first.role !== 'user' && first.role !== 'system') {
      const turn = messageTurnId(first)
      for (let i = boundary - 1; i >= 0; i--) {
        if (messages[i].role !== 'user') continue
        const candidate = messageTurnId(messages[i])
        if (turn && candidate && candidate !== turn) break
        boundary = i
        if (!turn || !candidate) break
      }
    }
    // Pinned rows may be non-contiguous inside the summarized prefix.
    const active = new Set(projection.map(msg => msg.id))
    for (let i = 0; i < boundary; i++) {
      const id = messages[i].id
      if (id && active.has(id)) retainedIds.push(id)
    }
    if (boundary > 0 || leaf === 0) messages.splice(boundary, 0, summary)
  }
  return { messages, retainedIds, clearedTools }
}

/**
 * Extract a turn-atomic immutable prefix up to the anchor:
 * - Preserves compaction summaries and system rows
 * - After a compaction boundary (or when the transcript contains no user rows at
 *   all), retains post-summary assistant replies and paired tool exchanges while
 *   dropping only orphaned tool rows whose matching toolCall was compacted away
 * - Strips leading non-user rows before the first user turn when no compaction
 *   boundary precedes them
 * - Counts complete user turns included in the inherited prefix
 */
function extractCompleteTurnPrefix(
  messages: HistoryMessage[],
  anchorId?: string,
): { messages: HistoryMessage[]; turnCount: number } {
  const result: HistoryMessage[] = []
  let seenUserSinceBoundary = false
  let afterCompactSummary = false
  let turnCount = 0
  const hasAnyUser = messages.some(msg => msg.role === 'user')
  const openPostBoundaryToolCalls = new Set<string>()
  for (const msg of messages) {
    if (isCompactSummaryMessage(msg)) {
      result.push(msg)
      seenUserSinceBoundary = false
      afterCompactSummary = true
      openPostBoundaryToolCalls.clear()
      continue
    }
    if (msg.role === 'system') {
      result.push(msg)
      continue
    }
    if (msg.role === 'user') {
      seenUserSinceBoundary = true
      afterCompactSummary = false
      openPostBoundaryToolCalls.clear()
      turnCount += 1
      result.push(msg)
      continue
    }
    if (seenUserSinceBoundary) {
      result.push(msg)
      continue
    }
    if (afterCompactSummary || !hasAnyUser) {
      if (msg.role === 'assistant') {
        if (msg.toolCall?.id) openPostBoundaryToolCalls.add(msg.toolCall.id)
        result.push(msg)
      } else if (msg.role === 'tool' && msg.toolCallId && openPostBoundaryToolCalls.has(msg.toolCallId)) {
        openPostBoundaryToolCalls.delete(msg.toolCallId)
        result.push(msg)
      } else if (anchorId && msg.id === anchorId) {
        result.push(msg)
      }
      continue
    }
    if (anchorId && msg.id === anchorId) {
      result.push(msg)
    }
  }
  return { messages: result, turnCount }
}

function buildRequestFingerprint(body: ConversationForkRequest): string {
  const canonical = {
    sourceSessionId: body.sourceSessionId,
    targetSessionId: body.targetSessionId ?? null,
    anchorMessageId: body.anchorMessageId ?? null,
    anchorTurnId: body.anchorTurnId ?? null,
    anchorRunId: body.anchorRunId ?? null,
    includeMetadata: {
      workspace: body.includeMetadata?.workspace !== false,
      toolkits: body.includeMetadata?.toolkits !== false,
      securityMode: body.includeMetadata?.securityMode !== false,
      memorySettings: body.includeMetadata?.memorySettings !== false,
    },
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

async function readForkReceipt(
  db: Client,
  tenantId: string,
  requestKey: string,
): Promise<{ fingerprint: string; response: ConversationForkResult } | null> {
  await ensureForkReceiptsSchema(db)
  const row = (await db.execute({
    sql: 'SELECT fingerprint, response FROM conversation_fork_receipts WHERE tenant_id = ? AND request_key = ? LIMIT 1',
    args: [tenantId, requestKey],
  })).rows[0]
  if (!row) return null
  return {
    fingerprint: String(row.fingerprint),
    response: JSON.parse(String(row.response)) as ConversationForkResult,
  }
}

async function saveForkReceipt(
  db: Client,
  tenantId: string,
  requestKey: string,
  fingerprint: string,
  response: ConversationForkResult,
): Promise<void> {
  await ensureForkReceiptsSchema(db)
  await db.execute({
    sql: `INSERT OR IGNORE INTO conversation_fork_receipts (tenant_id, request_key, fingerprint, response, created_at)
          VALUES (?, ?, ?, ?, ?)`,
    args: [tenantId, requestKey, fingerprint, JSON.stringify(response), Date.now()],
  })
}

interface ForkImageMaps {
  runIdMap: Map<string, string>
  messageIdMap: Map<string, string>
  assetsByRun: Map<string, Map<string, string>>
}

// Only rewrite complete locators for inherited assets, never a run or asset in isolation.
function remapImageSources(target: Pick<FinalResultItem, 'sourceImage' | 'sourceAttachment'>, maps: ForkImageMaps) {
  const image = target.sourceImage
  if (image) {
    const runId = maps.runIdMap.get(image.runId)
    const assetId = maps.assetsByRun.get(image.runId)?.get(image.assetId)
    if (runId && assetId) target.sourceImage = { ...image, runId, assetId }
  }
  const attachment = target.sourceAttachment
  if (attachment) {
    const messageId = maps.messageIdMap.get(attachment.messageId)
    if (messageId) target.sourceAttachment = { ...attachment, messageId }
  }
}

interface ForkResultOptions extends ForkImageMaps {
  tenantId: string
  sourceSessionId: string
  targetSessionId: string
  turnIdMap: Map<string, string>
  mediaAssetIdMap: Map<string, string>
}

async function remapFinalResultItem(
  item: FinalResultItem,
  resultAssetIdMap: Map<string, string>,
  opts: ForkResultOptions,
): Promise<FinalResultItem> {
  const mappedAssetId = resultAssetIdMap.get(item.assetId)!

  let mappedMediaAssetId = item.mediaAssetId
  if (item.mediaAssetId) {
    const cached = opts.mediaAssetIdMap.get(item.mediaAssetId)
    if (cached) {
      mappedMediaAssetId = cached
    } else {
      const cloned = await sessionMediaAssets.cloneRecordForSession(
        opts.tenantId,
        opts.sourceSessionId,
        item.mediaAssetId,
        opts.targetSessionId,
        {
          ...(item.sourceImage?.runId && opts.runIdMap.has(item.sourceImage.runId)
            ? { sourceResultRunId: opts.runIdMap.get(item.sourceImage.runId) }
            : {}),
          sourceResultAssetId: mappedAssetId,
        },
      )
      if (cloned) {
        opts.mediaAssetIdMap.set(item.mediaAssetId, cloned.assetId)
        mappedMediaAssetId = cloned.assetId
      }
    }
  }

  const next: FinalResultItem = {
    ...structuredClone(item),
    id: mappedAssetId,
    assetId: mappedAssetId,
    ...(mappedMediaAssetId ? { mediaAssetId: mappedMediaAssetId } : {}),
  }
  remapImageSources(next, opts)
  if (next.imageFrame) {
    next.imageFrame.inputAssetIds = next.imageFrame.inputAssetIds.map(id => resultAssetIdMap.get(id) ?? id)
  }
  return next
}

async function remapFinalResult(
  source: FinalResult,
  opts: ForkResultOptions,
): Promise<FinalResult> {
  const resultAssetIdMap = opts.assetsByRun.get(source.runId)!
  const remappedInputs: FinalResultItem[] | undefined = source.imageInputs
    ? await Promise.all(source.imageInputs.map(input => remapFinalResultItem(input, resultAssetIdMap, opts)))
    : undefined

  const remappedItems: FinalResultItem[] = []
  for (const item of source.items) {
    remappedItems.push(await remapFinalResultItem(item, resultAssetIdMap, opts))
  }

  return {
    ...structuredClone(source),
    sessionId: opts.targetSessionId,
    runId: opts.runIdMap.get(source.runId) ?? source.runId,
    turnId: opts.turnIdMap.get(source.turnId) ?? source.turnId,
    assistantMessageId: opts.messageIdMap.get(source.assistantMessageId) ?? source.assistantMessageId,
    items: remappedItems,
    ...(remappedInputs ? { imageInputs: remappedInputs } : {}),
  }
}

async function cloneForkPrefix(
  tenantId: string, sourceSessionId: string, targetSessionId: string,
  prefixMessages: HistoryMessage[], storedRuns: StoredRun[],
  resolvedRun: StoredRun | undefined, resolvedTurnId: string | null,
  writtenAttachments: string[], mediaAssetIdMap: Map<string, string>,
  repair?: { original: HistoryMessage; mapped: HistoryMessage; existingRun?: StoredRun },
) {
  const runsById = new Map(storedRuns.map(run => [run.runId, run]))
  // Select completed/historical runs covered by the forked prefix (never include later or active runs).
  const copiedTurnIds = new Set<string>()
  for (const msg of prefixMessages) {
    if (msg.conversationId) copiedTurnIds.add(msg.conversationId)
    if (typeof msg.metadata?.turnId === 'string') copiedTurnIds.add(msg.metadata.turnId)
  }
  if (resolvedTurnId) copiedTurnIds.add(resolvedTurnId)

  const selectedRuns = storedRuns.filter(run => {
    if (resolvedRun && run.seq > resolvedRun.seq) return false
    if (!copiedTurnIds.has(run.turnId) || run.turnId === (repair && messageTurnId(repair.original))) return false
    if (run.status === 'running' || run.status === 'waiting') return false
    return true
  })

  // 4. Build full ID remap tables
  const turnIdMap = new Map<string, string>()
  const runIdMap = new Map<string, string>()
  const attemptIdMap = new Map<string, string>()
  const messageIdMap = new Map<string, string>()
  const toolCallIdMap = new Map<string, string>()
  const assetsByRun = new Map<string, Map<string, string>>()
  const imageMaps = { runIdMap, messageIdMap, assetsByRun }
  // Very early versions could keep only the assistant side of the first
  // inherited turn. Reuse its identities instead of introducing a second run.
  if (repair) {
    const { original, mapped, existingRun } = repair
    const turn = messageTurnId(original), mappedTurn = messageTurnId(mapped)
    if (turn && mappedTurn) turnIdMap.set(turn, mappedTurn)
    const originalRun = storedRuns.find(run => run.turnId === turn)
    if (originalRun && existingRun) {
      runIdMap.set(originalRun.runId, existingRun.runId)
      attemptIdMap.set(originalRun.attemptId, existingRun.attemptId)
      messageIdMap.set(originalRun.userMessageId, existingRun.userMessageId)
      messageIdMap.set(originalRun.assistantMessageId, existingRun.assistantMessageId)
    }
    if (original.id && mapped.id) messageIdMap.set(original.id, mapped.id)
    if (original.toolCallId && mapped.toolCallId) toolCallIdMap.set(original.toolCallId, mapped.toolCallId)
  }

  const mapTurnId = (id: string): string => {
    let next = turnIdMap.get(id)
    if (!next) { next = randomUUID(); turnIdMap.set(id, next) }
    return next
  }
  const mapRunId = (id: string): string => {
    let next = runIdMap.get(id)
    if (!next) { next = randomUUID(); runIdMap.set(id, next) }
    return next
  }
  const mapAttemptId = (id: string): string => {
    let next = attemptIdMap.get(id)
    if (!next) { next = randomUUID(); attemptIdMap.set(id, next) }
    return next
  }
  const mapMessageId = (id: string): string => {
    let next = messageIdMap.get(id)
    if (!next) { next = randomUUID(); messageIdMap.set(id, next) }
    return next
  }
  const mapToolCallId = (id: string): string => {
    let next = toolCallIdMap.get(id)
    if (!next) { next = `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`; toolCallIdMap.set(id, next) }
    return next
  }

  // Reserve peer IDs before any run or attachment can reference them.
  for (const msg of prefixMessages) {
    if (msg.id && displayTurnOrigin(msg) === 'peer') messageIdMap.set(msg.id, `peer:${randomUUID()}`)
  }
  const runByTurn = new Map(selectedRuns.map(run => [run.turnId, run.runId]))

  // Pre-populate run/turn/message IDs so cross-references (e.g. sourceImage, sourceAttachment) resolve deterministically.
  for (const run of selectedRuns) {
    mapRunId(run.runId)
    mapTurnId(run.turnId)
    mapAttemptId(run.attemptId)
    mapMessageId(run.userMessageId)
    mapMessageId(run.assistantMessageId)
  }
  for (const msg of prefixMessages) {
    if (msg.id) mapMessageId(msg.id)
    if (msg.conversationId) mapTurnId(msg.conversationId)
    if (typeof msg.metadata?.turnId === 'string') mapTurnId(msg.metadata.turnId)
    if (typeof msg.metadata?.rootRunId === 'string') mapRunId(msg.metadata.rootRunId)
    if (typeof msg.metadata?.attemptId === 'string') mapAttemptId(msg.metadata.attemptId)
    if (typeof msg.metadata?.assistantSegmentId === 'string') mapMessageId(msg.metadata.assistantSegmentId)
    if (msg.toolCall?.id) mapToolCallId(msg.toolCall.id)
    if (msg.toolCallId) mapToolCallId(msg.toolCallId)
  }

  // Load active (non-revoked) published final_result_manifests for selected runs.
  const publishedResults = await finalResults.listPublishedForFork(
    tenantId,
    sourceSessionId,
    selectedRuns.map(r => r.runId),
  )

  // A later frame's input may point to an output in the same manifest. Reserve all
  // IDs from the effective copied results (not from references) before cloning anything.
  const inheritedResults = new Map<HistoryMessage, FinalResult>()
  for (const msg of prefixMessages) {
    if (isCompactSummaryMessage(msg)) continue
    const raw = msg.metadata?.finalResult as FinalResult | undefined
    if (raw?.schemaVersion !== 1 || !Array.isArray(raw.items)) continue
    const result = publishedResults.get(raw.runId) ?? raw
    inheritedResults.set(msg, result)
    const assets = assetsByRun.get(result.runId) ?? new Map<string, string>()
    for (const item of [...result.items, ...(result.imageInputs ?? [])]) {
      if (!assets.has(item.assetId)) assets.set(item.assetId, randomUUID())
    }
    assetsByRun.set(result.runId, assets)
  }

  const sourceWorkspace = { tenantId, sessionId: sourceSessionId }
  const targetWorkspace = { tenantId, sessionId: targetSessionId }
  const remappedManifests: Array<{ runId: string; turnId: string; attemptId: string; finalResult: FinalResult }> = []
  const remappedMessages: HistoryMessage[] = []
  const firstNonSummaryCreatedAt = prefixMessages.find(m => !isCompactSummaryMessage(m) && typeof m.createdAt === 'number')?.createdAt

  for (const msg of prefixMessages) {
    const cloned: HistoryMessage = structuredClone(msg)
    delete cloned.dbId

    const origId = msg.id ?? randomUUID()
    cloned.id = mapMessageId(origId)

    if (isCompactSummaryMessage(cloned)) {
      const retained = storedRetainedContext(cloned.metadata?.retainedContext)
      const visual = storedVisualEvidence(cloned.metadata?.visualEvidence)
      if (retained) {
        retained.userMessages = retained.userMessages.filter(item => messageIdMap.has(item.id))
        for (const item of retained.userMessages) item.id = mapMessageId(item.id)
        retained.confirmations = retained.confirmations.filter(item => toolCallIdMap.has(item.toolCallId))
        for (const item of retained.confirmations) item.toolCallId = mapToolCallId(item.toolCallId)
      }
      if (visual) {
        visual.entries = visual.entries.filter(item => messageIdMap.has(item.messageId))
        for (const item of visual.entries) item.messageId = mapMessageId(item.messageId)
      }
      cloned.metadata = { isCompactSummary: true, ...(retained && { retainedContext: retained }), ...(visual && { visualEvidence: visual }) }
      if (typeof cloned.createdAt !== 'number') {
        cloned.createdAt = firstNonSummaryCreatedAt !== undefined ? Math.max(0, firstNonSummaryCreatedAt - 1) : Date.now()
      }
      delete cloned.conversationId
      remappedMessages.push(cloned)
      continue
    }

    if (cloned.conversationId) {
      cloned.conversationId = mapTurnId(cloned.conversationId)
    }
    if (cloned.toolCall) {
      cloned.toolCall = {
        ...cloned.toolCall,
        id: mapToolCallId(cloned.toolCall.id),
      }
    }
    if (cloned.toolCallId) {
      cloned.toolCallId = mapToolCallId(cloned.toolCallId)
    }

    if (cloned.metadata && typeof cloned.metadata === 'object') {
      const meta = cloned.metadata as Record<string, unknown>
      if (typeof meta.rootRunId === 'string') meta.rootRunId = mapRunId(meta.rootRunId)
      const delivery = cloned.metadata.collaborationDelivery
      if (cloned.id.startsWith('peer:') && delivery?.version === 1 && typeof delivery.rootRunId === 'string' && delivery.rootRunId) {
        // Old forks remapped only the outer run; early deliveries lacked it entirely.
        // Invocation and mailbox IDs identify the historical receipt, not the cloned run.
        const turnId = msg.conversationId ?? msg.metadata?.turnId
        const root = msg.metadata?.rootRunId ?? (typeof turnId === 'string' ? runByTurn.get(turnId) : undefined)
        const mappedRoot = mapRunId(typeof root === 'string' ? root : delivery.rootRunId)
        // Only move an existing root recipient; never manufacture one for legacy or conflicting receipts.
        if (delivery.source === 'peer-agent' && delivery.recipientParticipantId === `root:${delivery.rootRunId}`) {
          delivery.recipientParticipantId = `root:${mappedRoot}`
        }
        meta.rootRunId = mappedRoot
        delivery.rootRunId = mappedRoot
      }
      if (typeof meta.runId === 'string') meta.runId = mapRunId(meta.runId)
      if (typeof meta.turnId === 'string') meta.turnId = mapTurnId(meta.turnId)
      if (typeof meta.attemptId === 'string') meta.attemptId = mapAttemptId(meta.attemptId)
      if (typeof meta.executionAttemptId === 'string') meta.executionAttemptId = mapAttemptId(meta.executionAttemptId)
      if (typeof meta.assistantSegmentId === 'string') meta.assistantSegmentId = mapMessageId(meta.assistantSegmentId)
      if (meta.executionContinuation && typeof meta.executionContinuation === 'object') {
        const cont = meta.executionContinuation as Record<string, unknown>
        if (typeof cont.attemptId === 'string') cont.attemptId = mapAttemptId(cont.attemptId)
        if (typeof cont.previousAttemptId === 'string') cont.previousAttemptId = mapAttemptId(cont.previousAttemptId)
        if (typeof cont.assistantAnchorId === 'string') cont.assistantAnchorId = mapMessageId(cont.assistantAnchorId)
        if (typeof cont.rootRunId === 'string') cont.rootRunId = mapRunId(cont.rootRunId)
        if (typeof cont.turnId === 'string') cont.turnId = mapTurnId(cont.turnId)
        if (typeof cont.sessionId === 'string') cont.sessionId = targetSessionId
      }

      // Clone user attachment media assets into target session so uploaded media remains accessible.
      if (Array.isArray(meta.attachments)) {
        for (const entry of meta.attachments) {
          if (!entry || typeof entry !== 'object') continue
          const rec = entry as Record<string, unknown>
          if (typeof rec.mediaAssetId === 'string' && rec.mediaAssetId) {
            const cached = mediaAssetIdMap.get(rec.mediaAssetId)
            if (cached) {
              rec.mediaAssetId = cached
            } else {
              const clonedMedia = await sessionMediaAssets.cloneRecordForSession(
                tenantId,
                sourceSessionId,
                rec.mediaAssetId,
                targetSessionId,
              )
              if (clonedMedia) {

                mediaAssetIdMap.set(rec.mediaAssetId, clonedMedia.assetId)
                rec.mediaAssetId = clonedMedia.assetId
              }
            }
          }
          remapImageSources(rec, imageMaps)
        }
      }

      // Remap finalResult metadata and schedule matching final_result_manifests insert.
      const sourceFinal = inheritedResults.get(msg)
      if (sourceFinal) {

        const remappedFinal = await remapFinalResult(sourceFinal, {
          tenantId,
          sourceSessionId,
          targetSessionId,
          ...imageMaps,
          turnIdMap,
          mediaAssetIdMap,
        })

        meta.finalResult = remappedFinal

        const sourceRun = runsById.get(sourceFinal.runId)
        if (sourceRun && sourceRun.status === 'succeeded') {
          remappedManifests.push({
            runId: mapRunId(sourceRun.runId),
            turnId: mapTurnId(sourceRun.turnId),
            attemptId: mapAttemptId(sourceRun.attemptId),
            finalResult: remappedFinal,
          })
        }
      }
    }

    remappedMessages.push(cloned)
  }

  // Remap StoredRuns
  const remappedRuns: StoredRun[] = selectedRuns.map(run => {
    const nextRun: StoredRun = {
      schemaVersion: 1,
      runId: mapRunId(run.runId),
      sessionId: targetSessionId,
      turnId: mapTurnId(run.turnId),
      userMessageId: mapMessageId(run.userMessageId),
      assistantMessageId: mapMessageId(run.assistantMessageId),
      seq: 0,
      version: 1,
      attemptId: mapAttemptId(run.attemptId),
      status: run.status,
      modelId: run.modelId,
      ...(run.actualModelId ? { actualModelId: run.actualModelId } : {}),
      workspacePaths: [...run.workspacePaths],
      createdAt: run.createdAt,
      ...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
      updatedAt: run.updatedAt,
      ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
      ...(run.stopReason !== undefined ? { stopReason: run.stopReason } : {}),
      ...(run.error ? { error: structuredClone(run.error) } : {}),
      ...(run.imageBatch ? { imageBatch: structuredClone(run.imageBatch) } : {}),
      pending: [],
      request: structuredClone(run.request ?? {}),
    }
    const assets = assetsByRun.get(run.runId)
    for (const frame of nextRun.imageBatch?.frames ?? []) {
      if (frame.assetId) frame.assetId = assets?.get(frame.assetId) ?? frame.assetId
      for (const input of frame.confirmedInputs ?? []) remapImageSources(input, imageMaps)
    }
    return nextRun
  })

  const copiedAttachments = await copyForkAttachments(remappedMessages, sourceWorkspace, targetWorkspace, writtenAttachments, Boolean(repair))
  const rebindLinks = (text: string) => rebindForkAttachmentLinks(text, sourceSessionId, targetSessionId, copiedAttachments)
  if (copiedAttachments.size) {
    for (const msg of remappedMessages) {
      for (const key of ['content', 'modelInputContent'] as const) {
        const body = msg[key]
        if (typeof body === 'string') msg[key] = rebindLinks(body)
        else if (Array.isArray(body)) {
          for (const part of body) {
            if ((part?.type === 'text' || part?.type === 'input_text') && typeof part.text === 'string') part.text = rebindLinks(part.text)
          }
        }
      }
      if (isCompactSummaryMessage(msg)) {
        const retained = storedRetainedContext(msg.metadata?.retainedContext)
        if (retained) {
          for (const item of retained.userMessages) item.content = rebindLinks(item.content)
          msg.metadata = { ...msg.metadata, retainedContext: retained }
        }
      }
    }
  }

  return { remappedMessages, remappedRuns, remappedManifests, mapMessageId, mapTurnId, mapRunId }
}

// Old JSONL forks wrote [summary, suffix through anchor, ...branch-only rows].
// Require both durable anchor IDs and a matching, contiguous suffix. Never infer
// a missing prefix merely from the turn count (edits and deletions change it).
function matchesInheritedSuffix(source: HistoryMessage[], inherited: HistoryMessage[], sourceId: string, targetId: string) {
  const names = new Set<string>()
  for (const msg of inherited) {
    const attachments = msg.metadata?.attachments
    if (Array.isArray(attachments)) for (const a of attachments) {
      if (typeof a?.name === 'string') names.add(a.name.replace(/\\/g, '/').replace(/^\.\//, ''))
    }
  }
  return inherited.every((msg, i) => {
    const original = source[i]
    if (!original || original.role !== msg.role || original.createdAt !== msg.createdAt || original.toolCall?.name !== msg.toolCall?.name) return false
    if (isClearedToolMessage(msg) && original.role === 'tool') return true
    const content = structuredClone(original.content)
    const rebind = (text: string) => rebindForkAttachmentLinks(text, sourceId, targetId, names)
    if (typeof content === 'string') return content === msg.content || rebind(content) === msg.content
    if (Array.isArray(content)) for (const part of content) {
      if ((part?.type === 'text' || part?.type === 'input_text') && typeof part.text === 'string') part.text = rebind(part.text)
    }
    return JSON.stringify(content) === JSON.stringify(msg.content)
  })
}

/** Best effort: a missing source or failed migration must not block opening an
 * existing conversation. Only IDs created by this attempt are eligible for rollback. */
export async function repairForkArchive(history: ConversationHistory, tenantId: string, sessionId: string, seen = new Set<string>()): Promise<void> {
  if (!history.prependForkArchive || !history.getArchive || !isSafeSessionSegment(sessionId) || seen.has(sessionId) || seen.size >= 32) return
  try {
    const origin = await forkLineageStore.pendingArchive(tenantId, sessionId)
    if (!origin) return
    const { sourceSessionId, sourceAssistantMessageId, mappedAssistantMessageId, inheritedSeqWatermark: watermark } = origin
    if (!isSafeSessionSegment(sourceSessionId) || !sourceAssistantMessageId || !mappedAssistantMessageId || !watermark || watermark < 2) return
    seen.add(sessionId)
    if (seen.has(sourceSessionId)) return
    // Repair an ancestor before acquiring this pair of session locks.
    await repairForkArchive(history, tenantId, sourceSessionId, seen)
    await withSessionHistoryLocks(tenantId, [sourceSessionId, sessionId], async () => {
      const current = await forkLineageStore.pendingArchive(tenantId, sessionId)
      if (!current || current.mappedAssistantMessageId !== mappedAssistantMessageId || current.sourceSessionId !== sourceSessionId ||
          current.sourceAssistantMessageId !== sourceAssistantMessageId || current.inheritedSeqWatermark !== watermark) return
      if (isSessionHistoryMutating(tenantId, sessionId) || isSessionHistoryCompressing(tenantId, sessionId) ||
          isSessionHistoryMutating(tenantId, sourceSessionId) || await rootRunStore.hasUnfinished(tenantId, sessionId)) return
      const target = { tenantId, sessionId }
      const branch = await history.getArchive!(target)
      if (branch.backend !== 'jsonl' || !branch.messages.length) return
      const first = branch.messages[0] as HistoryMessage
      const mapped = branch.messages.findIndex(msg => msg.id === mappedAssistantMessageId)
      if (mapped < 0 || !first.id) return
      const anchor = branch.messages[mapped] as HistoryMessage
      if (anchor.role !== 'assistant' || anchor.toolCall || (origin.mappedTurnId && messageTurnId(anchor) !== origin.mappedTurnId)) return
      if (first.dbId === 1 && anchor.dbId !== undefined) {
        // Archive omits the summary row. After an interrupted bookkeeping write,
        // the only gap must be the summary immediately following the added rows.
        const delta = anchor.dbId - watermark
        if (delta === 0 && mapped + 1 === watermark) await forkLineageStore.completeArchive(tenantId, sessionId, 0, 0)
        if (delta > 0 && branch.compressed && anchor.dbId === mapped + 2 &&
            branch.messages.slice(0, mapped + 1).every((msg, i) => (msg as HistoryMessage).dbId === i + (i < delta ? 1 : 2))) {
          await forkLineageStore.completeArchive(tenantId, sessionId, delta, branch.messages.slice(0, delta).filter(m => m.role === 'user').length)
        }
        return
      }
      if (!branch.compressed || first.dbId !== 2 || anchor.dbId !== watermark || mapped !== watermark - 2) return
      const original = await history.getArchive!({ tenantId, sessionId: sourceSessionId })
      const end = original.messages.findIndex(msg => msg.id === sourceAssistantMessageId)
      const start = end - mapped
      if (start < 0 || original.backend !== 'jsonl') return
      const sourceAnchor = original.messages[end]
      if (sourceAnchor.role !== 'assistant' || sourceAnchor.toolCall || (origin.sourceTurnId && messageTurnId(sourceAnchor) !== origin.sourceTurnId)) return
      if (!matchesInheritedSuffix(original.messages.slice(start, end + 1), branch.messages.slice(0, mapped + 1), sourceSessionId, sessionId)) return
      if (!start) {
        if (!(await forkLineageStore.pendingArchive(tenantId, sourceSessionId))) await forkLineageStore.completeArchive(tenantId, sessionId, 0, 0)
        return
      }
      const missing = original.messages.slice(0, start) as HistoryMessage[]
      const firstOriginal = original.messages[start]
      const inheritedTurns = new Set(original.messages.slice(start, end + 1).map(messageTurnId).filter(Boolean))
      const overlap = missing.filter(msg => inheritedTurns.has(messageTurnId(msg)))
      let existingRun: StoredRun | undefined
      if (overlap.length) {
        const turn = messageTurnId(firstOriginal), mappedTurn = messageTurnId(first)
        if (!turn || !mappedTurn || first.role === 'user' || overlap.some(msg => messageTurnId(msg) !== turn) ||
            !overlap.some(msg => msg.role === 'user') || messageTurnId(missing.at(-1)!) !== turn) return
        existingRun = (await rootRunStore.listStored(tenantId, sessionId)).find(run => run.turnId === mappedTurn)
        if (!existingRun || existingRun.status !== 'succeeded' || existingRun.runId !== first.metadata?.rootRunId) return
      }
      if (hasUnclosedToolCalls(original.messages.slice(0, end + 1))) return
      const stored = await rootRunStore.listStored(tenantId, sourceSessionId)
      const anchorRun = stored.find(run => run.runId === origin.sourceRunId)
      const written: string[] = []
      const media = new Map<string, string>()
      const manifests: string[] = []
      let added: StoredRun[] = []
      let committed = false
      const db = getDb()
      try {
        const clone = await cloneForkPrefix(tenantId, sourceSessionId, sessionId, missing, stored, anchorRun, null, written, media,
          { original: firstOriginal, mapped: first, existingRun })
        await rootRunStore.prependForkRuns(tenantId, sessionId, clone.remappedRuns)
        added = clone.remappedRuns
        for (const manifest of clone.remappedManifests) {
          await finalResults.insertClonedManifest(tenantId, sessionId, manifest.runId, manifest.turnId, manifest.attemptId, manifest.finalResult)
          manifests.push(manifest.runId)
        }
        committed = await history.prependForkArchive!(target, clone.remappedMessages, { anchorId: mappedAssistantMessageId, firstId: first.id, watermark })
        if (committed) await forkLineageStore.completeArchive(tenantId, sessionId, missing.length, missing.filter(msg => msg.role === 'user').length)
      } finally {
        if (!committed) {
          await rollbackForkAttachments(target, written)
          const cleanup = [
            ...added.map(run => ({ sql: 'DELETE FROM root_runs WHERE tenant_id=? AND session_id=? AND run_id=?', args: [tenantId, sessionId, run.runId] })),
            ...manifests.map(id => ({ sql: 'DELETE FROM final_result_manifests WHERE tenant_id=? AND session_id=? AND run_id=?', args: [tenantId, sessionId, id] })),
            ...Array.from(media.values(), id => ({ sql: 'DELETE FROM session_media_assets WHERE tenant_id=? AND session_id=? AND asset_id=?', args: [tenantId, sessionId, id] })),
          ]
          if (cleanup.length) await db.batch(cleanup, 'write')
        }
      }
    })
  } catch (error) {
    console.warn('[conversation-fork] archive repair deferred', (error as NodeJS.ErrnoException)?.code ?? 'unavailable')
  }
}

export async function registerConversationForkRoute(
  fastify: FastifyInstance,
  history: ConversationHistory,
  getTenantId: (req: FastifyRequest) => string,
) {
  fastify.post<{ Body: ConversationForkRequest }>('/conversation/fork', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['sourceSessionId'],
        properties: {
          sourceSessionId: { type: 'string', minLength: 1, maxLength: 200 },
          targetSessionId: { type: 'string', minLength: 1, maxLength: 200 },
          sourceTitle: { type: 'string', maxLength: 200 },
          anchorMessageId: { type: 'string', minLength: 1, maxLength: 200 },
          anchorTurnId: { type: 'string', minLength: 1, maxLength: 200 },
          anchorRunId: { type: 'string', minLength: 1, maxLength: 200 },
          requestKey: { type: 'string', minLength: 1, maxLength: 200 },
          includeMetadata: {
            type: 'object',
            additionalProperties: false,
            properties: {
              workspace: { type: 'boolean' },
              toolkits: { type: 'boolean' },
              securityMode: { type: 'boolean' },
              memorySettings: { type: 'boolean' },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    const body = request.body
    const tenantId = getTenantId(request)
    const { sourceSessionId, anchorMessageId, anchorTurnId, anchorRunId, requestKey } = body
    const includeWorkspace = body.includeMetadata?.workspace !== false
    const includeToolkits = body.includeMetadata?.toolkits !== false
    const includeSecurityMode = body.includeMetadata?.securityMode !== false
    const includeMemorySettings = body.includeMetadata?.memorySettings !== false

    if (!anchorMessageId && !anchorTurnId && !anchorRunId) {
      return reply.code(400).send(fail(40001, '至少需要提供 anchorMessageId、anchorTurnId 或 anchorRunId 之一'))
    }
    if (!isSafeSessionSegment(sourceSessionId)) {
      return reply.code(400).send(fail(40001, 'sourceSessionId 格式无效'))
    }
    if (body.targetSessionId !== undefined && !isSafeSessionSegment(body.targetSessionId)) {
      return reply.code(400).send(fail(40001, 'targetSessionId 格式无效'))
    }

    const targetSessionId = body.targetSessionId ?? randomUUID()
    if (targetSessionId === sourceSessionId) {
      return reply.code(400).send(fail(40001, 'targetSessionId 不能与 sourceSessionId 相同'))
    }

    const fingerprint = requestKey ? buildRequestFingerprint(body) : undefined

    try {
      await repairForkArchive(history, tenantId, sourceSessionId)
      const outcome = await withSessionHistoryLocks(tenantId, [sourceSessionId, targetSessionId], async (): Promise<{ result: ConversationForkResult; replayed: boolean }> => {
        const db = getDb()
        if (requestKey && fingerprint) {
          const existing = await readForkReceipt(db, tenantId, requestKey)
          if (existing) {
            if (existing.fingerprint !== fingerprint) {
              throw new ForkHttpError(409, 40900, 'requestKey 已被不同参数的分支请求占用', { code: 'REQUEST_KEY_CONFLICT' })
            }
            return { result: existing.response, replayed: true }
          }
        }

        const targetHasHistory = history.hasSessionHistory
          ? await history.hasSessionHistory({ tenantId, sessionId: targetSessionId })
          : (await history.getFullHistory({ tenantId, sessionId: targetSessionId })).length > 0
        const targetHasRuns = await rootRunStore.hasSessionRuns(tenantId, targetSessionId)
        if (targetHasHistory || targetHasRuns) {
          throw new ForkHttpError(409, 40900, '目标会话已存在，无法覆盖写入', { code: 'TARGET_SESSION_EXISTS' })
        }

        const fullHistory = await history.getFullHistory({ tenantId, sessionId: sourceSessionId }) as HistoryMessage[]
        const storedRuns = await rootRunStore.listStored(tenantId, sourceSessionId)
        if (fullHistory.length === 0 && storedRuns.length === 0) {
          throw new ForkHttpError(404, 40400, '源会话不存在或没有可分支的历史记录', { code: 'SOURCE_SESSION_NOT_FOUND' })
        }

        const sourceCompacted = fullHistory.some(isCompactSummaryMessage)
        const runsById = new Map(storedRuns.map(run => [run.runId, run]))
        const runsByTurnId = new Map(storedRuns.map(run => [run.turnId, run]))
        const runsByAssistantId = new Map(storedRuns.map(run => [run.assistantMessageId, run]))

        let sourceHistory: HistoryMessage[] = fullHistory
        let archiveHistoryCache: HistoryMessage[] | null = null
        const loadArchiveHistory = async (): Promise<HistoryMessage[]> => {
          if (archiveHistoryCache !== null) return archiveHistoryCache
          if (typeof history.getArchive !== 'function') {
            archiveHistoryCache = []
            return archiveHistoryCache
          }
          const archive = await history.getArchive({ tenantId, sessionId: sourceSessionId })
          archiveHistoryCache = (archive.messages as HistoryMessage[]).filter(m => !isCompactSummaryMessage(m))
          return archiveHistoryCache
        }

        const findByMessageId = (messages: HistoryMessage[], messageId: string, runForAssistant?: StoredRun): number => {
          const direct = messages.findIndex(m => m.id === messageId)
          if (direct >= 0) return direct
          for (let i = messages.length - 1; i >= 0; i--) {
            const msg = messages[i]
            if (msg.role === 'assistant' && !msg.toolCall && msg.metadata?.assistantSegmentId === messageId) {
              return i
            }
          }
          if (runForAssistant) {
            for (let i = messages.length - 1; i >= 0; i--) {
              const msg = messages[i]
              if (msg.role === 'assistant' && msg.conversationId === runForAssistant.turnId && !msg.toolCall) {
                return i
              }
            }
          }
          return -1
        }

        const findByRunOrTurn = (messages: HistoryMessage[], run?: StoredRun, turnId?: string | null): number => {
          if (run) {
            const byAssistant = messages.findIndex(m => m.role === 'assistant' && m.id === run.assistantMessageId)
            if (byAssistant >= 0) return byAssistant
          }
          if (turnId) {
            for (let i = messages.length - 1; i >= 0; i--) {
              const msg = messages[i]
              if (msg.role === 'assistant' && msg.conversationId === turnId && !msg.toolCall) {
                return i
              }
            }
          }
          return -1
        }

        // 1. Validate explicit anchorRunId / anchorTurnId references
        let resolvedRun: StoredRun | undefined
        if (anchorRunId) {
          resolvedRun = runsById.get(anchorRunId)
          if (!resolvedRun) {
            throw new ForkHttpError(404, 40400, '未找到指定的 anchorRunId', { code: 'ANCHOR_NOT_FOUND' })
          }
        }
        if (anchorTurnId) {
          const turnRun = runsByTurnId.get(anchorTurnId)
          if (resolvedRun && resolvedRun.turnId !== anchorTurnId) {
            throw new ForkHttpError(400, 40001, 'anchorRunId 与 anchorTurnId 不匹配', { code: 'ANCHOR_CONFLICT' })
          }
          if (!resolvedRun && turnRun) {
            resolvedRun = turnRun
          }
        }

        // 2. Locate anchorMessageId (if provided), falling back to archived pre-compaction history when needed
        let anchorMsgIndex = -1
        if (anchorMessageId) {
          const runForAssistant = runsByAssistantId.get(anchorMessageId)
          if (runForAssistant) {
            if (resolvedRun && resolvedRun.runId !== runForAssistant.runId) {
              throw new ForkHttpError(400, 40001, 'anchorMessageId 与 anchorRunId/anchorTurnId 不匹配', { code: 'ANCHOR_CONFLICT' })
            }
            if (anchorTurnId && runForAssistant.turnId !== anchorTurnId) {
              throw new ForkHttpError(400, 40001, 'anchorMessageId 与 anchorTurnId 不匹配', { code: 'ANCHOR_CONFLICT' })
            }
            if (runForAssistant.status !== 'succeeded') {
              throw new ForkHttpError(409, 40902, '目标回复尚未完成，无法从此节点分支', { code: 'ANCHOR_NOT_COMPLETED' })
            }
          }

          anchorMsgIndex = findByMessageId(fullHistory, anchorMessageId, runForAssistant)
          if (anchorMsgIndex < 0) {
            const archiveHistory = await loadArchiveHistory()
            const archiveIndex = findByMessageId(archiveHistory, anchorMessageId, runForAssistant)
            if (archiveIndex >= 0) {
              sourceHistory = archiveHistory
              anchorMsgIndex = archiveIndex
            }
          }
          if (anchorMsgIndex < 0) {
            if (sourceCompacted && runForAssistant) {
              throw new ForkHttpError(409, 40901, '该回复已被上下文压缩折叠，无法从此节点分支', { code: 'ANCHOR_BEFORE_COMPACTION' })
            }
            throw new ForkHttpError(404, 40400, '未找到指定的 anchorMessageId', { code: 'ANCHOR_NOT_FOUND' })
          }
          if (runForAssistant && !resolvedRun) {
            resolvedRun = runForAssistant
          }

          const anchorMsg = sourceHistory[anchorMsgIndex]
          if (anchorMsg.role !== 'assistant') {
            throw new ForkHttpError(400, 40001, '只能从助手回复节点创建分支', { code: 'ANCHOR_NOT_ASSISTANT' })
          }

          const msgTurnId = anchorMsg.conversationId ?? (typeof anchorMsg.metadata?.turnId === 'string' ? anchorMsg.metadata.turnId : undefined)
          const msgRunId = typeof anchorMsg.metadata?.rootRunId === 'string' ? anchorMsg.metadata.rootRunId : undefined
          if (anchorTurnId && msgTurnId && msgTurnId !== anchorTurnId) {
            throw new ForkHttpError(400, 40001, 'anchorMessageId 与 anchorTurnId 不匹配', { code: 'ANCHOR_CONFLICT' })
          }
          if (anchorRunId && msgRunId && msgRunId !== anchorRunId) {
            throw new ForkHttpError(400, 40001, 'anchorMessageId 与 anchorRunId 不匹配', { code: 'ANCHOR_CONFLICT' })
          }
          if (resolvedRun && msgTurnId && resolvedRun.turnId !== msgTurnId) {
            throw new ForkHttpError(400, 40001, 'anchorMessageId 与目标轮次不匹配', { code: 'ANCHOR_CONFLICT' })
          }
          if (resolvedRun && !msgTurnId && resolvedRun.assistantMessageId !== anchorMessageId) {
            throw new ForkHttpError(400, 40001, 'anchorMessageId 与目标轮次不匹配', { code: 'ANCHOR_CONFLICT' })
          }
          if (!resolvedRun) {
            resolvedRun = (msgRunId ? runsById.get(msgRunId) : undefined)
              ?? (msgTurnId ? runsByTurnId.get(msgTurnId) : undefined)
              ?? runsByAssistantId.get(anchorMessageId)
          }
        }

        // 3. Resolve turnId and cutoff index when anchorMessageId was omitted
        const resolvedTurnId = resolvedRun?.turnId
          ?? anchorTurnId
          ?? (anchorMsgIndex >= 0 ? sourceHistory[anchorMsgIndex].conversationId : undefined)
          ?? null

        if (anchorMsgIndex < 0) {
          if (resolvedRun && resolvedRun.status !== 'succeeded') {
            throw new ForkHttpError(409, 40902, '目标回复尚未完成，无法从此节点分支', { code: 'ANCHOR_NOT_COMPLETED' })
          }
          anchorMsgIndex = findByRunOrTurn(fullHistory, resolvedRun, resolvedTurnId)
          if (anchorMsgIndex < 0) {
            const archiveHistory = await loadArchiveHistory()
            const archiveIndex = findByRunOrTurn(archiveHistory, resolvedRun, resolvedTurnId)
            if (archiveIndex >= 0) {
              sourceHistory = archiveHistory
              anchorMsgIndex = archiveIndex
            }
          }
          if (anchorMsgIndex < 0) {
            if (sourceCompacted && (resolvedRun || anchorTurnId)) {
              throw new ForkHttpError(409, 40901, '该回复已被上下文压缩折叠，无法从此节点分支', { code: 'ANCHOR_BEFORE_COMPACTION' })
            }
            if (resolvedRun) {
              throw new ForkHttpError(409, 40902, '目标轮次缺少已完成的助手回复，无法分支', { code: 'ANCHOR_NOT_COMPLETED' })
            }
            throw new ForkHttpError(404, 40400, '未找到指定的分支锚点', { code: 'ANCHOR_NOT_FOUND' })
          }
        }

        const anchorMsg = sourceHistory[anchorMsgIndex]
        if (resolvedRun && resolvedRun.status !== 'succeeded') {
          throw new ForkHttpError(409, 40902, '目标回复尚未完成，无法从此节点分支', { code: 'ANCHOR_NOT_COMPLETED' })
        }
        if (isIncompleteAssistantMetadata(anchorMsg.metadata)) {
          throw new ForkHttpError(409, 40902, '目标回复未正常完成，无法从此节点分支', { code: 'ANCHOR_NOT_COMPLETED' })
        }
        if (anchorMsg.toolCall) {
          throw new ForkHttpError(409, 40902, '不能从工具调用中间消息创建分支，请选择已完成的助手回复', { code: 'ANCHOR_NOT_COMPLETED' })
        }

        const { messages: prefixMessages, retainedIds, clearedTools } = await buildForkPrefix(
          sourceHistory.slice(0, anchorMsgIndex + 1), anchorMsg, fullHistory,
          history.retainsArchive === true, loadArchiveHistory,
        )
        const inheritedTurnCount = prefixMessages.filter(msg => msg.role === 'user').length
        const compacted = prefixMessages.some(isCompactSummaryMessage)
        if (hasUnclosedToolCalls(prefixMessages)) {
          throw new ForkHttpError(409, 40902, '锚点轮次存在未闭合的工具调用，无法创建分支', { code: 'ANCHOR_UNCLOSED_TOOL_CALL' })
        }

        // Track side effects so any failure rolls back completely.
        let historyWritten = false
        let runsWritten = false
        let resultsWritten = false
        const mediaAssetIdMap = new Map<string, string>()
        let bindingWritten = false
        let workspaceBound = false
        let securityModeWritten = false
        let memoryOverrideWritten = false
        let lineageWritten = false

        const sessionStore = new SessionStore()
        const targetWorkspace = { tenantId, sessionId: targetSessionId }
        const writtenAttachments: string[] = []

        try {
          const { remappedMessages, remappedRuns, remappedManifests, mapMessageId, mapTurnId, mapRunId } = await cloneForkPrefix(
            tenantId, sourceSessionId, targetSessionId, prefixMessages, storedRuns, resolvedRun, resolvedTurnId,
            writtenAttachments, mediaAssetIdMap,
          )
          // 5. Persist target history atomically
          if (history.writeForkedSession) {
            await history.writeForkedSession({ tenantId, sessionId: targetSessionId }, remappedMessages, {
              retainedIds: retainedIds.map(mapMessageId),
              clearedTools: new Map(clearedTools.map(msg => [mapMessageId(msg.id!), msg])),
            })
          } else {
            for (const msg of remappedMessages) {
              await history.append(msg, { tenantId, sessionId: targetSessionId })
            }
          }
          historyWritten = true

          // 6. Persist cloned root runs & final result manifests
          if (remappedRuns.length > 0) {
            await rootRunStore.insertClonedRuns(tenantId, targetSessionId, remappedRuns)
            runsWritten = true
          }
          for (const manifest of remappedManifests) {
            await finalResults.insertClonedManifest(
              tenantId,
              targetSessionId,
              manifest.runId,
              manifest.turnId,
              manifest.attemptId,
              manifest.finalResult,
            )
            resultsWritten = true
          }

          // 7. Copy session metadata (binding, workspace, toolkits, securityMode, memorySettings)
          const sourceBinding = await sessionStore.getBinding(sourceSessionId, tenantId)
          if (sourceBinding) {
            await sessionStore.bindAgent(targetSessionId, tenantId, sourceBinding.agentId, sourceBinding.metadata)
            bindingWritten = true
          }

          let workspaceRoot: string | undefined
          if (includeWorkspace) {
            const boundDir = workspaceManager.getBoundDirectory({ tenantId, sessionId: sourceSessionId })
            if (boundDir) {
              const snapshot = await workspaceManager.bindSnapshotAsync({ tenantId, sessionId: targetSessionId }, boundDir)
              workspaceRoot = snapshot.root
              workspaceBound = true
            }
          }

          if (includeToolkits) {
            const toolkits = await getSessionToolkits(tenantId, sourceSessionId, db)
            if (toolkits.length > 0) {
              await ensureSessionToolkitsSchema(db)
              await persistSessionToolkits(db, tenantId, targetSessionId, { toolkits })
              bindingWritten = true
            }
          }

          if (includeSecurityMode) {
            const explicitMode = getExplicitSecurityMode(tenantId, sourceSessionId)
            if (explicitMode) {
              setSecurityMode(tenantId, targetSessionId, explicitMode)
              securityModeWritten = true
            }
          }

          if (includeMemorySettings && process.env.ENABLE_LONG_TERM_MEMORY !== 'false' && !memoryDbUnavailable()) {
            const memoryDbPath = resolveMemoryDbPath()
            const hasMemoryDb = Boolean(peekMemoryDb()) || (memoryDbPath !== 'file::memory:' && fs.existsSync(memoryDbPath))
            if (hasMemoryDb) {
              const settings = await getSessionMemorySettings(tenantId, sourceSessionId)
              // Inherit only the session's automatic-memory override when automatic mode is active
              // (or legacy null). Never copy explicit memories, operations or pending authorizations.
              if (settings.sessionOverride !== null && (settings.mode === null || settings.mode === 'auto')) {
                await setSessionMemoryEnabled(tenantId, targetSessionId, settings.sessionOverride, { allowPolicyMode: settings.mode === 'auto' })
                memoryOverrideWritten = true
              }
            }
          }

          const anchorOriginalId = anchorMsg.id ?? ''
          const modelId = resolvedRun?.actualModelId
            ?? resolvedRun?.modelId
            ?? [...remappedMessages].reverse().find(m => typeof m.modelId === 'string' && m.modelId)?.modelId
          const forkedAt = Date.now()
          const mappedTurnId = resolvedTurnId ? mapTurnId(resolvedTurnId) : null
          const mappedRunId = resolvedRun ? mapRunId(resolvedRun.runId) : null
          const mappedAssistantMessageId = mapMessageId(anchorOriginalId)
          const rawSourceTitle = typeof body.sourceTitle === 'string' ? body.sourceTitle.trim().replace(/\s+/g, ' ').slice(0, 120) : ''

          const inheritedSeqWatermark = remappedMessages.length

          await forkLineageStore.record(tenantId, {
            archiveComplete: true,
            sessionId: targetSessionId,
            sourceSessionId,
            ...(rawSourceTitle ? { sourceTitle: rawSourceTitle } : {}),
            ...(resolvedTurnId ? { sourceTurnId: resolvedTurnId } : {}),
            ...(resolvedRun?.runId ? { sourceRunId: resolvedRun.runId } : {}),
            ...(anchorOriginalId ? { sourceAssistantMessageId: anchorOriginalId } : {}),
            ...(mappedTurnId ? { mappedTurnId } : {}),
            ...(mappedRunId ? { mappedRunId } : {}),
            ...(mappedAssistantMessageId ? { mappedAssistantMessageId } : {}),
            inheritedSeqWatermark,
            inheritedTurnCount,
            forkedAt,
          })
          lineageWritten = true

          const result: ConversationForkResult = {
            sessionId: targetSessionId,
            sourceSessionId,
            anchor: {
              turnId: resolvedTurnId,
              runId: resolvedRun?.runId ?? null,
              assistantMessageId: anchorOriginalId,
              mappedTurnId,
              mappedRunId,
              mappedAssistantMessageId,
            },
            copiedMessages: remappedMessages.length,
            copiedRuns: remappedRuns.length,
            inheritedSeqWatermark,
            inheritedTurnCount,
            compacted,
            forkedAt,
            ...(workspaceRoot ? { workspaceRoot } : {}),
            ...(modelId ? { modelId } : {}),
          }

          if (requestKey && fingerprint) {
            await saveForkReceipt(db, tenantId, requestKey, fingerprint, result)
          }

          return { result, replayed: false }
        } catch (error) {
          // Best-effort rollback of any partial target state
          await rollbackForkAttachments(targetWorkspace, writtenAttachments)
          if (lineageWritten) await forkLineageStore.deleteForSession(tenantId, targetSessionId).catch(() => {})
          if (resultsWritten) await finalResults.deleteForSession(tenantId, targetSessionId).catch(() => {})
          if (mediaAssetIdMap.size) await sessionMediaAssets.deleteForSession(tenantId, targetSessionId).catch(() => {})
          if (runsWritten) await rootRunStore.deleteTurns(tenantId, targetSessionId).catch(() => {})
          if (historyWritten) await history.clear({ tenantId, sessionId: targetSessionId }, { tombstone: false }).catch(() => {})
          if (bindingWritten) await sessionStore.clearBinding(targetSessionId, tenantId).catch(() => {})
          if (workspaceBound) {
            try { workspaceManager.clearBinding({ tenantId, sessionId: targetSessionId }) } catch { /* ignore */ }
          }
          if (securityModeWritten) clearSecurityMode(tenantId, targetSessionId)
          if (memoryOverrideWritten) await setSessionMemoryEnabled(tenantId, targetSessionId, null).catch(() => {})
          throw error
        }
      })

      return reply.code(outcome.replayed ? 200 : 201).send(success(outcome.result))
    } catch (error) {
      if (error instanceof ForkHttpError) {
        return reply.code(error.statusCode).send(fail(error.errorCode, error.message, error.data))
      }
      const statusCode = (error as { statusCode?: number })?.statusCode
      if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
        return reply.code(statusCode).send(fail(statusCode * 100, (error as Error).message))
      }
      throw error
    }
  })
}
