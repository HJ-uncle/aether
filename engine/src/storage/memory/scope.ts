import type { InValue } from '@libsql/client'
import { ALL_MEMORY_ORIGINS, AUTOMATIC_ORIGINS, type MemoryContext } from './types.js'

export function normalizeContext(ctx?: MemoryContext): Required<MemoryContext> {
  const scope = ctx?.scope ?? 'global'
  const sessionId = ctx?.sessionId ?? ''
  if (scope === 'session' && !sessionId.trim()) throw new Error('session scope requires a non-empty sessionId')
  const origins = ctx?.origins === undefined ? ALL_MEMORY_ORIGINS : ctx.origins
  if (!Array.isArray(origins) || origins.some(origin => !ALL_MEMORY_ORIGINS.includes(origin))) throw new Error('invalid memory origins')
  return { tenantId: ctx?.tenantId || 'default', sessionId, scope, origins }
}

/** Only for an edge whose endpoints are separately checked (e.g. recursive joins). */
export function scopeBoundary(alias: string, ctx: Required<MemoryContext>) {
  const p = alias ? `${alias}.` : ''
  const args: InValue[] = [ctx.tenantId, ctx.scope]
  let sql = `${p}tenant_id = ? AND ${p}scope = ?`
  if (ctx.scope === 'session') { sql += ` AND ${p}session_id = ?`; args.push(ctx.sessionId) }
  return { sql, args }
}

/** Bind visibility before ordering, limiting, ranking or crossing a graph edge. */
export function scoped(alias: string, ctx: Required<MemoryContext>) {
  const where = scopeBoundary(alias, ctx)
  const { origins } = ctx
  if (origins === ALL_MEMORY_ORIGINS) return where
  const column = alias ? `${alias}.origin` : 'origin'
  if (!origins.length) where.sql += ' AND 0'
  // The literal equality lets SQLite prove that the partial index applies.
  else if (origins.length === 1 && origins[0] === 'explicit') where.sql += ` AND ${column}='explicit'`
  else if (origins === AUTOMATIC_ORIGINS) where.sql += ` AND ${column} IN ('legacy','automatic')`
  else {
    where.sql += ` AND ${column} IN (${origins.map(() => '?').join(',')})`
    where.args.push(...origins)
  }
  return where
}

/** Edges have no origin of their own. Even a hidden endpoint ID must not leak. */
export function visibleEdges(alias: string, ctx: Required<MemoryContext>) {
  const edge = scopeBoundary(alias, ctx)
  const node = scoped('endpoint', ctx)
  for (const column of ['source_node_id', 'target_node_id']) {
    edge.sql += ` AND EXISTS (SELECT 1 FROM memory_nodes endpoint WHERE endpoint.id=${alias}.${column} AND ${node.sql})`
    edge.args.push(...node.args)
  }
  return edge
}
