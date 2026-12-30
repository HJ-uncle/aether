import { request } from './client'
import { MEMORY_POLICY_VERSION } from './memory'
import { assertEngineSource, getEngineSource } from './source'
import { t } from '../i18n'

export type MemoryRecordScope = 'global' | 'session'
export type MemoryRecordType = 'fact' | 'preference' | 'decision' | 'lesson' | 'narrative' | 'milestone'
export type MemoryRecordOrigin = 'legacy' | 'automatic' | 'explicit'

export interface MemoryRecord {
  id: string
  scope: MemoryRecordScope
  sessionId?: string
  type: MemoryRecordType
  summary: string
  detail?: string | null
  importance?: number
  tags?: string[]
  origin?: MemoryRecordOrigin
  revision?: number
  createdAt?: number
  updatedAt?: number
  timestamp?: number
  sourceSessionId?: string | null
  sourceContextSnapshot?: string | null
  [key: string]: unknown
}

export interface MemoryRecordPage {
  data: MemoryRecord[]
  pagination: { current: number; pageSize: number; total: number; totalPages: number }
}

export interface MemoryRecordInput {
  summary: string
  type?: MemoryRecordType
  detail?: string | null
  importance?: number
  tags?: string[]
  explicit?: boolean
  expectedRevision?: number
}

function v1Query(v1?: boolean): Record<string, string> {
  return v1 ? { memoryPolicyVersion: String(MEMORY_POLICY_VERSION) } : {}
}

function scopeQuery(scope: MemoryRecordScope, sessionId?: string): Record<string, string> {
  if (scope === 'session' && !sessionId?.trim()) throw new Error(t('core.memoryRecords.missingSession'))
  return { scope, ...(scope === 'session' ? { sessionId: sessionId!.trim() } : {}) }
}

function check<T>(source: number, result: { ok: boolean; message: string; data: T | null }): T {
  assertEngineSource(source)
  if (!result.ok) throw new Error(result.message || t('core.memoryRecords.requestFailed'))
  return result.data as T
}

export async function listMemoryRecords(input: {
  scope: MemoryRecordScope
  sessionId?: string
  keyword?: string
  type?: MemoryRecordType | ''
  origin?: MemoryRecordOrigin | ''
  v1?: boolean
  current?: number
  pageSize?: number
}): Promise<MemoryRecordPage> {
  const source = getEngineSource()
  const result = await request<MemoryRecord[]>({
    method: 'GET',
    path: '/memory/list',
    query: {
      ...scopeQuery(input.scope, input.sessionId),
      ...v1Query(input.v1),
      keyword: input.keyword?.trim() || undefined,
      type: input.type || undefined,
      ...(input.v1 && input.origin ? { origin: input.origin } : {}),
      current: input.current ?? 1,
      pageSize: input.pageSize ?? 20
    }
  })
  const data = check(source, result) ?? []
  return {
    data: Array.isArray(data) ? data : [],
    pagination: result.pagination ?? { current: input.current ?? 1, pageSize: input.pageSize ?? 20, total: Array.isArray(data) ? data.length : 0, totalPages: 1 }
  }
}

export async function getMemoryRecord(id: string, scope: MemoryRecordScope, sessionId?: string, options?: { v1?: boolean }): Promise<MemoryRecord> {
  const source = getEngineSource()
  const result = await request<MemoryRecord>({
    method: 'GET',
    path: `/memory/${encodeURIComponent(id)}`,
    query: { ...scopeQuery(scope, sessionId), ...v1Query(options?.v1) }
  })
  return check(source, result)
}

export async function createMemoryRecord(
  scope: MemoryRecordScope,
  sessionId: string | undefined,
  input: MemoryRecordInput,
  options?: { v1?: boolean }
): Promise<MemoryRecord> {
  const source = getEngineSource()
  const useV1 = options?.v1 === true || input.explicit === true
  const { expectedRevision: _rev, ...rest } = input
  const result = await request<MemoryRecord>({
    method: 'POST',
    path: '/memory/nodes',
    query: { ...scopeQuery(scope, sessionId), ...v1Query(useV1) },
    body: {
      ...rest,
      type: input.type ?? 'fact',
      importance: input.importance ?? 0.5,
      ...(useV1 ? { memoryPolicyVersion: MEMORY_POLICY_VERSION } : {})
    }
  })
  return check(source, result)
}

export async function updateMemoryRecord(
  id: string,
  scope: MemoryRecordScope,
  sessionId: string | undefined,
  input: MemoryRecordInput,
  options?: { v1?: boolean }
): Promise<MemoryRecord> {
  const source = getEngineSource()
  const useV1 = options?.v1 === true || input.expectedRevision !== undefined
  const { explicit: _explicit, ...rest } = input
  const result = await request<MemoryRecord>({
    method: 'PUT',
    path: `/memory/${encodeURIComponent(id)}`,
    query: { ...scopeQuery(scope, sessionId), ...v1Query(useV1) },
    body: useV1 ? { ...rest, memoryPolicyVersion: MEMORY_POLICY_VERSION } : rest
  })
  return check(source, result)
}

export async function deleteMemoryRecord(
  id: string,
  scope: MemoryRecordScope,
  sessionId?: string,
  options?: { v1?: boolean; expectedRevision?: number }
): Promise<void> {
  const source = getEngineSource()
  const useV1 = options?.v1 === true || options?.expectedRevision !== undefined
  const result = await request({
    method: 'DELETE',
    path: `/memory/${encodeURIComponent(id)}`,
    query: {
      ...scopeQuery(scope, sessionId),
      ...v1Query(useV1),
      ...(useV1 && options?.expectedRevision !== undefined ? { expectedRevision: String(options.expectedRevision) } : {})
    }
  })
  check(source, result)
}

export async function promoteMemoryRecord(
  id: string,
  scope: MemoryRecordScope,
  sessionId: string | undefined,
  expectedRevision: number
): Promise<MemoryRecord> {
  const source = getEngineSource()
  const result = await request<MemoryRecord>({
    method: 'POST',
    path: `/memory/nodes/${encodeURIComponent(id)}/promote`,
    query: v1Query(true),
    body: {
      ...scopeQuery(scope, sessionId),
      expectedRevision,
      memoryPolicyVersion: MEMORY_POLICY_VERSION
    }
  })
  return check(source, result)
}

export interface MemorySessionOption { sessionId: string; title?: string; lastAt?: number }

export async function listMemorySessions(): Promise<MemorySessionOption[]> {
  const source = getEngineSource()
  const result = await request<MemorySessionOption[]>({ method: 'GET', path: '/conversation/sessions' })
  const rows = check(source, result)
  return Array.isArray(rows) ? rows.filter(row => typeof row?.sessionId === 'string' && row.sessionId.trim()) : []
}
