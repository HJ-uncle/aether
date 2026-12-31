import type { EngineSnapshot } from '@shared/ipc'
import type { EngineDiagnostics, EngineHealthDiagnostics, EngineStorageSnapshot } from '@shared/engine-diagnostics'
import { formatTime, t } from '@renderer/core/i18n'

const BINARY_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'] as const

export function usableResourceNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** Unsupported counters stay distinct from a genuine idle sample. */
export function formatResourceBytes(value: number | null | undefined): string {
  if (!usableResourceNumber(value)) return t('monitoring.common.unavailable')
  const unit =
    value === 0
      ? 0
      : Math.max(0, Math.min(BINARY_UNITS.length - 1, Math.floor(Math.log(value) / Math.log(1024))))
  const amount = value / 1024 ** unit
  const digits = unit === 0 || amount >= 100 ? 0 : amount >= 10 ? 1 : 2
  return `${Number(amount.toFixed(digits))} ${BINARY_UNITS[unit]}`
}

export function formatResourceRate(value: number | null | undefined): string {
  return usableResourceNumber(value) ? `${formatResourceBytes(value)}/s` : t('monitoring.common.unavailable')
}

export function formatResourcePercent(value: number | null | undefined): string {
  return usableResourceNumber(value) ? `${value.toFixed(1)}%` : t('monitoring.common.unavailable')
}

export function resourceFraction(
  used: number | null | undefined,
  total: number | null | undefined
): number | null {
  if (!usableResourceNumber(used) || !usableResourceNumber(total) || total === 0) return null
  return Math.min(100, Math.max(0, (used / total) * 100))
}

export function formatResourceTimestamp(value: number | null | undefined): string {
  if (!usableResourceNumber(value) || value === 0) return t('monitoring.common.notSampled')
  return formatTime(value)
}

export function resourceSampleIsStale(
  sampledAt: number | null | undefined,
  now: number,
  limitMs = 20_000
): boolean {
  return (
    !usableResourceNumber(sampledAt) ||
    sampledAt === 0 ||
    !usableResourceNumber(now) ||
    now - sampledAt > limitMs
  )
}

export function engineDiagnosticsIdentity(
  snapshot: Pick<
    EngineSnapshot,
    'mode' | 'baseUrl' | 'instanceId' | 'accountId' | 'pid' | 'dataDir'
  >
): string {
  return JSON.stringify([
    snapshot.mode,
    snapshot.baseUrl,
    snapshot.instanceId ?? null,
    snapshot.accountId ?? null,
    snapshot.pid,
    snapshot.dataDir ?? null
  ])
}

/** Heartbeat freshness uses the last successful identity-checked probe, never
 * an unrelated snapshot update or the time at which the monitor was opened. */
export function healthProbeFreshness(
  health: EngineHealthDiagnostics | null | undefined,
  now: number
): { state: 'fresh' | 'stale' | 'unknown'; label: string; ageMs: number | null } {
  if (!health || !usableResourceNumber(health.lastSuccessAt) || health.lastSuccessAt === 0 ||
    !usableResourceNumber(now)) return { state: 'unknown', label: t('monitoring.health.noSuccessCheck'), ageMs: null }
  const ageMs = Math.max(0, now - health.lastSuccessAt)
  const budget = usableResourceNumber(health.checkIntervalMs) && usableResourceNumber(health.failureThreshold)
    ? health.checkIntervalMs * health.failureThreshold : 0
  const stale = ageMs > Math.max(20_000, budget)
  const seconds = Math.floor(ageMs / 1000)
  const age = seconds < 60 ? t('monitoring.health.secondsAgo', { count: seconds }) : t('monitoring.health.minutesAgo', { count: Math.floor(seconds / 60) })
  return { state: stale ? 'stale' : 'fresh', label: stale ? t('monitoring.health.staleAge', { age }) : age, ageMs }
}

export function presentResourceHealth(
  snapshot: Pick<EngineSnapshot, 'phase'> & Partial<Pick<EngineSnapshot, 'mode'>>,
  diagnostics:
    | (Pick<EngineDiagnostics, 'health'> & {
        resources?: Pick<EngineDiagnostics['resources'], 'state'>
      })
    | null,
  now: number,
  failed: boolean
): { label: string; state: 'ok' | 'warning' | 'error' | 'unknown' } {
  if (snapshot.phase === 'error') return { label: t('monitoring.health.status.connectionError'), state: 'error' }
  if (snapshot.phase !== 'ready')
    return {
      label: snapshot.phase === 'installing' ? t('monitoring.health.status.initializing') : snapshot.phase === 'starting' ? t('monitoring.health.status.starting') : t('monitoring.health.status.notReady'),
      state: 'unknown'
    }
  if (!diagnostics)
    return { label: failed ? t('monitoring.health.status.sampleFailed') : t('monitoring.health.status.sampling'), state: failed ? 'warning' : 'unknown' }
  const health = diagnostics.health
  if (health.consecutiveFailures >= health.failureThreshold && health.failureThreshold > 0)
    return { label: t('monitoring.health.status.checkFailed'), state: 'error' }
  if (health.consecutiveFailures > 0) return { label: t('monitoring.health.status.checkAbnormal'), state: 'warning' }
  if (failed || healthProbeFreshness(health, now).state !== 'fresh')
    return { label: t('monitoring.health.status.stale'), state: 'warning' }
  // A remote engine cannot expose this machine's OS process counters. That
  // boundary does not imply a failed connection heartbeat.
  if (diagnostics.resources?.state === 'unavailable' && snapshot.mode !== 'remote')
    return { label: t('monitoring.health.status.telemetryUnavailable'), state: 'warning' }
  return { label: t('monitoring.health.status.ok'), state: 'ok' }
}

const STORAGE_LABEL_KEYS: Readonly<Record<string, string>> = {
  database: 'monitoring.storage.category.database',
  'database-wal': 'monitoring.storage.category.databaseWal',
  'database-shm': 'monitoring.storage.category.databaseShm',
  'history-jsonl': 'monitoring.storage.category.historyJsonl',
  'history-backups': 'monitoring.storage.category.historyBackups',
  'history-markers': 'monitoring.storage.category.historyMarkers',
  'history-other': 'monitoring.storage.category.historyOther',
  'audit-archive': 'monitoring.storage.category.auditArchive',
  'history-cold': 'monitoring.storage.category.historyCold',
  blobs: 'monitoring.storage.category.blobs',
  'command-logs': 'monitoring.storage.category.commandLogs',
  snapshots: 'monitoring.storage.category.snapshots',
  backups: 'monitoring.storage.category.backups',
  databases: 'monitoring.storage.category.database',
  sqlite: 'monitoring.storage.category.database',
  logs: 'monitoring.storage.category.logs',
  log: 'monitoring.storage.category.logs',
  history: 'monitoring.storage.category.history',
  sessions: 'monitoring.storage.category.history',
  conversations: 'monitoring.storage.category.history',
  artifacts: 'monitoring.storage.category.artifacts',
  attachments: 'monitoring.storage.category.attachments',
  uploads: 'monitoring.storage.category.uploads',
  workspaces: 'monitoring.storage.category.workspaces',
  workspace: 'monitoring.storage.category.workspaces',
  cache: 'monitoring.storage.category.cache',
  caches: 'monitoring.storage.category.cache',
  runtime: 'monitoring.storage.category.runtime',
  runtimes: 'monitoring.storage.category.runtime',
  memory: 'monitoring.storage.category.memory',
  config: 'monitoring.storage.category.config',
  other: 'monitoring.storage.category.other',
  unknown: 'monitoring.storage.category.unknown'
}

export function storageCategoryLabel(value: string): string {
  const key = STORAGE_LABEL_KEYS[value.toLowerCase()]
  return key ? t(key) : value
}

/** The bar uses physical bytes only; mixed SQLite records are never split by guesswork. */
export function storageCategorySegments(
  storage: EngineStorageSnapshot
): Array<{ category: string; bytes: number; files: number; percent: number }> {
  const rows = storage.categories.filter(
    (row) =>
      typeof row.category === 'string' &&
      usableResourceNumber(row.bytes) &&
      usableResourceNumber(row.files)
  )
  const sum = rows.reduce((total, row) => total + row.bytes, 0)
  const denominator = Math.max(
    usableResourceNumber(storage.totalBytes) ? storage.totalBytes : 0,
    sum
  )
  return rows.map((row) => ({
    ...row,
    percent: denominator > 0 ? (row.bytes / denominator) * 100 : 0
  }))
}
