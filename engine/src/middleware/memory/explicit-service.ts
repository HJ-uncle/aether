import { randomUUID } from 'node:crypto'
import type { AgentContext, ToolResult } from '../../core/agent-context/index.js'
import { memoryDbUnavailable, readyMemoryDb } from '../../storage/memory/db.js'
import { coordinateMemoryDeletion } from '../../storage/memory/extraction-coordinator.js'
import { MemoryRevisionConflict, SQLiteMemoryManager } from '../../storage/memory/memory-manager.js'
import { getSessionMemorySettings } from '../../storage/memory/settings.js'
import { ALL_MEMORY_ORIGINS, type MemoryContext, type MemoryNode, type MemoryNodeType, type MemoryOrigin, type MemoryScope } from '../../storage/memory/types.js'

export const MEMORY_CHANGE_TTL_MS = 10 * 60 * 1000
const NODE_TYPES: readonly MemoryNodeType[] = ['preference', 'decision', 'fact', 'lesson', 'narrative', 'milestone']

export type MemoryChangeAction = 'remember' | 'update' | 'forget'

export interface MemoryChangeOption {
  id: string
  label: string
  action: MemoryChangeAction | 'cancel'
  scope?: MemoryScope
  targetId?: string
  expectedRevision?: number
  previousSummary?: string
  origin?: MemoryOrigin
}

export interface MemoryChangePendingAction {
  type: 'memory_change'
  protocolVersion: 1
  guardianEligible: false
  operationId: string
  tenantId: string
  sessionId: string
  runId?: string
  toolCallId?: string
  action: MemoryChangeAction
  summary: string
  previousSummary?: string
  memoryType: MemoryNodeType
  detail?: string | null
  importance: number
  tags: string[]
  emotionalValence?: number
  emotionalTrigger?: string
  targetId?: string
  expectedRevision?: number
  requestedScope?: MemoryScope
  choices: string[]
  options: MemoryChangeOption[]
  reason: string
  question: string
  expiresAt: number
  [key: string]: unknown
}

export interface PublicMemoryChangeSummary {
  action: MemoryChangeAction
  summary: string
  previousSummary?: string
  memoryType?: MemoryNodeType
  options: Array<{
    id: string
    label: string
    action: MemoryChangeAction | 'cancel'
    scope?: MemoryScope
    targetId?: string
    previousSummary?: string
  }>
  expiresAt: number
}

export interface RememberChangeInput {
  content: string
  type?: MemoryNodeType
  tags?: string[]
  detail?: string | null
  importance?: number
  emotionalValence?: number
  emotionalTrigger?: string
  requestedScope?: MemoryScope
  targetId?: string
}

export interface ForgetChangeInput {
  id?: string
  keyword?: string
  query?: string
}

const manager = new SQLiteMemoryManager()

function clipText(text: string, maxChars = 400): string {
  const clean = text.trim()
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1)}…`
}

function cleanTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return []
  return Array.from(new Set(tags.filter((tag): tag is string => typeof tag === 'string').map(tag => tag.trim()).filter(Boolean))).slice(0, 20)
}

function normalizeNodeType(value: unknown): MemoryNodeType {
  return typeof value === 'string' && NODE_TYPES.includes(value as MemoryNodeType) ? value as MemoryNodeType : 'fact'
}

function scopeLabel(scope: MemoryScope): string {
  return scope === 'global' ? '所有会话（全局）' : '仅本会话'
}

function makeMemoryContext(ctx: AgentContext, scope: MemoryScope): MemoryContext {
  return {
    tenantId: ctx.tenantId,
    sessionId: scope === 'session' ? ctx.sessionId : '',
    scope,
    origins: ALL_MEMORY_ORIGINS,
  }
}

export function isMemoryChangePendingAction(value: unknown): value is MemoryChangePendingAction {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return record.type === 'memory_change'
    && record.protocolVersion === 1
    && record.guardianEligible === false
    && typeof record.operationId === 'string' && record.operationId.length > 0
    && typeof record.tenantId === 'string' && record.tenantId.length > 0
    && typeof record.sessionId === 'string' && record.sessionId.length > 0
    && (record.action === 'remember' || record.action === 'update' || record.action === 'forget')
    && typeof record.summary === 'string'
    && Array.isArray(record.choices) && record.choices.length > 0
    && Array.isArray(record.options) && record.options.length > 0
    && typeof record.expiresAt === 'number' && Number.isFinite(record.expiresAt)
}

export function resolveMemoryChangeChoice(action: unknown, output: unknown): MemoryChangeOption | undefined {
  if (!isMemoryChangePendingAction(action) || typeof output !== 'string' || !output) return undefined
  if (!action.choices.includes(output)) return undefined
  return action.options.find(option => option && typeof option === 'object' && option.id === output)
}

export function isApprovedMemoryChangeChoice(action: unknown, output: unknown): boolean {
  const choice = resolveMemoryChangeChoice(action, output)
  return choice !== undefined && choice.action !== 'cancel'
}

export function projectPublicMemoryChange(action: unknown): PublicMemoryChangeSummary | undefined {
  if (!isMemoryChangePendingAction(action)) return undefined
  return {
    action: action.action,
    summary: clipText(action.summary, 600),
    ...(action.previousSummary ? { previousSummary: clipText(action.previousSummary, 600) } : {}),
    memoryType: normalizeNodeType(action.memoryType),
    options: action.options.slice(0, 8).map(option => ({
      id: option.id,
      label: clipText(option.label, 120),
      action: option.action,
      ...(option.scope ? { scope: option.scope } : {}),
      ...(option.targetId ? { targetId: option.targetId } : {}),
      ...(option.previousSummary ? { previousSummary: clipText(option.previousSummary, 240) } : {}),
    })),
    expiresAt: action.expiresAt,
  }
}

export async function prepareRememberChange(input: RememberChangeInput, ctx: AgentContext): Promise<ToolResult> {
  if (process.env.ENABLE_LONG_TERM_MEMORY === 'false' || memoryDbUnavailable()) {
    return { success: false, output: '长期记忆当前不可用，未保存记忆。', error: 'MEMORY_DISABLED' }
  }
  const policy = ctx.memoryPolicy
  if (!policy || !policy.canRequestRemember || policy.candidateScopes.length === 0) {
    return { success: false, output: '当前会话不支持用户指定记住操作，或客户端尚未协商记忆确认能力。', error: 'MEMORY_CONFIRMATION_UNAVAILABLE' }
  }
  const summary = typeof input.content === 'string' ? input.content.trim() : ''
  if (!summary) return { success: false, output: '请提供要记住的具体内容。', error: 'INVALID_ARGS' }
  const memoryType = normalizeNodeType(input.type)
  const tags = cleanTags(input.tags)
  const importance = typeof input.importance === 'number' && Number.isFinite(input.importance)
    ? Math.max(0, Math.min(1, input.importance))
    : 0.85
  const targetId = typeof input.targetId === 'string' ? input.targetId.trim() : ''
  const now = Date.now()

  // Explicit correction / update flow
  if (targetId) {
    let found: { scope: MemoryScope; node: MemoryNode } | undefined
    for (const scope of policy.candidateScopes) {
      const node = await manager.getNode(targetId, makeMemoryContext(ctx, scope))
      if (node) {
        found = { scope, node }
        break
      }
    }
    if (!found) {
      return { success: false, output: `未在当前可修改范围中找到记忆 ${targetId}。`, error: 'MEMORY_NOT_FOUND' }
    }
    const updateOptionId = `update:${found.scope}:${found.node.id}`
    const options: MemoryChangeOption[] = [
      {
        id: updateOptionId,
        label: found.scope === 'global' ? '更新到所有会话（全局）' : '更新到本会话',
        action: 'update',
        scope: found.scope,
        targetId: found.node.id,
        expectedRevision: found.node.revision,
        previousSummary: found.node.summary,
        origin: found.node.origin,
      },
      { id: 'cancel', label: '取消', action: 'cancel' },
    ]
    const question = `确认更新${scopeLabel(found.scope)}的记忆？\n原内容：${found.node.summary}\n新内容：${summary}`
    const pendingAction: MemoryChangePendingAction = {
      type: 'memory_change',
      protocolVersion: 1,
      guardianEligible: false,
      operationId: randomUUID(),
      tenantId: ctx.tenantId,
      sessionId: ctx.sessionId,
      runId: ctx.rootRunId,
      toolCallId: ctx.currentToolCallId,
      action: 'update',
      summary,
      previousSummary: found.node.summary,
      memoryType,
      detail: input.detail ?? null,
      importance,
      tags,
      emotionalValence: input.emotionalValence,
      emotionalTrigger: input.emotionalTrigger,
      targetId: found.node.id,
      expectedRevision: found.node.revision,
      choices: options.map(o => o.id),
      options,
      reason: question,
      question,
      expiresAt: now + MEMORY_CHANGE_TTL_MS,
    }
    return { success: true, needsConfirmation: true, output: question, pendingAction }
  }

  // Determine allowed candidate scopes (never grant unauthorized requestedScope)
  const requestedScope = input.requestedScope === 'session' || input.requestedScope === 'global'
    ? input.requestedScope
    : undefined
  const candidateScopes: MemoryScope[] = requestedScope && policy.candidateScopes.includes(requestedScope)
    ? [requestedScope]
    : [...policy.candidateScopes]

  // Check duplicates / promotion candidates per scope
  const existingByScope = new Map<MemoryScope, MemoryNode>()
  for (const scope of candidateScopes) {
    const existing = await manager.findNodeBySummary(summary, makeMemoryContext(ctx, scope))
    if (existing) existingByScope.set(scope, existing)
  }

  // If every candidate scope already has this exact explicit memory, return idempotent receipt
  if (candidateScopes.length === 1) {
    const only = existingByScope.get(candidateScopes[0])
    if (only && only.origin === 'explicit') {
      return {
        success: true,
        output: `该条用户指定记忆已存在 (ID: ${only.id}，范围：${scopeLabel(candidateScopes[0])})，无需重复保存。`,
        metadata: {
          memoryMutation: {
            action: 'remember',
            id: only.id,
            summary: only.summary,
            scope: candidateScopes[0],
            origin: 'explicit',
            revision: only.revision,
            idempotent: true,
          },
        },
      }
    }
  }

  const options: MemoryChangeOption[] = []
  let actionKind: MemoryChangeAction = 'remember'
  let previousSummary: string | undefined
  for (const scope of candidateScopes) {
    const existing = existingByScope.get(scope)
    if (existing && existing.origin === 'explicit') {
      // Skip duplicating an already explicit record when another scope is still available
      continue
    }
    if (existing) {
      actionKind = 'update'
      previousSummary = existing.summary
      options.push({
        id: `promote:${scope}:${existing.id}`,
        label: scope === 'global' ? '改为用户指定（全局）' : '改为用户指定（本会话）',
        action: 'update',
        scope,
        targetId: existing.id,
        expectedRevision: existing.revision,
        previousSummary: existing.summary,
        origin: existing.origin,
      })
    } else {
      options.push({
        id: `remember:${scope}`,
        label: scope === 'global' ? '记住到所有会话（全局）' : '仅在本会话记住',
        action: 'remember',
        scope,
      })
    }
  }

  if (options.length === 0) {
    // All candidate scopes already hold an identical explicit memory
    const firstScope = candidateScopes[0]
    const existing = existingByScope.get(firstScope)!
    return {
      success: true,
      output: `该条用户指定记忆已存在 (ID: ${existing.id})，无需重复保存。`,
      metadata: {
        memoryMutation: {
          action: 'remember',
          id: existing.id,
          summary: existing.summary,
          scope: firstScope,
          origin: 'explicit',
          revision: existing.revision,
          idempotent: true,
        },
      },
    }
  }

  options.push({ id: 'cancel', label: '取消', action: 'cancel' })
  const question = actionKind === 'update'
    ? `检测到已有同内容记录，是否将其转为「用户指定记忆」？\n内容：${summary}`
    : options.length > 2
      ? `确认记住以下内容？请选择生效范围：\n${summary}`
      : `确认在${scopeLabel(options[0].scope!)}记住以下内容？\n${summary}`

  const pendingAction: MemoryChangePendingAction = {
    type: 'memory_change',
    protocolVersion: 1,
    guardianEligible: false,
    operationId: randomUUID(),
    tenantId: ctx.tenantId,
    sessionId: ctx.sessionId,
    runId: ctx.rootRunId,
    toolCallId: ctx.currentToolCallId,
    action: actionKind,
    summary,
    ...(previousSummary ? { previousSummary } : {}),
    memoryType,
    detail: input.detail ?? null,
    importance,
    tags,
    emotionalValence: input.emotionalValence,
    emotionalTrigger: input.emotionalTrigger,
    ...(requestedScope ? { requestedScope } : {}),
    choices: options.map(o => o.id),
    options,
    reason: question,
    question,
    expiresAt: now + MEMORY_CHANGE_TTL_MS,
  }
  return { success: true, needsConfirmation: true, output: question, pendingAction }
}

export async function prepareForgetChange(input: ForgetChangeInput, ctx: AgentContext): Promise<ToolResult> {
  if (process.env.ENABLE_LONG_TERM_MEMORY === 'false' || memoryDbUnavailable()) {
    return { success: false, output: '长期记忆当前不可用，未删除记忆。', error: 'MEMORY_DISABLED' }
  }
  const policy = ctx.memoryPolicy
  if (!policy || !policy.canRequestForget || policy.candidateScopes.length === 0) {
    return { success: false, output: '当前会话不支持用户指定忘记操作，或客户端尚未协商记忆确认能力。', error: 'MEMORY_CONFIRMATION_UNAVAILABLE' }
  }
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  const keyword = typeof input.keyword === 'string' && input.keyword.trim()
    ? input.keyword.trim()
    : typeof input.query === 'string' ? input.query.trim() : ''
  const now = Date.now()

  if (id) {
    let found: { scope: MemoryScope; node: MemoryNode } | undefined
    for (const scope of policy.candidateScopes) {
      const node = await manager.getNode(id, makeMemoryContext(ctx, scope))
      if (node) {
        found = { scope, node }
        break
      }
    }
    if (!found) {
      return { success: false, output: `记忆 ${id} 不存在于当前可管理的记忆范围，未执行删除。`, error: 'MEMORY_NOT_FOUND' }
    }
    const optionId = `forget:${found.scope}:${found.node.id}`
    const options: MemoryChangeOption[] = [
      {
        id: optionId,
        label: found.scope === 'global' ? '删除这条全局记忆' : '删除这条会话记忆',
        action: 'forget',
        scope: found.scope,
        targetId: found.node.id,
        expectedRevision: found.node.revision,
        previousSummary: found.node.summary,
        origin: found.node.origin,
      },
      { id: 'cancel', label: '取消', action: 'cancel' },
    ]
    const question = `确认忘记以下${scopeLabel(found.scope)}记忆？\n${found.node.summary}`
    const pendingAction: MemoryChangePendingAction = {
      type: 'memory_change',
      protocolVersion: 1,
      guardianEligible: false,
      operationId: randomUUID(),
      tenantId: ctx.tenantId,
      sessionId: ctx.sessionId,
      runId: ctx.rootRunId,
      toolCallId: ctx.currentToolCallId,
      action: 'forget',
      summary: found.node.summary,
      previousSummary: found.node.summary,
      memoryType: found.node.type,
      importance: found.node.importance,
      tags: found.node.tags ?? [],
      targetId: found.node.id,
      expectedRevision: found.node.revision,
      choices: options.map(o => o.id),
      options,
      reason: question,
      question,
      expiresAt: now + MEMORY_CHANGE_TTL_MS,
    }
    return { success: true, needsConfirmation: true, output: question, pendingAction }
  }

  if (!keyword) {
    return { success: false, output: '请提供要忘记的记忆 ID 或关键词。', error: 'INVALID_ARGS' }
  }

  const contexts = policy.candidateScopes.map((scope: MemoryScope) => makeMemoryContext(ctx, scope))
  const matches = await manager.listNodesInContexts({
    summaryContains: keyword,
    orderBy: 'timestamp',
    orderDir: 'DESC',
    limit: 5,
  }, contexts)

  if (matches.length === 0) {
    return { success: false, output: `未在当前可管理范围中找到包含「${keyword}」的记忆，未执行删除。`, error: 'MEMORY_NOT_FOUND' }
  }

  const options: MemoryChangeOption[] = matches.map(node => ({
    id: `forget:${node.scope}:${node.id}`,
    label: `删除（${node.scope === 'global' ? '全局' : '本会话'}）：${clipText(node.summary, 48)}`,
    action: 'forget',
    scope: node.scope,
    targetId: node.id,
    expectedRevision: node.revision,
    previousSummary: node.summary,
    origin: node.origin,
  }))
  options.push({ id: 'cancel', label: '取消', action: 'cancel' })

  const question = matches.length === 1
    ? `确认忘记以下${scopeLabel(matches[0].scope)}记忆？\n${matches[0].summary}`
    : `找到 ${matches.length} 条相关记忆，请选择要删除的 1 条（不会批量静默删除）：`

  const pendingAction: MemoryChangePendingAction = {
    type: 'memory_change',
    protocolVersion: 1,
    guardianEligible: false,
    operationId: randomUUID(),
    tenantId: ctx.tenantId,
    sessionId: ctx.sessionId,
    runId: ctx.rootRunId,
    toolCallId: ctx.currentToolCallId,
    action: 'forget',
    summary: matches[0].summary,
    previousSummary: matches[0].summary,
    memoryType: matches[0].type,
    importance: matches[0].importance,
    tags: matches[0].tags ?? [],
    ...(matches.length === 1 ? { targetId: matches[0].id, expectedRevision: matches[0].revision } : {}),
    choices: options.map(o => o.id),
    options,
    reason: question,
    question,
    expiresAt: now + MEMORY_CHANGE_TTL_MS,
  }
  return { success: true, needsConfirmation: true, output: question, pendingAction }
}

interface StoredOperationReceipt {
  action: MemoryChangeAction
  nodeId: string
  scope: MemoryScope
  sessionId: string
  origin: MemoryOrigin
  revision: number
  replayed: boolean
}

export async function commitMemoryChange(
  action: unknown,
  chosenOptionId: unknown,
  ctx: AgentContext,
): Promise<ToolResult> {
  if (!isMemoryChangePendingAction(action)) {
    return { success: false, output: '无效的记忆确认封存，未执行修改。', error: 'INVALID_MEMORY_CHANGE' }
  }
  if (action.tenantId !== ctx.tenantId || action.sessionId !== ctx.sessionId) {
    return { success: false, output: '记忆确认上下文与当前会话不匹配，未执行修改。', error: 'MEMORY_CONTEXT_MISMATCH' }
  }
  if (Date.now() > action.expiresAt) {
    return { success: false, output: '该记忆确认已过期，未执行任何修改；如仍需变更请重新发起。', error: 'MEMORY_CHANGE_EXPIRED' }
  }
  const choice = resolveMemoryChangeChoice(action, chosenOptionId)
  if (!choice) {
    return { success: false, output: '无效的记忆确认选项，未执行任何修改。', error: 'INVALID_MEMORY_CHANGE_OPTION' }
  }
  if (choice.action === 'cancel') {
    return { success: false, status: 'cancelled', output: '用户已取消本次记忆变更，未执行任何修改。', metadata: { cancelled: true } }
  }
  const targetScope = choice.scope
  if (targetScope !== 'session' && targetScope !== 'global') {
    return { success: false, output: '缺少有效的目标记忆范围，未执行修改。', error: 'INVALID_MEMORY_SCOPE' }
  }

  // Re-verify server switch, DB health, latest mode and live policy right before writing!
  if (process.env.ENABLE_LONG_TERM_MEMORY === 'false' || memoryDbUnavailable()) {
    return { success: false, output: '服务端已关闭长期记忆或记忆库不可用，未执行修改。', error: 'MEMORY_DISABLED' }
  }
  const latestSettings = await getSessionMemorySettings(ctx.tenantId, ctx.sessionId, ctx.toolProfile)
  if (latestSettings.mode !== 'explicit' && latestSettings.mode !== 'auto') {
    return { success: false, output: '长期记忆模式已关闭或变更，本次待确认记忆操作未执行。', error: 'MEMORY_POLICY_CHANGED' }
  }
  const livePolicy = ctx.memoryPolicy
  if (!livePolicy || !livePolicy.candidateScopes.includes(targetScope)) {
    return { success: false, output: '当前账号或会话无权修改该目标记忆范围，未执行修改。', error: 'MEMORY_SCOPE_FORBIDDEN' }
  }
  if ((choice.action === 'remember' || choice.action === 'update') && !livePolicy.canRequestRemember) {
    return { success: false, output: '当前会话未授权记住/更新记忆，未执行修改。', error: 'MEMORY_POLICY_CHANGED' }
  }
  if (choice.action === 'forget' && !livePolicy.canRequestForget) {
    return { success: false, output: '当前会话未授权忘记记忆，未执行修改。', error: 'MEMORY_POLICY_CHANGED' }
  }

  const targetSessionId = targetScope === 'session' ? ctx.sessionId : ''
  const targetCtx: MemoryContext = { tenantId: ctx.tenantId, sessionId: targetSessionId, scope: targetScope, origins: ALL_MEMORY_ORIGINS }
  const nowSec = Math.floor(Date.now() / 1000)

  const runTransactionalCommit = async (): Promise<{ receipt?: StoredOperationReceipt; notFound?: boolean; conflict?: MemoryRevisionConflict; unavailable?: boolean }> => {
    const db = await readyMemoryDb()
    if (!db) return { unavailable: true }
    const existingOp = await db.execute({
      sql: `SELECT action, node_id, scope, session_id, origin, revision
            FROM memory_operations WHERE tenant_id = ? AND operation_id = ?`,
      args: [ctx.tenantId, action.operationId],
    })
    if (existingOp.rows.length > 0) {
      const row = existingOp.rows[0]
      return {
        receipt: {
          action: String(row.action) as MemoryChangeAction,
          nodeId: String(row.node_id),
          scope: String(row.scope) as MemoryScope,
          sessionId: String(row.session_id),
          origin: String(row.origin) as MemoryOrigin,
          revision: Number(row.revision),
          replayed: true,
        },
      }
    }

    const tx = await db.transaction('write')
    try {
      let receipt: StoredOperationReceipt

        if (choice.action === 'remember') {
          const dup = await tx.execute({
            sql: `SELECT id, revision FROM memory_nodes
                  WHERE tenant_id = ? AND scope = ? AND session_id = ? AND summary = ? AND origin = 'explicit'
                  ORDER BY updated_at DESC LIMIT 1`,
            args: [ctx.tenantId, targetScope, targetSessionId, action.summary],
          })
          if (dup.rows.length > 0) {
            receipt = {
              action: 'remember',
              nodeId: String(dup.rows[0].id),
              scope: targetScope,
              sessionId: targetSessionId,
              origin: 'explicit',
              revision: Number(dup.rows[0].revision),
              replayed: false,
            }
          } else {
            const nodeId = randomUUID()
            await tx.execute({
              sql: `INSERT INTO memory_nodes (
                      id, tenant_id, scope, session_id, origin, revision, type,
                      timestamp, last_accessed, strength, importance,
                      summary, detail, emotional_valence, emotional_trigger,
                      source_session_id, decay_rate, last_strength_update,
                      created_at, updated_at
                    ) VALUES (?, ?, ?, ?, 'explicit', 1, ?, ?, ?, 1.0, ?, ?, ?, ?, ?, ?, 0.0, ?, ?, ?)`,
              args: [
                nodeId,
                ctx.tenantId,
                targetScope,
                targetSessionId,
                normalizeNodeType(action.memoryType),
                nowSec,
                nowSec,
                action.importance,
                action.summary,
                action.detail ?? null,
                action.emotionalValence ?? 0.0,
                action.emotionalTrigger ?? null,
                ctx.sessionId,
                nowSec,
                nowSec,
                nowSec,
              ],
            })
            for (const tag of action.tags) {
              await tx.execute({
                sql: 'INSERT OR IGNORE INTO memory_tags (tenant_id, name) VALUES (?, ?)',
                args: [ctx.tenantId, tag],
              })
              const tagRes = await tx.execute({
                sql: 'SELECT id FROM memory_tags WHERE tenant_id = ? AND name = ?',
                args: [ctx.tenantId, tag],
              })
              if (tagRes.rows.length > 0) {
                await tx.execute({
                  sql: 'INSERT OR IGNORE INTO memory_node_tags (node_id, tag_id) VALUES (?, ?)',
                  args: [nodeId, tagRes.rows[0].id],
                })
              }
            }
            receipt = {
              action: 'remember',
              nodeId,
              scope: targetScope,
              sessionId: targetSessionId,
              origin: 'explicit',
              revision: 1,
              replayed: false,
            }
          }
        } else if (choice.action === 'update') {
          const targetId = choice.targetId ?? action.targetId
          if (!targetId) {
            await tx.rollback()
            return { notFound: true }
          }
          const existing = await tx.execute({
            sql: `SELECT id, revision FROM memory_nodes
                  WHERE id = ? AND tenant_id = ? AND scope = ? AND session_id = ?`,
            args: [targetId, ctx.tenantId, targetScope, targetSessionId],
          })
          if (existing.rows.length === 0) {
            await tx.rollback()
            return { notFound: true }
          }
          const currentRevision = Number(existing.rows[0].revision)
          if (choice.expectedRevision !== undefined && currentRevision !== choice.expectedRevision) {
            await tx.rollback()
            return { conflict: new MemoryRevisionConflict() }
          }
          const nextRevision = currentRevision + 1
          await tx.execute({
            sql: `UPDATE memory_nodes
                  SET summary = ?, type = ?, detail = COALESCE(?, detail), importance = ?,
                      origin = 'explicit', decay_rate = 0.0, revision = ?, updated_at = ?
                  WHERE id = ? AND tenant_id = ? AND scope = ? AND session_id = ? AND revision = ?`,
            args: [
              action.summary,
              normalizeNodeType(action.memoryType),
              action.detail ?? null,
              action.importance,
              nextRevision,
              nowSec,
              targetId,
              ctx.tenantId,
              targetScope,
              targetSessionId,
              currentRevision,
            ],
          })
          if (action.tags.length > 0) {
            await tx.execute({ sql: 'DELETE FROM memory_node_tags WHERE node_id = ?', args: [targetId] })
            for (const tag of action.tags) {
              await tx.execute({
                sql: 'INSERT OR IGNORE INTO memory_tags (tenant_id, name) VALUES (?, ?)',
                args: [ctx.tenantId, tag],
              })
              const tagRes = await tx.execute({
                sql: 'SELECT id FROM memory_tags WHERE tenant_id = ? AND name = ?',
                args: [ctx.tenantId, tag],
              })
              if (tagRes.rows.length > 0) {
                await tx.execute({
                  sql: 'INSERT OR IGNORE INTO memory_node_tags (node_id, tag_id) VALUES (?, ?)',
                  args: [targetId, tagRes.rows[0].id],
                })
              }
            }
          }
          receipt = {
            action: 'update',
            nodeId: targetId,
            scope: targetScope,
            sessionId: targetSessionId,
            origin: 'explicit',
            revision: nextRevision,
            replayed: false,
          }
        } else {
          // forget
          const targetId = choice.targetId ?? action.targetId
          if (!targetId) {
            await tx.rollback()
            return { notFound: true }
          }
          const existing = await tx.execute({
            sql: `SELECT id, origin, revision FROM memory_nodes
                  WHERE id = ? AND tenant_id = ? AND scope = ? AND session_id = ?`,
            args: [targetId, ctx.tenantId, targetScope, targetSessionId],
          })
          if (existing.rows.length === 0) {
            await tx.rollback()
            return { notFound: true }
          }
          const currentRevision = Number(existing.rows[0].revision)
          const currentOrigin = String(existing.rows[0].origin) as MemoryOrigin
          if (choice.expectedRevision !== undefined && currentRevision !== choice.expectedRevision) {
            await tx.rollback()
            return { conflict: new MemoryRevisionConflict() }
          }
          await tx.execute({
            sql: `DELETE FROM memory_nodes
                  WHERE id = ? AND tenant_id = ? AND scope = ? AND session_id = ? AND revision = ?`,
            args: [targetId, ctx.tenantId, targetScope, targetSessionId, currentRevision],
          })
          receipt = {
            action: 'forget',
            nodeId: targetId,
            scope: targetScope,
            sessionId: targetSessionId,
            origin: currentOrigin,
            revision: currentRevision,
            replayed: false,
          }
        }

        await tx.execute({
          sql: `INSERT INTO memory_operations (
                  tenant_id, operation_id, action, node_id, scope, session_id, origin, revision, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            ctx.tenantId,
            action.operationId,
            receipt.action,
            receipt.nodeId,
            receipt.scope,
            receipt.sessionId,
            receipt.origin,
            receipt.revision,
            nowSec,
          ],
        })
        await tx.commit()
        return { receipt }
      } catch (error) {
        if (!tx.closed) {
          try { await tx.rollback() } catch { /* ignore */ }
        }
        throw error
      }
  }

  const needsDeletionCoordination = choice.action === 'forget'
    || (choice.action === 'update' && typeof choice.previousSummary === 'string' && choice.previousSummary !== action.summary)

  const outcome = needsDeletionCoordination
    ? await coordinateMemoryDeletion(targetCtx, async () => {
        const result = await runTransactionalCommit()
        return {
          value: result,
          summary: result.receipt && !result.receipt.replayed ? (choice.previousSummary ?? action.summary) : undefined,
        }
      })
    : await runTransactionalCommit()

  if (outcome.unavailable) {
    return { success: false, output: '记忆库当前不可用，未执行任何修改。', error: 'MEMORY_DISABLED' }
  }

  if (outcome.notFound) {
    return { success: false, output: '目标记忆已不存在，未执行任何修改。', error: 'MEMORY_NOT_FOUND' }
  }
  if (outcome.conflict) {
    return { success: false, output: '目标记忆已被其他操作更新（版本冲突），未执行修改；请重新查看后再操作。', error: 'MEMORY_REVISION_CONFLICT' }
  }
  const receipt = outcome.receipt!
  const effectiveSummary = receipt.action === 'forget' ? (choice.previousSummary ?? action.summary) : action.summary
  const message = receipt.action === 'remember'
    ? `✅ 已在${scopeLabel(receipt.scope)}保存用户指定记忆 (ID: ${receipt.nodeId}): ${effectiveSummary}`
    : receipt.action === 'update'
      ? `✅ 已在${scopeLabel(receipt.scope)}更新用户指定记忆 (ID: ${receipt.nodeId}，v${receipt.revision}): ${effectiveSummary}`
      : `✅ 已从${scopeLabel(receipt.scope)}忘记记忆 (ID: ${receipt.nodeId}): ${effectiveSummary}`

  return {
    success: true,
    output: message,
    metadata: {
      memoryMutation: {
        action: receipt.action,
        id: receipt.nodeId,
        summary: effectiveSummary,
        ...(receipt.action === 'update' && choice.previousSummary ? { previousSummary: choice.previousSummary } : {}),
        scope: receipt.scope,
        origin: receipt.origin,
        revision: receipt.revision,
        operationId: action.operationId,
        ...(receipt.replayed ? { idempotent: true } : {}),
      },
    },
  }
}
