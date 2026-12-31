import type { FastifyInstance, FastifyRequest } from 'fastify'
import { MemoryRevisionConflict, SQLiteMemoryManager } from '../../../storage/memory/memory-manager.js'
import { ALL_MEMORY_ORIGINS, AUTOMATIC_ORIGINS, type MemoryContext, type MemoryEdgeType, type MemoryNode, type MemoryNodeType, type MemoryOrigin, type MemoryScope } from '../../../storage/memory/types.js'
import { readyMemoryDb } from '../../../storage/memory/db.js'
import { success, fail, paginateArray } from '../response.js'
import { getRequestToolProfile } from '../tool-profile.js'
import {
  getSessionMemorySettings,
  setSessionMemoryScope,
  getMemoryPreferences,
  setMemoryPreferences,
  setMemoryPolicyPreferences,
  setSessionMemoryEnabled,
  MemoryPolicyUpgradeRequired,
  MemoryPolicyValidationError,
  MemoryPolicyModeConflict,
  type MemoryPreferences,
} from '../../../storage/memory/settings.js'
import { MEMORY_POLICY_VERSION } from '../../../middleware/memory/policy.js'
import { ERROR_FORBIDDEN, hasRoleAccess, requireRoles } from '../../../auth/guards.js'

const manager = new SQLiteMemoryManager()

type ScopeInput = { scope?: string; sessionId?: string }
const getTenantId = (req: FastifyRequest) => (req as any).authContext?.tenantId ?? 'default'

function requestedMemoryPolicyVersion(req: FastifyRequest): number | undefined {
  const raw = req.headers['x-aether-memory-policy-version']
    ?? (req.query as Record<string, unknown> | undefined)?.memoryPolicyVersion
    ?? (req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>).memoryPolicyVersion
      : undefined)
  if (raw === undefined || raw === null || raw === '') return undefined
  const value = Array.isArray(raw) ? raw[0] : raw
  if (value === 1 || value === '1') return MEMORY_POLICY_VERSION
  return Number.NaN
}

function isV1PolicyClient(req: FastifyRequest): boolean {
  return requestedMemoryPolicyVersion(req) === MEMORY_POLICY_VERSION
}

function parseExpectedRevision(value: unknown): number | undefined | null {
  if (value === undefined) return undefined
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 1 ? value : null
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null
  }
  return null
}

function canManageGlobalExplicit(req: FastifyRequest): boolean {
  return hasRoleAccess((req as any).authContext, 'admin', 'tenant-admin')
}

function denyGlobalExplicit(reply: any) {
  return reply.code(200).send(fail(ERROR_FORBIDDEN, '权限不足：全局用户指定记忆需要租户管理员权限。'))
}

/** Resolve one explicit visibility boundary at the HTTP edge. */
function resolveContext(
  req: FastifyRequest,
  input: ScopeInput = {},
  options?: { v1?: boolean; originFilter?: unknown },
):
  | { context: MemoryContext; scope: MemoryScope; sessionId: string }
  | { error: string } {
  const rawScope = input.scope ?? 'global'
  if (rawScope !== 'global' && rawScope !== 'session') return { error: 'scope must be global or session' }
  const scope = rawScope as MemoryScope
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
  if (scope === 'session' && !sessionId) return { error: 'sessionId is required when scope=session' }
  let origins: readonly MemoryOrigin[] = AUTOMATIC_ORIGINS
  if (options?.v1) {
    const rawOrigin = options.originFilter
    if (rawOrigin !== undefined && rawOrigin !== '' && rawOrigin !== 'all') {
      if (typeof rawOrigin !== 'string' || !ALL_MEMORY_ORIGINS.includes(rawOrigin as MemoryOrigin)) {
        return { error: 'origin must be legacy, automatic, explicit, or all' }
      }
      origins = [rawOrigin as MemoryOrigin]
    } else {
      origins = ALL_MEMORY_ORIGINS
    }
  }
  return {
    scope,
    sessionId,
    context: { tenantId: getTenantId(req), sessionId: scope === 'session' ? sessionId : '', scope, origins },
  }
}

function badScope(reply: any, message: string) {
  return reply.code(400).send(fail(40000, message))
}

function preferencesResponse<T extends MemoryPreferences>(settings: T) {
  return { ...settings, memoryPolicyVersion: MEMORY_POLICY_VERSION }
}

function nodeResponse(node: MemoryNode, v1 = false) {
  const { origin, revision, ...legacy } = node
  return {
    ...legacy,
    ...(v1 ? { origin, revision } : {}),
    // Keep the old key/value shape available to existing Aether clients.
    key: node.type,
    value: node.summary,
    updated_at: node.updatedAt,
    scope: node.scope ?? 'global',
  }
}

function edgeResponse(edge: any) {
  return { ...edge, source: edge.sourceNodeId, target: edge.targetNodeId, scope: edge.scope ?? 'global' }
}

const NODE_TYPES: MemoryNodeType[] = ['preference', 'decision', 'fact', 'lesson', 'narrative', 'milestone']
function parsePage(value: unknown, fallback: number, max: number) {
  const n = value === undefined || value === '' ? fallback : Number(value)
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : null
}
function parseImportance(value: unknown) {
  if (value === undefined) return undefined
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null
}
function cleanTags(value: unknown): string[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(tag => typeof tag !== 'string')) return null
  return Array.from(new Set(value.map(tag => tag.trim()).filter(Boolean))).slice(0, 100)
}

async function scopedNode(id: string, ctx: MemoryContext) {
  return manager.getNode(id, ctx)
}

export async function memoryRoutes(fastify: FastifyInstance) {
  fastify.addHook('preHandler', async (request, reply) => {
    // Keep the two legacy preference routes available to report saved choices.
    // Match the registered route (including any prefix), not an ID supplied by a client.
    const route = request.routeOptions.url
    if (process.env.ENABLE_LONG_TERM_MEMORY === 'false' &&
        !route?.endsWith('/memory/preferences') && !route?.endsWith('/memory/settings')) {
      return reply.code(409).send(fail(40900, '服务端已关闭长期记忆，请在服务端启用后重试。', { reason: 'MEMORY_DISABLED_BY_SERVER' }))
    }
    if (!await readyMemoryDb()) return reply.code(503).send(fail(50300, '记忆库暂不可用，请检查引擎日志并重启后重试。'))
  })

  fastify.get('/memory/preferences', async (request, reply) => {
    return reply.code(200).send(success(preferencesResponse(await getMemoryPreferences(getTenantId(request)))))
  })

  fastify.put<{ Body: { memoryPolicyVersion?: number; mode?: string; globalEnabled?: boolean; sessionDefaultEnabled?: boolean } }>('/memory/preferences', { preHandler: requireRoles('admin', 'tenant-admin') }, async (request, reply) => {
    const body = request.body
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return badScope(reply, '记忆默认设置必须包含有效的布尔值')
    }
    const v1 = isV1PolicyClient(request)
    if (v1) {
      const { memoryPolicyVersion: _v, ...patch } = body as Record<string, unknown>
      const keys = Object.keys(patch)
      if (!keys.length || keys.some(key => key !== 'mode' && key !== 'globalEnabled' && key !== 'sessionDefaultEnabled') ||
        (patch.mode !== undefined && patch.mode !== 'off' && patch.mode !== 'explicit' && patch.mode !== 'auto') ||
        (patch.globalEnabled !== undefined && typeof patch.globalEnabled !== 'boolean') ||
        (patch.sessionDefaultEnabled !== undefined && typeof patch.sessionDefaultEnabled !== 'boolean')) {
        return badScope(reply, '记忆模式设置参数无效')
      }
      if (process.env.ENABLE_LONG_TERM_MEMORY === 'false' &&
          (patch.globalEnabled === true || patch.mode === 'explicit' || patch.mode === 'auto')) {
        return reply.code(409).send(fail(40900, '服务端已关闭长期记忆，请在服务端启用后重试。', {
          reason: 'MEMORY_DISABLED_BY_SERVER', ...preferencesResponse(await getMemoryPreferences(getTenantId(request))),
        }))
      }
      try {
        const updated = await setMemoryPolicyPreferences(getTenantId(request), patch as { mode?: 'off' | 'explicit' | 'auto'; globalEnabled?: boolean; sessionDefaultEnabled?: boolean })
        return reply.code(200).send(success(preferencesResponse(updated)))
      } catch (error) {
        if (error instanceof MemoryPolicyValidationError) return badScope(reply, error.message)
        throw error
      }
    }
    const patch = body
    if (Object.keys(patch).length === 0 ||
      Object.keys(patch).some(key => key !== 'globalEnabled' && key !== 'sessionDefaultEnabled') ||
      (patch.globalEnabled !== undefined && typeof patch.globalEnabled !== 'boolean') ||
      (patch.sessionDefaultEnabled !== undefined && typeof patch.sessionDefaultEnabled !== 'boolean')) {
      return badScope(reply, '记忆默认设置必须包含有效的布尔值')
    }
    if (process.env.ENABLE_LONG_TERM_MEMORY === 'false' && patch.globalEnabled === true) {
      return reply.code(409).send(fail(40900, '服务端已关闭长期记忆，请在服务端启用后重试。', {
        reason: 'MEMORY_DISABLED_BY_SERVER', ...preferencesResponse(await getMemoryPreferences(getTenantId(request))),
      }))
    }
    try {
      return reply.code(200).send(success(preferencesResponse(await setMemoryPreferences(getTenantId(request), patch))))
    } catch (error) {
      if (error instanceof MemoryPolicyUpgradeRequired) return reply.code(409).send(fail(40900, error.message))
      throw error
    }
  })

  // Per-session overrides do not control tenant-global memory or chat history.
  fastify.get<{ Querystring: { sessionId?: string } }>('/memory/settings', async (request, reply) => {
    const sessionId = String(request.query.sessionId ?? '').trim()
    if (!sessionId) return badScope(reply, 'sessionId is required')
    const settings = await getSessionMemorySettings(getTenantId(request), sessionId, getRequestToolProfile(request))
    return reply.code(200).send(success({ sessionId, ...preferencesResponse(settings) }))
  })

  fastify.put<{ Body: { sessionId?: string; memoryScope?: string; sessionEnabled?: boolean | null; memoryPolicyVersion?: number } }>('/memory/settings', async (request, reply) => {
    const sessionId = String(request.body?.sessionId ?? '').trim()
    const memoryScope = request.body?.memoryScope
    const hasSessionToggle = Object.prototype.hasOwnProperty.call(request.body ?? {}, 'sessionEnabled')
    const sessionEnabled = request.body?.sessionEnabled
    const v1 = isV1PolicyClient(request)
    if (!sessionId) return badScope(reply, 'sessionId is required')
    if (hasSessionToggle && memoryScope !== undefined) return badScope(reply, '请使用会话记忆开关或旧版范围字段，不能同时提交')
    if (v1 && !hasSessionToggle) return badScope(reply, 'sessionEnabled 必须为布尔值或 null')
    if (hasSessionToggle ? sessionEnabled !== null && typeof sessionEnabled !== 'boolean'
      : memoryScope !== 'off' && memoryScope !== 'global' && memoryScope !== 'session') {
      return badScope(reply, 'sessionEnabled 必须为布尔值或 null')
    }
    if (process.env.ENABLE_LONG_TERM_MEMORY === 'false' && (hasSessionToggle ? sessionEnabled === true : memoryScope !== 'off')) {
      const settings = await getSessionMemorySettings(getTenantId(request), sessionId, getRequestToolProfile(request))
      return reply.code(409).send(fail(40900, '服务端已关闭长期记忆，请在服务端启用后重试。', {
        reason: 'MEMORY_DISABLED_BY_SERVER', sessionId, ...preferencesResponse(settings),
      }))
    }
    try {
      if (hasSessionToggle) await setSessionMemoryEnabled(getTenantId(request), sessionId, sessionEnabled!, { allowPolicyMode: v1 })
      else await setSessionMemoryScope(getTenantId(request), sessionId, memoryScope as 'off' | 'global' | 'session')
    } catch (err: any) {
      if (err instanceof MemoryPolicyModeConflict) {
        const settings = await getSessionMemorySettings(getTenantId(request), sessionId, getRequestToolProfile(request))
        return reply.code(409).send(fail(40900, err.message, { reason: err.reason, sessionId, ...preferencesResponse(settings) }))
      }
      const status = Number(err?.statusCode ?? 40900)
      return reply.code(status >= 400 && status < 600 ? status : 409).send(fail(status, err?.message ?? 'Unable to update memory settings'))
    }
    const settings = await getSessionMemorySettings(getTenantId(request), sessionId, getRequestToolProfile(request))
    return reply.code(200).send(success({ sessionId, ...preferencesResponse(settings) }))
  })

  fastify.post<{ Querystring: ScopeInput; Body: { key: string; value: string; sessionId?: string; scope?: string } }>('/memory/remember', async (request, reply) => {
    const { key, value, scope, sessionId } = request.body ?? ({} as any)
    if (!key || typeof value !== 'string') return badScope(reply, 'key and value are required')
    const resolved = resolveContext(request, { scope: scope ?? request.query.scope, sessionId: sessionId ?? request.query.sessionId })
    if ('error' in resolved) return badScope(reply, resolved.error)
    const node = await manager.createNode(
      {
        type: 'fact',
        summary: `${key}: ${value}`,
        importance: 0.7,
        sourceSessionId: sessionId ?? null,
        tags: ['memory_remember', key],
      },
      resolved.context,
    )
    return reply.code(200).send(success({ success: true, id: node.id, scope: resolved.scope, sessionId: resolved.sessionId }))
  })

  fastify.get<{ Params: { key: string }; Querystring: { sessionId?: string; scope?: string } }>(
    '/memory/recall/:key',
    async (request, reply) => {
      const resolved = resolveContext(request, request.query)
      if ('error' in resolved) return badScope(reply, resolved.error)
      const nodes = await manager.recallByTags([request.params.key], resolved.context)
      const value = nodes.length > 0 ? nodes[0].summary.replace(`${request.params.key}: `, '') : null
      return reply.code(200).send(success({ key: request.params.key, value, scope: resolved.scope, sessionId: resolved.sessionId }))
    },
  )

  fastify.get<{ Querystring: { sessionId?: string; scope?: string; origin?: string; memoryPolicyVersion?: string; current?: number; pageSize?: number } }>('/memory/list', async (request, reply) => {
    const v1 = isV1PolicyClient(request)
    const resolved = resolveContext(request, request.query, { v1, originFilter: request.query.origin })
    if ('error' in resolved) return badScope(reply, resolved.error)
    const current = parsePage(request.query.current, 1, 1_000_000)
    const pageSize = parsePage(request.query.pageSize, 50, 500)
    if (current === null || pageSize === null) return badScope(reply, 'current and pageSize must be positive integers (pageSize <= 500)')
    const keyword = (request.query as any).keyword
    const type = (request.query as any).type
    if (type !== undefined && type !== 'all' && (!NODE_TYPES.includes(type) || typeof type !== 'string')) return badScope(reply, 'type is invalid')
    const filter: any = { orderBy: 'timestamp', orderDir: 'DESC', limit: pageSize, offset: (current - 1) * pageSize, keyword }
    // pagination is applied directly in SQL; no in-memory truncation
    if (type && type !== 'all') filter.types = [type]
    // Keep the two statements sequential for local libsql builds that do not
    // support overlapping cursor reads when an OFFSET is bound.
    const nodes = await manager.listNodes(filter, resolved.context)
    const total = await manager.countNodes(filter, resolved.context)
    // Nodes are already sliced by SQL; avoid applying the page offset a second
    // time in paginateArray (which would empty pages after the first one).
    return reply.code(200).send({ ...paginateArray(nodes.map(node => nodeResponse(node, v1))), pagination: { current, pageSize, total, totalPages: Math.ceil(total / pageSize) } })
  })

  // Settings-facing CRUD endpoint.  The existing /memory/remember endpoint is
  // intentionally kept as a compatibility shorthand for tool callers.
  fastify.post<{ Querystring: ScopeInput; Body: { summary?: string; detail?: string | null; type?: MemoryNodeType; importance?: number; tags?: string[]; scope?: string; sessionId?: string; explicit?: boolean; memoryPolicyVersion?: number; origin?: unknown; revision?: unknown } }>('/memory/nodes', async (request, reply) => {
    const body = request.body ?? ({} as any)
    const v1 = isV1PolicyClient(request)
    if (v1 && (Object.prototype.hasOwnProperty.call(body, 'origin') || Object.prototype.hasOwnProperty.call(body, 'revision'))) {
      return badScope(reply, 'origin 和 revision 由引擎维护，不能由客户端直接指定')
    }
    if (v1 && body.explicit !== undefined && typeof body.explicit !== 'boolean') {
      return badScope(reply, 'explicit must be a boolean')
    }
    const resolved = resolveContext(request, { scope: body.scope ?? request.query.scope, sessionId: body.sessionId ?? request.query.sessionId }, { v1 })
    if ('error' in resolved) return badScope(reply, resolved.error)
    const summary = typeof body.summary === 'string' ? body.summary.trim() : ''
    if (!summary) return badScope(reply, 'summary is required')
    const type = body.type ?? 'fact'
    if (!NODE_TYPES.includes(type)) return badScope(reply, 'type is invalid')
    const importance = parseImportance(body.importance)
    if (importance === null) return badScope(reply, 'importance must be between 0 and 1')
    if (body.detail !== undefined && body.detail !== null && typeof body.detail !== 'string') return badScope(reply, 'detail must be a string or null')
    const tags = cleanTags(body.tags)
    if (tags === null) return badScope(reply, 'tags must be an array of strings')
    const input = { type, summary, detail: body.detail ?? null, importance: importance ?? 0.5, tags }
    if (v1 && body.explicit === true) {
      if (resolved.scope === 'global' && !canManageGlobalExplicit(request)) return denyGlobalExplicit(reply)
      const node = await manager.createExplicitNode(input, resolved.context)
      return reply.code(201).send(success(nodeResponse(node, true), '创建成功'))
    }
    const node = await manager.createNode(input, resolved.context)
    return reply.code(201).send(success(nodeResponse(node, v1), '创建成功'))
  })

  fastify.post<{ Params: { id: string }; Querystring: ScopeInput; Body: { scope?: string; sessionId?: string; expectedRevision?: number; memoryPolicyVersion?: number } }>('/memory/nodes/:id/promote', async (request, reply) => {
    if (!isV1PolicyClient(request)) return badScope(reply, '提升为用户指定记忆需要声明 memoryPolicyVersion=1')
    const body = request.body ?? ({} as any)
    const expectedRevision = parseExpectedRevision(body.expectedRevision)
    if (expectedRevision === undefined || expectedRevision === null) {
      return badScope(reply, 'expectedRevision 必须为正整数')
    }
    const resolved = resolveContext(request, { scope: body.scope ?? request.query.scope, sessionId: body.sessionId ?? request.query.sessionId }, { v1: true })
    if ('error' in resolved) return badScope(reply, resolved.error)
    if (resolved.scope === 'global' && !canManageGlobalExplicit(request)) return denyGlobalExplicit(reply)
    try {
      const promoted = await manager.promoteNodeToExplicit(request.params.id, resolved.context, expectedRevision)
      if (!promoted) return reply.code(404).send(fail(40400, 'Memory not found'))
      return reply.code(200).send(success(nodeResponse(promoted, true)))
    } catch (error) {
      if (error instanceof MemoryRevisionConflict) {
        return reply.code(409).send(fail(40900, error.message, { reason: 'MEMORY_REVISION_CONFLICT' }))
      }
      throw error
    }
  })

  fastify.get<{ Params: { id: string }; Querystring: ScopeInput }>('/memory/nodes/:id', async (request, reply) => {
    const v1 = isV1PolicyClient(request)
    const resolved = resolveContext(request, request.query, { v1 })
    if ('error' in resolved) return badScope(reply, resolved.error)
    const node = await scopedNode(request.params.id, resolved.context)
    if (!node) return reply.code(404).send(fail(40400, 'Memory not found'))
    return reply.code(200).send(success(nodeResponse(node, v1)))
  })

  fastify.get<{ Params: { id: string }; Querystring: ScopeInput }>('/memory/:id', async (request, reply) => {
    const v1 = isV1PolicyClient(request)
    const resolved = resolveContext(request, request.query, { v1 })
    if ('error' in resolved) return badScope(reply, resolved.error)
    const node = await scopedNode(request.params.id, resolved.context)
    if (!node) return reply.code(404).send(fail(40400, 'Memory not found'))
    return reply.code(200).send(success(nodeResponse(node, v1)))
  })

  fastify.get<{ Querystring: { sessionId?: string; scope?: string; origin?: string } }>('/memory/graph', async (request, reply) => {
    const v1 = isV1PolicyClient(request)
    const resolved = resolveContext(request, request.query, { v1, originFilter: request.query.origin })
    if ('error' in resolved) return badScope(reply, resolved.error)
    const nodes = await manager.listNodes({ limit: 1000 }, resolved.context)
    const nodeIds = new Set(nodes.map(node => node.id))
    const edgeMap = new Map<string, any>()
    // Both endpoints must be in this scope; this also protects old databases
    // that may contain an incorrectly scoped edge.
    for (const node of nodes) {
      const edges = await manager.getEdges(node.id, resolved.context)
      for (const edge of edges) {
        if (nodeIds.has(edge.sourceNodeId) && nodeIds.has(edge.targetNodeId)) edgeMap.set(edge.id, edgeResponse(edge))
      }
    }
    return reply.code(200).send(success({ nodes: nodes.map(node => nodeResponse(node, v1)), edges: [...edgeMap.values()], scope: resolved.scope, sessionId: resolved.sessionId }))
  })

  fastify.delete<{ Params: { id: string }; Querystring: { sessionId?: string; scope?: string; expectedRevision?: string }; Body?: { expectedRevision?: number; memoryPolicyVersion?: number } }>('/memory/:id', async (request, reply) => {
    const v1 = isV1PolicyClient(request)
    const resolved = resolveContext(request, request.query, { v1 })
    if ('error' in resolved) return badScope(reply, resolved.error)
    const rawExpected = request.body && typeof request.body === 'object' ? request.body.expectedRevision : request.query.expectedRevision
    const expectedRevision = v1 ? parseExpectedRevision(rawExpected) : undefined
    if (expectedRevision === null) return badScope(reply, 'expectedRevision 必须为正整数')
    const existing = await scopedNode(request.params.id, resolved.context)
    if (!existing) return reply.code(404).send(fail(40400, 'Memory not found'))
    if (v1 && resolved.scope === 'global' && existing.origin === 'explicit' && !canManageGlobalExplicit(request)) {
      return denyGlobalExplicit(reply)
    }
    try {
      await manager.deleteNode(request.params.id, resolved.context, expectedRevision)
    } catch (error) {
      if (error instanceof MemoryRevisionConflict) {
        return reply.code(409).send(fail(40900, error.message, { reason: 'MEMORY_REVISION_CONFLICT' }))
      }
      throw error
    }
    return reply.code(200).send(success({ success: true, id: request.params.id }))
  })

  fastify.put<{
    Params: { id: string }
    Querystring: { sessionId?: string; scope?: string }
    Body: { summary?: string; type?: MemoryNodeType; importance?: number; detail?: string | null; tags?: string[]; scope?: unknown; expectedRevision?: number; origin?: unknown; memoryPolicyVersion?: number }
  }>('/memory/:id', async (request, reply) => {
    const v1 = isV1PolicyClient(request)
    const resolved = resolveContext(request, request.query, { v1 })
    if ('error' in resolved) return badScope(reply, resolved.error)
    const body = request.body ?? ({} as any)
    if (Object.prototype.hasOwnProperty.call(body, 'scope') || Object.prototype.hasOwnProperty.call(body, 'sessionId')) return badScope(reply, 'scope and sessionId cannot be changed in an update; use the request scope')
    if (v1 && Object.prototype.hasOwnProperty.call(body, 'origin')) return badScope(reply, 'origin 不能通过普通编辑修改，请使用显式提升接口')
    const expectedRevision = v1 ? parseExpectedRevision(body.expectedRevision) : undefined
    if (expectedRevision === null) return badScope(reply, 'expectedRevision 必须为正整数')
    const existing = await scopedNode(request.params.id, resolved.context)
    if (!existing) return reply.code(404).send(fail(40400, 'Memory not found'))
    if (v1 && resolved.scope === 'global' && existing.origin === 'explicit' && !canManageGlobalExplicit(request)) {
      return denyGlobalExplicit(reply)
    }
    if (body.summary !== undefined && (typeof body.summary !== 'string' || !body.summary.trim())) return badScope(reply, 'summary must be a non-empty string')
    if (body.type !== undefined && !NODE_TYPES.includes(body.type)) return badScope(reply, 'type is invalid')
    const importance = parseImportance(body.importance)
    if (importance === null) return badScope(reply, 'importance must be between 0 and 1')
    if (body.detail !== undefined && body.detail !== null && typeof body.detail !== 'string') return badScope(reply, 'detail must be a string or null')
    const tags = cleanTags(body.tags)
    if (tags === null) return badScope(reply, 'tags must be an array of strings')
    const { summary, type, detail } = body
    try {
      const updated = await manager.updateNode(
        request.params.id,
        { summary: typeof summary === 'string' ? summary.trim() : summary, type, importance: importance ?? undefined, detail, tags: body.tags === undefined ? undefined : tags },
        resolved.context,
        expectedRevision,
      )
      if (!updated) return reply.code(404).send(fail(40400, 'Memory not found'))
      return reply.code(200).send(success(nodeResponse(updated, v1)))
    } catch (error) {
      if (error instanceof MemoryRevisionConflict) {
        return reply.code(409).send(fail(40900, error.message, { reason: 'MEMORY_REVISION_CONFLICT' }))
      }
      throw error
    }
  })

  fastify.post<{
    Querystring: ScopeInput
    Body: { sourceId: string; targetId: string; type: MemoryEdgeType; description?: string; strength?: number; scope?: string; sessionId?: string }
  }>('/memory/link', async (request, reply) => {
    const body = request.body ?? ({} as any)
    const resolved = resolveContext(request, { scope: body.scope ?? request.query.scope, sessionId: body.sessionId ?? request.query.sessionId })
    if ('error' in resolved) return badScope(reply, resolved.error)
    if (!body.sourceId || !body.targetId || body.sourceId === body.targetId) return badScope(reply, 'sourceId and targetId must be different')
    const [source, target] = await Promise.all([scopedNode(body.sourceId, resolved.context), scopedNode(body.targetId, resolved.context)])
    if (!source || !target) return reply.code(404).send(fail(40400, 'Both memory nodes must exist in the requested scope'))
    try {
      const edge = await manager.createEdge({ sourceNodeId: body.sourceId, targetNodeId: body.targetId, type: body.type, strength: body.strength, description: body.description ?? '用户手动关联' }, resolved.context)
      return reply.code(200).send(success({ success: true, id: edge.id, edge: edgeResponse(edge) }))
    } catch (err: any) {
      return reply.code(400).send(fail(40000, err?.message ?? 'Unable to link memories'))
    }
  })

  fastify.post<{ Querystring: ScopeInput; Body: { scope?: string; sessionId?: string } }>('/memory/consolidate', async (request, reply) => {
    const body = request.body ?? ({} as any)
    const resolved = resolveContext(request, { scope: body.scope ?? request.query.scope, sessionId: body.sessionId ?? request.query.sessionId })
    if ('error' in resolved) return badScope(reply, resolved.error)
    const decayed = await manager.decayNodes(resolved.context)
    const report = await manager.consolidate(resolved.context)
    const parsedThreshold = Number.parseFloat(process.env.MEMORY_DECAY_THRESHOLD || '0.05')
    const threshold = Number.isFinite(parsedThreshold) ? parsedThreshold : 0.05
    const weakNodes = await manager.listNodes({ maxStrength: threshold, limit: 1000 }, resolved.context)
    return reply.code(200).send(success({ success: true, message: '记忆衰减与整理已完成', decayed, report, forgottenCandidates: weakNodes.filter(node => node.type !== 'preference' && node.type !== 'decision').map(node => ({ id: node.id, summary: node.summary, strength: node.strength })), scope: resolved.scope, sessionId: resolved.sessionId }))
  })
}
