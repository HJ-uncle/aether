import type { EngineRequestInput } from '@shared/ipc'
import { getEngineSource, getExpectedEngine, subscribeEngineSource } from './source'
import { requestSessionRefresh } from '../workbench/preview-request'
import { publishFileMutation } from '../workspace/file-mutation-events'
import { t } from '../i18n'

export type RevertStatus = 'reverted' | 'already_reverted' | 'conflict' | 'unavailable' | 'failed'
export interface RevertItem {
  id: string
  path: string
  status: RevertStatus
  message?: string
  expectedHash?: string
  actualHash?: string
  entryType?: 'file' | 'directory'
}
export interface RevertReport {
  results: RevertItem[]
  total: number
  reverted: number
  conflicts: number
  unavailable: number
  failed: number
  removedDirectories?: string[]
}
export interface ConversationRollbackReport extends RevertReport {
  historyTruncated: boolean
  removedFrom?: string
}
export interface RevertIntent {
  sessionId: string
  ids?: string[]
  createdAfter?: number
  fromTurnId?: string
  scope?: 'pending' | 'all'
  reviewedCommandChangeIds?: string[]
}
export interface RevertPreview {
  total: number
  changes: Array<{ id: string; path: string; status: string; requiresExplicitRevert?: boolean; entryType?: 'file' | 'directory' }>
}
type Request = <T>(input: EngineRequestInput) => Promise<T>
interface HistoryRow {
  id?: string
  role?: string
  content?: unknown
  createdAt?: number
  conversationId?: string
}

const reports = new Map<string, RevertReport>()
const outcomes = new Map<string, RevertItem>()
const listeners = new Set<() => void>()

// Session and change IDs can be reused by a different engine or restored database.
subscribeEngineSource(() => {
  reports.clear()
  outcomes.clear()
  for (const listener of listeners) listener()
})

function bindRevertSource(request: Request): { request: Request; assertCurrent: () => void } {
  const source = getEngineSource()
  const expectedEngine = getExpectedEngine()
  const assertCurrent = (): void => {
    if (source !== getEngineSource()) throw new Error(t('core.revert.connChanged'))
  }
  return {
    assertCurrent,
    request: async <T>(input: EngineRequestInput): Promise<T> => {
      assertCurrent()
      try {
        const result = await request<T>({ ...input, expectedEngine: input.expectedEngine ?? expectedEngine })
        assertCurrent()
        return result
      } catch (error) {
        assertCurrent()
        throw error
      }
    }
  }
}

export function subscribeReverts(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export function getRevertReport(sessionId: string): RevertReport | null {
  return reports.get(sessionId) ?? null
}
export function getRevertOutcome(id: string): RevertItem | null {
  return outcomes.get(id) ?? null
}
export function dismissRevertReport(sessionId: string): void {
  reports.delete(sessionId)
  for (const listener of listeners) listener()
}
export function revertComplete(report: RevertReport): boolean {
  return report.conflicts === 0 && report.unavailable === 0 && report.failed === 0 && report.results.length === report.total && report.results.every(
    (item) => item.status === 'reverted' || item.status === 'already_reverted'
  )
}
export const revertStatusLabel: Record<RevertStatus, string> = {
  get reverted() { return t('core.revert.statusReverted') },
  get already_reverted() { return t('core.revert.statusAlreadyReverted') },
  get conflict() { return t('core.revert.statusConflict') },
  get unavailable() { return t('core.revert.statusUnavailable') },
  get failed() { return t('core.revert.statusFailed') }
}

export function revertSummary(report: RevertReport): string {
  if (report.total === 0) return t('core.revert.nothingToRevert')
  const restored = report.results.filter((item) => item.status === 'reverted')
  const files = restored.filter(item => item.entryType !== 'directory')
  const directories = new Set([
    ...restored.filter(item => item.entryType === 'directory').map(item => item.path),
    ...(report.removedDirectories ?? [])
  ]).size
  const parts = [t('core.revert.summaryRestored', { files: new Set(files.map((item) => item.path)).size, dirs: directories ? t('core.revert.summaryDirsSuffix', { count: directories }) : '', changes: restored.length })]
  for (const status of ['already_reverted', 'conflict', 'unavailable', 'failed'] as const) {
    const count = report.results.filter((item) => item.status === status).length
    if (count) parts.push(t('core.revert.summaryStatusCount', { label: revertStatusLabel[status], count }))
  }
  return parts.join('；')
}

export function groupRevertResults(report: RevertReport): Array<{ path: string; items: RevertItem[] }> {
  const groups = new Map<string, RevertItem[]>()
  for (const item of report.results) {
    const group = groups.get(item.path) ?? []
    group.push(item)
    groups.set(item.path, group)
  }
  return Array.from(groups, ([path, items]) => ({ path, items }))
}

/** Selection belongs to the server: an omitted ids field must never become the visible UI list. */
export async function revertChanges(request: Request, intent: RevertIntent): Promise<RevertReport> {
  const operation = bindRevertSource(request)
  const report = await operation.request<RevertReport>({
    method: 'POST', path: '/changes/revert-batch', body: intent
  })
  operation.assertCurrent()
  if (!report || !Array.isArray(report.results) || !Number.isInteger(report.total) || report.total < 0) {
    throw new Error(t('core.revert.invalidResponseKept'))
  }
  publishRevertReport(intent.sessionId, report)
  operation.assertCurrent()
  return report
}

function publishRevertReport(sessionId: string, report: RevertReport): void {
  reports.set(sessionId, report)
  for (const item of report.results) outcomes.set(item.id, item)
  const revertedPaths = new Set([...report.results.filter(item => item.status === 'reverted').map(item => item.path), ...(report.removedDirectories ?? [])])
  for (const path of revertedPaths) publishFileMutation({ source: getEngineSource(), sessionId, path, operation: 'revert' })
  requestSessionRefresh(getEngineSource(), sessionId)
  for (const listener of listeners) listener()
}

/** Stable message and turn IDs are required; neither content nor timestamps select rollback scope. */
export function locateRevertRow(rows: HistoryRow[], target: { id: string; role: string; content: string }): HistoryRow {
  if (target.role !== 'user') throw new Error(t('core.revert.userOnly'))
  const row = rows.find((item) => item.id === target.id && item.role === 'user')
  if (!row?.id || !row.conversationId) throw new Error(t('core.revert.missingStableTurn'))
  return row
}

export async function revertConversationFrom(
  request: Request,
  sessionId: string,
  target: { id: string; role: string; content: string },
  confirm?: (preview: RevertPreview) => Promise<boolean>
): Promise<RevertReport | null> {
  const operation = bindRevertSource(request)
  const rows = await operation.request<HistoryRow[]>({ method: 'GET', path: '/conversation/history', query: { sessionId } })
  operation.assertCurrent()
  if (!Array.isArray(rows)) throw new Error(t('core.revert.readHistoryFailed'))
  const row = locateRevertRow(rows, target)
  const intent: RevertIntent = { sessionId, scope: 'all', fromTurnId: row.conversationId }
  const preview = await operation.request<RevertPreview>({ method: 'POST', path: '/changes/revert-preview', body: intent })
  if (!preview || !Array.isArray(preview.changes) || preview.total !== preview.changes.length) throw new Error(t('core.revert.incompleteScope'))
  if (confirm && !await confirm(preview)) return null
  operation.assertCurrent()
  const reviewedCommandChangeIds = preview.changes.filter(item => item.requiresExplicitRevert && item.status !== 'reverted').map(item => item.id)
  if (reviewedCommandChangeIds.length && !confirm) throw new Error(t('core.revert.needsConfirmScope'))
  const requestKey = crypto.randomUUID()
  let response: ConversationRollbackReport
  try {
    // The engine holds one mutation lease while stopping producers, reverting
    // files and truncating history. Separate writes leave an unsafe gap.
    response = await operation.request<ConversationRollbackReport>({ method: 'POST', path: '/conversation/rollback',
      body: { sessionId, messageId: row.id, reviewedCommandChangeIds, requestKey } })
    operation.assertCurrent()
    if (!response || !Array.isArray(response.results) || !Number.isInteger(response.total) || response.total < 0 ||
      typeof response.historyTruncated !== 'boolean') throw new Error(t('core.revert.invalidResponseReload'))
  } catch (error) {
    operation.assertCurrent()
    // A lost acknowledgement says nothing about the committed disk state.
    // Invalidate previews and directory observers before the caller recovers
    // the authoritative conversation snapshot; never replay this mutation.
    for (const path of new Set(preview.changes.map(change => change.path)))
      publishFileMutation({ source: getEngineSource(), sessionId, path, operation: 'revert' })
    requestSessionRefresh(getEngineSource(), sessionId)
    throw error
  }
  const { historyTruncated, removedFrom, ...report } = response
  publishRevertReport(sessionId, report)
  if (!revertComplete(report)) throw new Error(t('core.revert.partialHistoryKept', { summary: revertSummary(report) }))
  if (!historyTruncated || removedFrom !== row.id)
    throw new Error(t('core.revert.unconfirmedHistory'))
  return report
}
