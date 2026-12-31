import type { CronCapabilities, CronConfigurationV2, CronJobV2, CronNotificationsReadAllResult, CronPreviewRequest } from '@shared/automation'
import type { EngineRequestInput } from '@shared/ipc'
import { request, requestOrThrow } from '@renderer/core/engine/client'
import { assertEngineSource, getEngineSource } from '@renderer/core/engine/source'
import { t } from '@renderer/core/i18n'
import { isCompletedOnceJob } from './session-automations'
import { validateAutomationAgents, validateAutomationBinding, validateAutomationCapabilities, validateAutomationJob, validateAutomationList,
  validateAutomationNotification, validateAutomationNotificationPage, validateAutomationNotificationsReadAll, validateAutomationPreview, validateAutomationRun, validateAutomationRunPage } from './automation-response'

/** Old jobs stay editable without inventing a structured rule or revision. */
export interface AutomationJob extends Omit<CronJobV2, 'tenantId' | 'configuration' | 'revision' | 'scheduleRevision' | 'updatedAt' | 'cronExpr' | 'sessionId'> {
  tenantId?: string
  cronExpr?: string | null
  sessionId?: string | null
  configuration?: CronConfigurationV2
  revision?: number
  scheduleRevision?: number
  updatedAt?: number
}
export interface AutomationAgent { id: string; name: string; model?: string }
export interface AutomationSession { id: string; title: string; workspacePath?: string | null; agentId?: string }
export interface AutomationSessionBinding {
  started: boolean
  agentId: string | null
  agent: { id: string; name: string; description?: string } | null
}

async function ownedRequest<T>(input: EngineRequestInput): Promise<T> {
  const source = getEngineSource()
  const value = await requestOrThrow<T>(input)
  assertEngineSource(source)
  return value
}

export async function automationCapabilities(): Promise<CronCapabilities | null> {
  const source = getEngineSource()
  const response = await request<unknown>({ method: 'GET', path: '/cron/capabilities' })
  assertEngineSource(source)
  if (!response.ok) {
    if ([404, 40400, 501, 50100].includes(response.code)) return null
    throw new Error(response.message || t('automations.error.loadCapabilities'))
  }
  return validateAutomationCapabilities(response.data)
}
export interface AutomationRuntimeStatus {
  schedulerRunning: boolean
  enabledJobCount: number
  activeRunCount: number
  waitingRunCount: number
  unreadNotificationCount: number
}
export async function getAutomationRuntimeStatus(): Promise<AutomationRuntimeStatus | null> {
  const source = getEngineSource()
  const response = await request<unknown>({ method: 'GET', path: '/cron/runtime/status' })
  assertEngineSource(source)
  if (!response.ok) {
    if ([404, 40400, 501, 50100].includes(response.code)) return null
    return null
  }
  const value = response.data as Partial<AutomationRuntimeStatus> | undefined
  if (!value || typeof value !== 'object') return null
  return {
    schedulerRunning: Boolean(value.schedulerRunning),
    enabledJobCount: typeof value.enabledJobCount === 'number' ? value.enabledJobCount : 0,
    activeRunCount: typeof value.activeRunCount === 'number' ? value.activeRunCount : 0,
    waitingRunCount: typeof value.waitingRunCount === 'number' ? value.waitingRunCount : 0,
    unreadNotificationCount: typeof value.unreadNotificationCount === 'number' ? value.unreadNotificationCount : 0
  }
}
export interface AutomationMemorySnapshot {
  exists: boolean
  content: string
  byteLength: number
  maxBytes: number
  truncated: boolean
  updatedAt?: number
}
export async function getAutomationMemory(jobId: string): Promise<AutomationMemorySnapshot | null> {
  const source = getEngineSource()
  const response = await request<unknown>({ method: 'GET', path: `/cron/${encodeURIComponent(jobId)}/memory` })
  assertEngineSource(source)
  if (!response.ok) return null
  const value = response.data as Partial<AutomationMemorySnapshot> | undefined
  if (!value || typeof value !== 'object') return null
  return {
    exists: Boolean(value.exists),
    content: typeof value.content === 'string' ? value.content : '',
    byteLength: typeof value.byteLength === 'number' ? value.byteLength : 0,
    maxBytes: typeof value.maxBytes === 'number' ? value.maxBytes : 32768,
    truncated: Boolean(value.truncated),
    ...(typeof value.updatedAt === 'number' ? { updatedAt: value.updatedAt } : {})
  }
}
export async function clearAutomationMemory(jobId: string): Promise<boolean> {
  const data = await ownedRequest<{ cleared?: boolean }>({ method: 'DELETE', path: `/cron/${encodeURIComponent(jobId)}/memory` })
  return Boolean(data?.cleared)
}
export const listAutomations = async (): Promise<AutomationJob[]> => validateAutomationList(await ownedRequest({ method: 'GET', path: '/cron' }))
export const getAutomation = async (id: string): Promise<AutomationJob> => validateAutomationJob(await ownedRequest({ method: 'GET', path: `/cron/${encodeURIComponent(id)}` }), id)
export const saveAutomation = async (id: string | undefined, body: object): Promise<AutomationJob> => validateAutomationJob(await ownedRequest({ method: id ? 'PUT' : 'POST', path: id ? `/cron/${encodeURIComponent(id)}` : '/cron', body }), id)
export const setAutomationEnabled = async (id: string, enabled: boolean): Promise<AutomationJob> => validateAutomationJob(await ownedRequest({ method: 'POST', path: `/cron/${encodeURIComponent(id)}/${enabled ? 'enable' : 'disable'}`, body: {} }), id)
export const runAutomationNow = async (id: string) => validateAutomationRun(await ownedRequest({ method: 'POST', path: `/cron/${encodeURIComponent(id)}/run`, body: {} }), undefined, id)
export const deleteAutomation = (id: string): Promise<{ deleted: boolean }> => ownedRequest({ method: 'DELETE', path: `/cron/${encodeURIComponent(id)}` })

export async function deleteCompletedAutomations(confirmed: readonly AutomationJob[], isCurrent: () => boolean): Promise<{ removed: Set<string>; error?: string } | null> {
  const removed = new Set<string>()
  if (!isCurrent() || !confirmed.length) return null
  try {
    // Recheck the snapshot, never expand it to include jobs completed while the dialog was open.
    const latest = new Map((await listAutomations()).filter(isCompletedOnceJob).map(job => [job.id, job]))
    for (const job of confirmed) {
      const current = latest.get(job.id)
      if (!current || current.revision !== job.revision || !isCompletedOnceJob(job)) {
        throw new Error(t('automations.view.clearCompletedChanged'))
      }
    }
    for (const job of confirmed) {
      if (!isCurrent()) return null
      if ((await deleteAutomation(job.id))?.deleted !== true) throw new Error(t('automations.view.clearCompletedError'))
      removed.add(job.id)
    }
    return isCurrent() ? { removed } : null
  } catch (cause) {
    if (!isCurrent()) return null
    return { removed, error: cause instanceof Error && cause.message ? cause.message : t('automations.view.clearCompletedError') }
  }
}
export const previewAutomation = async (body: CronPreviewRequest) => validateAutomationPreview(await ownedRequest({ method: 'POST', path: '/cron/preview', body }), body.schedule)
export const getAutomationRuns = async (id: string, cursor?: string, includeArchived = true) => validateAutomationRunPage(await ownedRequest({ method: 'GET', path: `/cron/${encodeURIComponent(id)}/runs`, query: { limit: 24, ...(cursor ? { cursor } : {}), ...(!includeArchived ? { includeArchived: 'false' } : {}) } }), id)
export const getAutomationRun = async (id: string) => validateAutomationRun(await ownedRequest({ method: 'GET', path: `/cron/runs/${encodeURIComponent(id)}` }), id)
export const cancelAutomationRun = async (id: string) => validateAutomationRun(await ownedRequest({ method: 'POST', path: `/cron/runs/${encodeURIComponent(id)}/cancel`, body: {} }), id)
export const cleanupAutomationRunWorktree = async (id: string, deleteBranch = false) => validateAutomationRun(await ownedRequest({ method: 'POST', path: `/cron/runs/${encodeURIComponent(id)}/cleanup-worktree`, body: { deleteBranch } }), id)
export const archiveAutomationRun = async (id: string, options: { cleanupWorktree?: boolean; deleteBranch?: boolean } = {}) => validateAutomationRun(await ownedRequest({ method: 'POST', path: `/cron/runs/${encodeURIComponent(id)}/archive`, body: options }), id)
export const unarchiveAutomationRun = async (id: string) => validateAutomationRun(await ownedRequest({ method: 'POST', path: `/cron/runs/${encodeURIComponent(id)}/unarchive`, body: {} }), id)
export const getAutomationNotifications = async (cursor?: string, options?: { limit?: number; unreadOnly?: boolean }) => validateAutomationNotificationPage(await ownedRequest({
  method: 'GET',
  path: '/cron/notifications',
  query: {
    limit: options?.limit ?? 24,
    ...(cursor ? { cursor } : {}),
    ...(options?.unreadOnly ? { unreadOnly: 'true' } : {})
  }
}))
export const markAutomationNotificationRead = async (id: string) => validateAutomationNotification(await ownedRequest({ method: 'POST', path: `/cron/notifications/${encodeURIComponent(id)}/read`, body: {} }), id)
export async function markAllAutomationNotificationsRead(): Promise<CronNotificationsReadAllResult> {
  const source = getEngineSource()
  const response = await request<unknown>({ method: 'POST', path: '/cron/notifications/read-all', body: {} })
  assertEngineSource(source)
  if (response.ok) return validateAutomationNotificationsReadAll(response.data)
  if (![404, 40400, 501, 50100].includes(response.code)) {
    throw new Error(response.message || t('automations.error.markAllReadFailed'))
  }
  // Fallback for older engines that do not expose POST /cron/notifications/read-all yet.
  const seen = new Set<string>()
  let updatedCount = 0
  let lastReadAt = Date.now()
  let unreadCount = 0
  for (let round = 0; round < 50; round += 1) {
    const page = await getAutomationNotifications(undefined, { limit: 100, unreadOnly: true })
    assertEngineSource(source)
    unreadCount = page.unreadCount
    const fresh = page.items.filter(item => !seen.has(item.id))
    if (!fresh.length) break
    for (const item of fresh) {
      seen.add(item.id)
      const updated = await markAutomationNotificationRead(item.id)
      assertEngineSource(source)
      updatedCount += 1
      if (updated.readAt) lastReadAt = updated.readAt
    }
    if (page.unreadCount <= fresh.length && !page.nextCursor) {
      unreadCount = 0
      break
    }
  }
  return { updatedCount, unreadCount, readAt: lastReadAt }
}
export const getAutomationSessionBinding = async (id: string) => validateAutomationBinding(await ownedRequest({ method: 'GET', path: `/sessions/${encodeURIComponent(id)}/binding` }))
export const getAutomationAgents = async () => validateAutomationAgents(await ownedRequest({ method: 'GET', path: '/agents' }))
