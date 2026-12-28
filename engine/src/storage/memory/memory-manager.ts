import { getMemoryDb } from './db.js'
import type { Client, InValue } from '@libsql/client'
import type { MemoryManager, MemoryNode, MemoryEdge, MemoryGraphMeta, MemoryContext, MemoryScope, MemoryOrigin, MemoryNodeType, MemoryEdgeType, MemoryNodeFilter, CreateMemoryNodeInput, UpdateMemoryNodeInput, CreateMemoryEdgeInput } from './types.js'
import { normalizeContext, scoped, scopeBoundary, visibleEdges } from './scope.js'
import { v4 as uuidv4 } from 'uuid'
import { coordinateMemoryDeletion } from './extraction-coordinator.js'

type Executor = Pick<Client, 'execute'>

export class MemoryRevisionConflict extends Error {
  constructor() { super('记忆已变更或不可用，请重新确认。') }
}

function mutationTarget(id: string, ctx: Required<MemoryContext>, expectedRevision?: number) {
  const s = scoped('', ctx)
  if (expectedRevision !== undefined) {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new MemoryRevisionConflict()
    s.sql += ' AND revision=?'
    s.args.push(expectedRevision)
  }
  return { sql: `id=? AND ${s.sql}`, args: [id, ...s.args] }
}

function mapNodeRow(row: Record<string, unknown>): MemoryNode {
  const embeddingJson = (row.embedding_json as string) || null
  let jsonEmbedding: number[] | undefined
  if (embeddingJson) { try { jsonEmbedding = JSON.parse(embeddingJson) } catch { jsonEmbedding = undefined } }
  return { id: row.id as string, origin: row.origin as MemoryOrigin, revision: Number(row.revision),
    tenantId: row.tenant_id as string, scope: (row.scope as MemoryScope) || 'global', sessionId: (row.session_id as string) || '', type: row.type as MemoryNodeType, timestamp: row.timestamp as number, lastAccessed: row.last_accessed as number, strength: row.strength as number, importance: row.importance as number, summary: row.summary as string, detail: (row.detail as string) || null, triggerContext: (row.trigger_context as string) || null, emotionalValence: (row.emotional_valence as number) ?? 0, emotionalTrigger: (row.emotional_trigger as string) || null, sourceSessionId: (row.source_session_id as string) || null, sourceInteractionIndex: (row.source_interaction_index as number) ?? null, sourceToolsUsed: row.source_tools_used ? JSON.parse(row.source_tools_used as string) : null, sourceContextSnapshot: (row.source_context_snapshot as string) || null, decayRate: (row.decay_rate as number) ?? 0.01, lastStrengthUpdate: row.last_strength_update as number, embeddingJson, embeddingSpace: (row.embedding_space as string) || null, embedding: row.embedding ? Array.from(new Float32Array(row.embedding as ArrayBuffer)) : jsonEmbedding, createdAt: row.created_at as number, updatedAt: row.updated_at as number }
}
function mapEdgeRow(row: Record<string, unknown>): MemoryEdge {
  return { id: row.id as string, tenantId: row.tenant_id as string, scope: (row.scope as MemoryScope) || 'global', sessionId: (row.session_id as string) || '', sourceNodeId: row.source_node_id as string, targetNodeId: row.target_node_id as string, type: row.type as MemoryEdgeType, strength: row.strength as number, description: (row.description as string) || null, createdAt: row.created_at as number }
}
function cosineDistance(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return Number.POSITIVE_INFINITY
  let dot = 0; let aa = 0; let bb = 0
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i] }
  if (aa === 0 || bb === 0) return Number.POSITIVE_INFINITY
  return 1 - dot / Math.sqrt(aa * bb)
}

export class SQLiteMemoryManager implements MemoryManager {
  // Neither client fields nor a read policy constitute approval to create an explicit memory.
  async createNode(input: CreateMemoryNodeInput, ctx: MemoryContext, executor?: Executor): Promise<MemoryNode> {
    if (executor || !input.tags?.length) return this.insertNode(input, ctx, 'legacy', executor)
    const tx = await getMemoryDb().transaction('write')
    try {
      const node = await this.insertNode(input, ctx, 'legacy', tx)
      await tx.commit()
      return node
    } catch (error) {
      if (!tx.closed) await tx.rollback()
      throw error
    }
  }

  /** Trusted server entry point for user-authorized explicit memory creation (settings save or confirmed dialog). */
  async createExplicitNode(input: CreateMemoryNodeInput, ctx: MemoryContext, executor?: Executor): Promise<MemoryNode> {
    if (executor || !input.tags?.length) return this.insertNode(input, ctx, 'explicit', executor)
    const tx = await getMemoryDb().transaction('write')
    try {
      const node = await this.insertNode(input, ctx, 'explicit', tx)
      await tx.commit()
      return node
    } catch (error) {
      if (!tx.closed) await tx.rollback()
      throw error
    }
  }

  /** Explicitly convert a legacy or automatic record into an explicit user-designated memory with revision check. */
  async promoteNodeToExplicit(id: string, ctx: MemoryContext, expectedRevision: number): Promise<MemoryNode | null> {
    const c = normalizeContext(ctx)
    const target = mutationTarget(id, c, expectedRevision)
    const db = getMemoryDb()
    const { rows } = await db.execute({
      sql: `UPDATE memory_nodes
            SET origin='explicit', decay_rate=0, revision=revision+1, updated_at=unixepoch()
            WHERE ${target.sql} AND origin<>'explicit' RETURNING *`,
      args: target.args,
    })
    if (rows.length) {
      const node = mapNodeRow(rows[0] as Record<string, unknown>)
      node.tags = await this._readTags(id, c, db)
      return node
    }
    const existing = await this.getNode(id, c, db)
    if (!existing) return null
    if (existing.revision !== expectedRevision) throw new MemoryRevisionConflict()
    return existing
  }

  private async insertNode(input: CreateMemoryNodeInput, ctx: MemoryContext, origin: MemoryOrigin, executor?: Executor): Promise<MemoryNode> {
    const c = normalizeContext(ctx)
    if (!c.origins.includes(origin)) throw new Error('Memory origin is outside the allowed scope')
    const db = executor ?? getMemoryDb()
    const id = uuidv4()
    const now = Math.floor(Date.now() / 1000)
    const decayRate = origin === 'explicit' ? 0 : (input.decayRate ?? 0.01)
    const commonArgs: InValue[] = [
      id, c.tenantId, c.scope, c.sessionId, origin, input.type, input.timestamp ?? now,
      input.strength ?? 1, input.importance ?? 0.5, input.summary, input.detail ?? null,
      input.triggerContext ?? null, input.emotionalValence ?? 0, input.emotionalTrigger ?? null,
      input.sourceSessionId ?? null, input.sourceInteractionIndex ?? null,
      input.sourceToolsUsed ? JSON.stringify(input.sourceToolsUsed) : null,
      input.sourceContextSnapshot ?? null, decayRate, now,
      input.embedding ? JSON.stringify(input.embedding) : null,
      input.embeddingSpace ?? null,
    ]
    const columns = 'id,tenant_id,scope,session_id,origin,type,timestamp,strength,importance,summary,detail,trigger_context,emotional_valence,emotional_trigger,source_session_id,source_interaction_index,source_tools_used,source_context_snapshot,decay_rate,last_strength_update,embedding_json,embedding_space,embedding,created_at,updated_at'
    const placeholders = commonArgs.map(() => '?').join(',')
    const values = `${placeholders},vector32(?),?,?`
    const plainValues = `${placeholders},NULL,?,?`
    const useNativeVector = input.embedding?.length === 1536
    try {
      await db.execute({ sql: `INSERT INTO memory_nodes (${columns}) VALUES (${useNativeVector ? values : plainValues})`, args: useNativeVector ? [...commonArgs, JSON.stringify(input.embedding), now, now] : [...commonArgs, now, now] })
    } catch (error) {
      // Local SQLite builds without the vector extension still support the
      // JSON embedding fallback.  Retry the insert with a NULL vector column.
      if (!input.embedding || !/vector32|vector/i.test(String((error as Error)?.message))) throw error
      await db.execute({ sql: `INSERT INTO memory_nodes (${columns}) VALUES (${plainValues})`, args: [...commonArgs, now, now] })
    }
    if (input.tags?.length) await this._attachTags(id, input.tags, c, db)
    return (await this.getNode(id, c, db))!
  }
  async getNode(id: string, ctx: MemoryContext, executor?: Executor): Promise<MemoryNode | null> { const c = normalizeContext(ctx); const db = executor ?? getMemoryDb(); const s = scoped('', c); const r = await db.execute({ sql: `SELECT * FROM memory_nodes WHERE id=? AND ${s.sql}`, args: [id, ...s.args] }); if (!r.rows.length) return null; const node = mapNodeRow(r.rows[0] as Record<string, unknown>); node.tags = await this._readTags(id, c, db); return node }
  async updateNode(id: string, updates: UpdateMemoryNodeInput, ctx: MemoryContext, expectedRevision?: number): Promise<MemoryNode | null> {
    const c = normalizeContext(ctx)
    const target = mutationTarget(id, c, expectedRevision)
    const sets: string[] = [], args: InValue[] = []
    const add = (column: string, value: InValue | undefined) => {
      if (value !== undefined) { sets.push(`${column}=?`); args.push(value) }
    }
    add('type', updates.type)
    add('strength', updates.strength)
    add('importance', updates.importance)
    add('summary', updates.summary)
    add('detail', updates.detail)
    add('trigger_context', updates.triggerContext)
    add('emotional_valence', updates.emotionalValence)
    add('emotional_trigger', updates.emotionalTrigger)
    add('decay_rate', updates.decayRate)
    const tags = updates.tags?.map(tag => String(tag).trim()).filter(Boolean)
    // One content revision per edit, not per label, access or embedding refresh.
    if (sets.length || tags) sets.push('revision=revision+1')
    add('last_accessed', updates.lastAccessed)
    const textChanged = updates.summary !== undefined || updates.detail !== undefined
    const json = updates.embedding === undefined ? updates.embeddingJson
      : updates.embedding === null ? null : JSON.stringify(updates.embedding)
    if (textChanged || json !== undefined) {
      add('embedding_json', json ?? null)
      add('embedding_space', json ? updates.embeddingSpace ?? null : null)
    } else add('embedding_space', updates.embeddingSpace)
    if (!sets.length) {
      const node = await this.getNode(id, c)
      if (expectedRevision !== undefined && node?.revision !== expectedRevision) throw new MemoryRevisionConflict()
      return node
    }
    sets.push('updated_at=unixepoch()')
    const db = getMemoryDb()
    const tx = tags ? await db.transaction('write') : undefined
    const executor = tx ?? db
    try {
      const write = (native: boolean) => executor.execute({
        sql: `UPDATE memory_nodes SET ${sets.join(',')}${native ? ',embedding=vector32(?)' : textChanged || json !== undefined ? ',embedding=NULL' : ''} WHERE ${target.sql} RETURNING *`,
        args: native ? [...args, json!, ...target.args] : [...args, ...target.args],
      })
      const native = updates.embedding?.length === 1536
      const { rows } = await write(native).catch(error => {
        if (!native || !/vector32|vector/i.test(String(error))) throw error
        return write(false)
      })
      if (!rows.length) {
        if (expectedRevision !== undefined) throw new MemoryRevisionConflict()
        if (tx) await tx.rollback()
        return null
      }
      if (tags && tx) {
        await tx.execute({ sql: 'DELETE FROM memory_node_tags WHERE node_id=?', args: [id] })
        if (tags.length) await this._attachTags(id, tags, c, tx)
      }
      const node = mapNodeRow(rows[0])
      node.tags = await this._readTags(id, c, executor)
      if (tx) await tx.commit()
      return node
    } catch (error) {
      if (tx && !tx.closed) await tx.rollback()
      throw error
    }
  }

  async deleteNode(id: string, ctx: MemoryContext, expectedRevision?: number): Promise<void> {
    const c = normalizeContext(ctx), target = mutationTarget(id, c, expectedRevision)
    await coordinateMemoryDeletion(c, async () => {
      // FK cascades and the removed value belong to the same atomic statement.
      const { rows } = await getMemoryDb().execute({ sql: `DELETE FROM memory_nodes WHERE ${target.sql} RETURNING summary`, args: target.args })
      if (!rows.length && expectedRevision !== undefined) throw new MemoryRevisionConflict()
      return { value: undefined, summary: rows[0]?.summary as string | undefined }
    })
  }
  async listNodes(filter: MemoryNodeFilter, ctx: MemoryContext): Promise<MemoryNode[]> {
    const c = normalizeContext(ctx); const db = getMemoryDb(); const { cond, args } = this._nodeWhere(filter, c)
    const columns: Record<string, string> = { timestamp: 'timestamp', strength: 'strength', importance: 'importance', last_accessed: 'last_accessed' }; const order = columns[filter.orderBy ?? 'timestamp'] || 'timestamp'; const dir = filter.orderDir === 'ASC' ? 'ASC' : 'DESC'; const r = await db.execute({ sql: `SELECT * FROM memory_nodes WHERE ${cond.join(' AND ')} ORDER BY ${order} ${dir},${order === 'timestamp' ? '' : 'timestamp DESC,'}id ASC LIMIT ? OFFSET ?`, args: [...args, filter.limit ?? 50, filter.offset ?? 0] }); return this._mapWithTags(r.rows, c)
  }
  /** Foreground recall needs only one visible match, not the size of the namespace. */
  async hasNodes(ctx: MemoryContext): Promise<boolean> {
    const s = scoped('', normalizeContext(ctx))
    const result = await getMemoryDb().execute({ sql: `SELECT 1 FROM memory_nodes WHERE ${s.sql} LIMIT 1`, args: s.args })
    return result.rows.length > 0
  }
  async countNodes(filter: MemoryNodeFilter, ctx: MemoryContext): Promise<number> {
    const c = normalizeContext(ctx); const db = getMemoryDb(); const { cond, args } = this._nodeWhere(filter, c)
    const r = await db.execute({ sql: `SELECT COUNT(*) AS count FROM memory_nodes WHERE ${cond.join(' AND ')}`, args })
    return Number((r.rows[0] as any)?.count ?? 0)
  }
  /** One ordered page across server-authorized scopes, without loading each scope's prefix. */
  async listNodesInContexts(filter: MemoryNodeFilter, contexts: readonly MemoryContext[]): Promise<MemoryNode[]> {
    const unique = new Map<string, Required<MemoryContext>>()
    for (const context of contexts) {
      const c = normalizeContext(context)
      const key = JSON.stringify([c.tenantId, c.scope, c.scope === 'session' ? c.sessionId : ''])
      const previous = unique.get(key)
      if (previous) c.origins = [...new Set([...previous.origins, ...c.origins])]
      unique.set(key, c)
    }
    const normalized = [...unique.values()]
    if (!normalized.length) return []
    if (normalized.some(c => c.tenantId !== normalized[0].tenantId)) throw new Error('memory pagination requires one tenant')
    const predicates = normalized.map(c => this._nodeWhere(filter, c))
    const columns: Record<string, string> = { timestamp: 'timestamp', strength: 'strength', importance: 'importance', last_accessed: 'last_accessed' }
    const order = columns[filter.orderBy ?? 'timestamp'] || 'timestamp', direction = filter.orderDir === 'ASC' ? 'ASC' : 'DESC'
    const result = await getMemoryDb().execute({
      sql: `SELECT * FROM memory_nodes WHERE ${predicates.map(p => `(${p.cond.join(' AND ')})`).join(' OR ')} ORDER BY ${order} ${direction},id ASC LIMIT ? OFFSET ?`,
      args: [...predicates.flatMap(p => p.args), filter.limit ?? 50, filter.offset ?? 0],
    })
    const nodes = new Map<string, MemoryNode>()
    for (const c of normalized) {
      const rows = result.rows.filter(row => row.tenant_id === c.tenantId && row.scope === c.scope && (c.scope !== 'session' || row.session_id === c.sessionId))
      for (const node of await this._mapWithTags(rows, c)) nodes.set(node.id, node)
    }
    return result.rows.map(row => nodes.get(String(row.id))!)
  }
  async recallByTags(tags: string[], ctx: MemoryContext): Promise<MemoryNode[]> { return this.listNodes({ tags, orderBy: 'strength', limit: 30 }, ctx) }
  async recallRecent(limit: number, ctx: MemoryContext): Promise<MemoryNode[]> { return this.listNodes({ orderBy: 'timestamp', limit }, ctx) }
  async recallImportant(minImportance: number, ctx: MemoryContext): Promise<MemoryNode[]> { return this.listNodes({ minImportance, orderBy: 'importance', limit: 50 }, ctx) }
  async recallBySession(sessionId: string, ctx: MemoryContext): Promise<MemoryNode[]> { return this.listNodes({ sessionId, orderBy: 'timestamp', limit: 100 }, ctx) }
  async recallSimilar(embedding: number[], limit: number, ctx: MemoryContext, maxDistance = 0.4, embeddingSpace?: string): Promise<MemoryNode[]> {
    const c = normalizeContext(ctx); const db = getMemoryDb(); const s = scoped('', c)
    if (embeddingSpace !== undefined) {
      if (embeddingSpace) { s.sql += ' AND embedding_space=?'; s.args.push(embeddingSpace) }
      else s.sql += ' AND embedding_space IS NULL'
    }
    const fallback = async (): Promise<MemoryNode[]> => {
      // The embedding_json column is intentionally scoped by the same
      // predicate. This path also handles databases where vector columns are
      // accepted by the schema but the vector extension is unavailable.
      const r = await db.execute({ sql: `SELECT * FROM memory_nodes WHERE ${s.sql} AND embedding_json IS NOT NULL`, args: s.args })
      const scored = r.rows.map((row: any) => {
        let candidate: number[] = []
        try { candidate = JSON.parse(String(row.embedding_json)) } catch { /* ignore malformed embeddings */ }
        return { row, distance: cosineDistance(embedding, candidate) }
      }).filter(item => Number.isFinite(item.distance) && item.distance <= maxDistance).sort((a, b) => a.distance - b.distance || String(a.row.id).localeCompare(String(b.row.id))).slice(0, limit)
      return this._mapWithTags(scored.map(item => item.row), c)
    }
    try {
      const r = await db.execute({ sql: `WITH ranked AS (SELECT *,vector_distance_cos(embedding,vector32(?)) distance FROM memory_nodes WHERE ${s.sql} AND embedding IS NOT NULL) SELECT * FROM ranked WHERE distance<=? ORDER BY distance,id ASC LIMIT ?`, args: [JSON.stringify(embedding), ...s.args, maxDistance, limit] })
      return r.rows.length ? this._mapWithTags(r.rows, c) : fallback()
    } catch (error) {
      if (!/vector32|vector/i.test(String((error as Error)?.message))) throw error
      return fallback()
    }
  }

  async findNodeBySummary(summary: string, ctx: MemoryContext, executor?: Executor): Promise<MemoryNode | null> {
    const c = normalizeContext(ctx); const db = executor ?? getMemoryDb(); const s = scoped('', c)
    const result = await db.execute({ sql: `SELECT * FROM memory_nodes WHERE ${s.sql} AND summary=? ORDER BY created_at ASC,id ASC LIMIT 1`, args: [...s.args, summary] })
    if (!result.rows.length) return null
    return this.getNode(String(result.rows[0].id), c, db)
  }

  async createExtractedNodeIfAbsent(input: CreateMemoryNodeInput, ctx: MemoryContext): Promise<{ node: MemoryNode; created: boolean }> {
    const tx = await getMemoryDb().transaction('write')
    try {
      const existing = await this.findNodeBySummary(input.summary, ctx, tx)
      const node = existing ?? await this.insertNode(input, ctx, 'automatic', tx)
      await tx.commit()
      return { node, created: !existing }
    } catch (error) { await tx.rollback(); throw error }
  }

  async createExtractedEdgeIfAbsent(input: CreateMemoryEdgeInput, ctx: MemoryContext): Promise<MemoryEdge> {
    const c = normalizeContext(ctx); const s = visibleEdges('e', c)
    const tx = await getMemoryDb().transaction('write')
    try {
      const existing = await tx.execute({ sql: `SELECT e.* FROM memory_edges e WHERE ${s.sql} AND source_node_id=? AND target_node_id=? AND type=? ORDER BY created_at ASC,id ASC LIMIT 1`,
        args: [...s.args, input.sourceNodeId, input.targetNodeId, input.type] })
      const edge = existing.rows.length ? mapEdgeRow(existing.rows[0] as Record<string, unknown>) : await this.createEdge(input, c, tx)
      await tx.commit()
      return edge
    } catch (error) { await tx.rollback(); throw error }
  }

  async getEmbeddingBackfillCandidates(spaceId: string, limit: number, ctx: MemoryContext): Promise<MemoryNode[]> {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Embedding backfill batch limit must be a positive integer')
    const c = normalizeContext(ctx); const db = getMemoryDb(); const s = scoped('', c)
    const rows = await db.execute({ sql: `SELECT * FROM memory_nodes WHERE ${s.sql}
      AND length(trim(summary))>0 AND (embedding_json IS NULL OR embedding_space IS NULL OR embedding_space != ?)
      ORDER BY timestamp ASC,id ASC LIMIT ?`, args: [...s.args, spaceId, limit] })
    return this._mapWithTags(rows.rows, c)
  }

  async updateEmbeddingIfUnchanged(id: string, summary: string, detail: string | null,
    embedding: number[], spaceId: string, ctx: MemoryContext): Promise<boolean> {
    if (!embedding.length || embedding.some(value => !Number.isFinite(value))) throw new Error('Invalid memory embedding')
    const c = normalizeContext(ctx); const db = getMemoryDb(); const s = scoped('', c)
    const value = JSON.stringify(embedding)
    const predicate = `id=? AND ${s.sql} AND summary=? AND detail IS ?`
    const args: InValue[] = [value, spaceId, id, ...s.args, summary, detail]
    // The native schema/index uses 1536 dimensions. Other service dimensions
    // use the JSON cosine backend without corrupting the native index.
    if (embedding.length === 1536) {
      try {
        const result = await db.execute({ sql: `UPDATE memory_nodes SET embedding=vector32(?),embedding_json=?,embedding_space=?,updated_at=unixepoch() WHERE ${predicate}`,
          args: [value, ...args] })
        return result.rowsAffected > 0
      } catch (error) { if (!/vector32|vector/i.test(String((error as Error)?.message))) throw error }
    }
    const result = await db.execute({ sql: `UPDATE memory_nodes SET embedding=NULL,embedding_json=?,embedding_space=?,updated_at=unixepoch() WHERE ${predicate}`, args })
    return result.rowsAffected > 0
  }

  async createEdge(input: CreateMemoryEdgeInput, ctx: MemoryContext, executor?: Executor): Promise<MemoryEdge> {
    const c = normalizeContext(ctx), s = scoped('n', c)
    const { rows } = await (executor ?? getMemoryDb()).execute({
      sql: `INSERT INTO memory_edges (id,tenant_id,scope,session_id,source_node_id,target_node_id,type,strength,description,created_at)
            SELECT ?,?,?,?,?,?,?,?,?,unixepoch()
            WHERE (SELECT COUNT(*) FROM memory_nodes n WHERE n.id IN (?,?) AND ${s.sql}) = 2 RETURNING *`,
      args: [uuidv4(), c.tenantId, c.scope, c.scope === 'session' ? c.sessionId : '', input.sourceNodeId, input.targetNodeId,
        input.type, input.strength ?? 0.5, input.description ?? null, input.sourceNodeId, input.targetNodeId, ...s.args],
    })
    if (!rows.length) throw new Error('both edge endpoints must be in the same tenant and memory scope')
    return mapEdgeRow(rows[0])
  }
  async deleteEdge(id: string, ctx: MemoryContext): Promise<void> {
    const e = visibleEdges('e', normalizeContext(ctx))
    await getMemoryDb().execute({ sql: `DELETE FROM memory_edges AS e WHERE e.id=? AND ${e.sql}`, args: [id, ...e.args] })
  }
  async getEdges(nodeId: string, ctx: MemoryContext): Promise<MemoryEdge[]> {
    const e = visibleEdges('e', normalizeContext(ctx))
    const { rows } = await getMemoryDb().execute({
      sql: `SELECT e.* FROM memory_edges e WHERE (e.source_node_id=? OR e.target_node_id=?) AND ${e.sql}`,
      args: [nodeId, nodeId, ...e.args],
    })
    return rows.map(mapEdgeRow)
  }
  async getNeighbors(nodeId: string, edgeTypes?: MemoryEdgeType[], ctx?: MemoryContext): Promise<MemoryNode[]> {
    return (await this.getRelatedNodes([nodeId], edgeTypes, ctx)).filter(node => node.id !== nodeId)
  }
  async traversePath(startNodeId: string, maxHops: number, edgeTypes?: MemoryEdgeType[], ctx?: MemoryContext, maxNodes?: number): Promise<MemoryNode[]> {
    if (maxHops < 1 || (maxNodes !== undefined && (!Number.isSafeInteger(maxNodes) || maxNodes < 1))) return []
    if (maxNodes !== undefined) {
      // Bound each frontier before mapping full records/tags into application memory.
      const seen = new Set([startNodeId]), nodes: MemoryNode[] = []
      let frontier = [startNodeId]
      for (let hop = 0; hop < maxHops && frontier.length && nodes.length < maxNodes; hop++) {
        const related = await this.getRelatedNodes(frontier, edgeTypes, ctx, maxNodes + seen.size)
        frontier = []
        for (const node of related) {
          if (seen.has(node.id)) continue
          seen.add(node.id); nodes.push(node); frontier.push(node.id)
          if (nodes.length >= maxNodes) break
        }
      }
      return nodes
    }
    const c = normalizeContext(ctx); const db = getMemoryDb()
    const start = scoped('start', c), e = scopeBoundary('e', c), next = scoped('next', c), end = scoped('n', c)
    const type = edgeTypes?.length ? ` AND e.type IN (${edgeTypes.map(() => '?').join(',')})` : ''
    const typeArgs: InValue[] = edgeTypes ?? []
    // Separate indexed endpoint branches. The former OR join could build a
    // node/edge cross product and stall a large memory graph for minutes.
    const sql = `WITH RECURSIVE traverse(node_id,hop) AS (
      SELECT start.id,0 FROM memory_nodes start WHERE start.id=? AND ${start.sql}
      UNION
      SELECT next.id,t.hop+1 FROM traverse t
        JOIN memory_edges e ON ${e.sql} AND e.source_node_id=t.node_id
        JOIN memory_nodes next ON next.id=e.target_node_id AND ${next.sql}
        WHERE t.hop<?${type}
      UNION
      SELECT next.id,t.hop+1 FROM traverse t
        JOIN memory_edges e ON ${e.sql} AND e.target_node_id=t.node_id
        JOIN memory_nodes next ON next.id=e.source_node_id AND ${next.sql}
        WHERE t.hop<?${type}
      ) SELECT DISTINCT n.* FROM traverse t JOIN memory_nodes n ON n.id=t.node_id
        WHERE t.node_id!=? AND ${end.sql}
        ORDER BY n.importance DESC,n.timestamp DESC,n.strength DESC,n.id ASC`
    const args: InValue[] = [startNodeId, ...start.args,
      ...e.args, ...next.args, maxHops, ...typeArgs,
      ...e.args, ...next.args, maxHops, ...typeArgs, startNodeId, ...end.args]
    return this._mapWithTags((await db.execute({ sql, args })).rows, c)
  }
  async getRelatedNodes(nodeIds: string[], edgeTypes?: MemoryEdgeType[], ctx?: MemoryContext, maxNodes?: number): Promise<MemoryNode[]> {
    if (!nodeIds.length || (maxNodes !== undefined && (!Number.isSafeInteger(maxNodes) || maxNodes < 1))) return []
    const c = normalizeContext(ctx); const db = getMemoryDb()
    const start = scoped('start', c), n = scoped('n', c), e = scopeBoundary('e', c)
    const ids = nodeIds.map(() => '?').join(',')
    const type = edgeTypes?.length ? ` AND e.type IN (${edgeTypes.map(() => '?').join(',')})` : ''
    const typeArgs: InValue[] = edgeTypes ?? []
    const sql = `WITH seeds AS (SELECT start.id FROM memory_nodes start WHERE start.id IN (${ids}) AND ${start.sql})
      SELECT n.* FROM memory_nodes n WHERE n.id IN (
      SELECT e.target_node_id FROM memory_edges e WHERE ${e.sql} AND e.source_node_id IN (SELECT id FROM seeds)${type}
      UNION
      SELECT e.source_node_id FROM memory_edges e WHERE ${e.sql} AND e.target_node_id IN (SELECT id FROM seeds)${type}
       ) AND ${n.sql} ORDER BY n.strength DESC,n.importance DESC,n.timestamp DESC,n.id ASC${maxNodes !== undefined ? ' LIMIT ?' : ''}`
    const rows = await db.execute({ sql, args: [...nodeIds, ...start.args, ...e.args, ...typeArgs, ...e.args, ...typeArgs, ...n.args, ...(maxNodes !== undefined ? [maxNodes] : [])] })
    return this._mapWithTags(rows.rows, c)
  }

  addTag(nodeId: string, tag: string, ctx: MemoryContext): Promise<void> {
    return this.changeTag(nodeId, tag, ctx, 'add')
  }
  removeTag(nodeId: string, tag: string, ctx: MemoryContext): Promise<void> {
    return this.changeTag(nodeId, tag, ctx, 'remove')
  }
  private async changeTag(id: string, tag: string, ctx: MemoryContext, action: 'add' | 'remove'): Promise<void> {
    const c = normalizeContext(ctx), target = mutationTarget(id, c)
    const tx = await getMemoryDb().transaction('write')
    try {
      const changed = action === 'add' ? await this._attachTags(id, [tag], c, tx)
        : (await tx.execute({
          sql: `DELETE FROM memory_node_tags WHERE node_id=? AND EXISTS (SELECT 1 FROM memory_nodes WHERE ${target.sql})
                AND tag_id IN (SELECT id FROM memory_tags WHERE tenant_id=? AND name=?)`,
          args: [id, ...target.args, c.tenantId, tag],
        })).rowsAffected
      if (changed) await tx.execute({
        sql: `UPDATE memory_nodes SET revision=revision+1, updated_at=unixepoch() WHERE ${target.sql}`,
        args: target.args,
      })
      await tx.commit()
    } catch (error) {
      if (!tx.closed) await tx.rollback()
      throw error
    }
  }
  async getTags(nodeId: string, ctx: MemoryContext): Promise<string[]> { return this._readTags(nodeId, normalizeContext(ctx)) }
  async decayNodes(ctx: MemoryContext): Promise<number> { const c = normalizeContext(ctx); const db = getMemoryDb(); const now = Math.floor(Date.now() / 1000); const s = scoped('', c); const r = await db.execute({ sql: `UPDATE memory_nodes SET strength=MAX(0.0,strength-(decay_rate*(?-last_strength_update)/86400.0)),last_strength_update=?,updated_at=? WHERE ${s.sql} AND origin<>'explicit' AND strength>0 AND last_strength_update<?-3600`, args: [now, now, now, ...s.args, now] }); return r.rowsAffected }
  async consolidate(ctx: MemoryContext): Promise<string> { const c = normalizeContext(ctx); const db = getMemoryDb(); const now = Math.floor(Date.now() / 1000); const iso = new Date(now * 1000).toISOString(); const s = scoped('', c); const r = await db.execute({ sql: `SELECT COUNT(*) total_nodes,COUNT(DISTINCT CASE WHEN origin<>'explicit' AND strength<0.2 THEN id END) weak_nodes FROM memory_nodes WHERE ${s.sql}`, args: s.args }); const row = r.rows[0] as any; await db.execute({ sql: "INSERT OR REPLACE INTO memory_graph_meta(key,value,updated_at) VALUES ('last_consolidation',?,?)", args: [iso, now] }); return [`## Memory Graph Consolidation Report`, `- Timestamp: ${iso}`, `- Total Nodes: ${row.total_nodes ?? 0}`, `- Weak Nodes (strength < 0.2): ${row.weak_nodes ?? 0}`, `- Tenant: ${c.tenantId}`, `- Scope: ${c.scope}${c.scope === 'session' ? ` (${c.sessionId})` : ''}`].join('\n') }
  async getGraphMeta(ctx: MemoryContext): Promise<MemoryGraphMeta> { const c = normalizeContext(ctx); const db = getMemoryDb(); const n = scoped('n', c); const e = visibleEdges('e', c); const nr = await db.execute({ sql: `SELECT COUNT(*) cnt FROM memory_nodes n WHERE ${n.sql}`, args: n.args }); const er = await db.execute({ sql: `SELECT COUNT(*) cnt FROM memory_edges e WHERE ${e.sql}`, args: e.args }); const mr = await db.execute({ sql: "SELECT key,value FROM memory_graph_meta WHERE key IN ('version','last_consolidation','owner','description')", args: [] }); const m: Record<string, string | null> = {}; mr.rows.forEach((x: any) => { m[x.key] = x.value }); return { version: m.version || '1.0', lastConsolidation: m.last_consolidation || null, totalNodes: Number((nr.rows[0] as any).cnt || 0), totalEdges: Number((er.rows[0] as any).cnt || 0), owner: m.owner || null, description: m.description || null } }

  private _nodeWhere(filter: MemoryNodeFilter, c: Required<MemoryContext>): { cond: string[]; args: InValue[] } {
    const s = scoped('', c); const cond = [s.sql]; const args: InValue[] = [...s.args]
    if (filter.types?.length) { cond.push(`type IN (${filter.types.map(() => '?').join(',')})`); args.push(...filter.types) }
    if (filter.minStrength !== undefined) { cond.push('strength>=?'); args.push(filter.minStrength) }
    if (filter.maxStrength !== undefined) { cond.push('strength<=?'); args.push(filter.maxStrength) }
    if (filter.minImportance !== undefined) { cond.push('importance>=?'); args.push(filter.minImportance) }
    if (filter.sessionId) { cond.push('session_id=?'); args.push(filter.sessionId) }
    if (filter.summaryContains !== undefined) { cond.push('instr(summary,?)>0'); args.push(filter.summaryContains) }
    if (filter.keyword) {
      const words = filter.keyword.split(/[\s,，.。?？!！;；、]+/).map(w => w.trim()).filter(w => w.length > 1)
      const terms = [...new Set(words.length ? words : [filter.keyword])]
      // A long user message can contain thousands of keywords. Keep them as
      // bound data rather than an OR expression per term (SQLite depth 1000),
      // preserving every term and the existing summary/detail LIKE semantics.
      cond.push('EXISTS (SELECT 1 FROM json_each(?) AS memory_keyword WHERE memory_nodes.summary LIKE memory_keyword.value OR memory_nodes.detail LIKE memory_keyword.value)')
      args.push(JSON.stringify(terms.map(word => `%${word}%`)))
    }
    if (filter.tags?.length) { const p = filter.tags.map(() => '?').join(','); cond.push(`id IN (SELECT mnt.node_id FROM memory_node_tags mnt JOIN memory_tags mt ON mt.id=mnt.tag_id WHERE mt.name IN (${p}) AND mt.tenant_id=?)`); args.push(...filter.tags, c.tenantId) }
    return { cond, args }
  }
  async writeBatch(nodes: CreateMemoryNodeInput[], edges: CreateMemoryEdgeInput[], ctx: MemoryContext): Promise<{ nodes: MemoryNode[]; edges: MemoryEdge[] }> { const db = getMemoryDb(); const tx = await db.transaction('write'); try { const createdNodes: MemoryNode[] = []; for (const input of nodes) createdNodes.push(await this.insertNode(input, ctx, 'automatic', tx)); const createdEdges: MemoryEdge[] = []; for (const input of edges) createdEdges.push(await this.createEdge(input, ctx, tx)); await tx.commit(); return { nodes: createdNodes, edges: createdEdges } } catch (error) { await tx.rollback(); throw error } }
  private async _mapWithTags(rows: any[], ctx: Required<MemoryContext>): Promise<MemoryNode[]> { const nodes = rows.map((r: any) => mapNodeRow(r)); if (nodes.length) { const tags = await this._readTagsBatch(nodes.map(n => n.id), ctx); nodes.forEach(n => { n.tags = tags[n.id] || [] }) }; return nodes }
  private async _readTagsBatch(ids: string[], ctx: Required<MemoryContext>): Promise<Record<string, string[]>> { if (!ids.length) return {}; const db = getMemoryDb(); const p = ids.map(() => '?').join(','); const s = scoped('n', ctx); const r = await db.execute({ sql: `SELECT mnt.node_id,mt.name FROM memory_tags mt JOIN memory_node_tags mnt ON mnt.tag_id=mt.id JOIN memory_nodes n ON n.id=mnt.node_id WHERE mnt.node_id IN (${p}) AND mt.tenant_id=? AND ${s.sql} ORDER BY mnt.node_id ASC,mt.name ASC`, args: [...ids, ctx.tenantId, ...s.args] }); const out: Record<string, string[]> = {}; r.rows.forEach((x: any) => { (out[x.node_id] ||= []).push(x.name) }); return out }
  private async _readTags(id: string, ctx: Required<MemoryContext>, executor?: Executor): Promise<string[]> { const db = executor ?? getMemoryDb(); const s = scoped('n', ctx); const r = await db.execute({ sql: `SELECT mt.name FROM memory_tags mt JOIN memory_node_tags mnt ON mnt.tag_id=mt.id JOIN memory_nodes n ON n.id=mnt.node_id WHERE mnt.node_id=? AND mt.tenant_id=? AND ${s.sql} ORDER BY mt.name ASC`, args: [id, ctx.tenantId, ...s.args] }); return r.rows.map((x: any) => x.name as string) }
  private async _attachTags(id: string, tags: string[], ctx: Required<MemoryContext>, db: Executor): Promise<number> {
    const target = mutationTarget(id, ctx)
    const owned = await db.execute({ sql: `SELECT 1 FROM memory_nodes WHERE ${target.sql}`, args: target.args })
    if (!owned.rows.length) throw new Error('memory node is outside the requested tenant and scope')
    // Two statements for the entire label set, not two process round trips per label.
    const labels = JSON.stringify(tags)
    await db.execute({
      sql: 'INSERT OR IGNORE INTO memory_tags(tenant_id,name) SELECT ?,value FROM json_each(?)',
      args: [ctx.tenantId, labels],
    })
    const result = await db.execute({
      sql: `INSERT OR IGNORE INTO memory_node_tags(node_id,tag_id)
            SELECT ?,id FROM memory_tags WHERE tenant_id=? AND name IN (SELECT value FROM json_each(?))`,
      args: [id, ctx.tenantId, labels],
    })
    return result.rowsAffected
  }
}
