import type { EngineSnapshot } from '@shared/ipc'

import { t } from '../i18n'
export function accountConnectionIssue(snapshot: EngineSnapshot): boolean {
  return snapshot.phase === 'error' && (snapshot.connectionIssue === 'authentication-required' || snapshot.connectionIssue === 'http-trust-required')
}

/** A heartbeat retry and a first connection share a phase; localized diagnostic text is not an API. */
export function connectionLabel(snapshot: EngineSnapshot): string {
  if (snapshot.phase === 'error') {
    if (snapshot.connectionIssue === 'authentication-required') return snapshot.mode === 'embedded' ? t('core.connection.startFailed') : t('core.connection.authRequired')
    if (snapshot.connectionIssue === 'http-trust-required') return t('core.connection.trustRequired')
    if (snapshot.connectionIssue === 'instance-token') return t('core.connection.checkInstanceToken')
    return t('core.connection.error')
  }
  switch (snapshot.phase) {
    case 'starting': return (snapshot.reconnectAttempt ?? 0) > 0 ? t('core.connection.reconnecting') : snapshot.mode === 'remote' ? t('core.connection.connecting') : t('core.connection.starting')
    case 'ready': return t('core.connection.ready')
    case 'installing': {
      const percent = snapshot.installProgress?.percent
      return typeof percent === 'number' && Number.isFinite(percent)
        ? t('core.connection.initializingPercent', { percent: Math.max(0, Math.min(100, Math.round(percent))) })
        : t('core.connection.initializing')
    }
    case 'stopping': return snapshot.mode === 'remote' || snapshot.adopted ? t('core.connection.disconnecting') : t('core.connection.stopping')
    case 'idle': return snapshot.mode === 'remote' ? t('core.connection.disconnected') : t('core.connection.stopped')
  }
}

export function installProgressSummary(snapshot: EngineSnapshot): {
  phase: 'preparing' | 'extracting' | 'verifying'
  percent: number | null
  message: string
} | null {
  if (snapshot.phase !== 'installing') return null
  const progress = snapshot.installProgress
  const percent = typeof progress?.percent === 'number' && Number.isFinite(progress.percent)
    ? Math.max(0, Math.min(100, Math.round(progress.percent)))
    : null
  return {
    phase: progress?.phase ?? 'preparing',
    percent,
    message: progress?.message?.trim() || t('core.connection.firstInitMessage')
  }
}

export function portDescription(snapshot: EngineSnapshot): string {
  if (snapshot.mode !== 'embedded' || snapshot.phase !== 'ready' || !snapshot.portFallbackReason) return snapshot.baseUrl || (snapshot.attemptedPort ? t('core.connection.attemptedPort', { port: snapshot.attemptedPort }) : t('core.connection.noAddress'))
  const reason = snapshot.portFallbackReason === 'occupied' ? t('core.connection.portOccupied') : snapshot.portFallbackReason === 'restricted' ? t('core.connection.portRestricted') : t('core.connection.portReserved')
  return t('core.connection.portFallback', { reason, port: snapshot.port ?? '' })
}

export function connectionDescription(snapshot: EngineSnapshot): string | null {
  if (snapshot.mode !== 'embedded' || snapshot.phase !== 'ready' || !snapshot.portFallbackReason) return null
  return t('core.connection.portFallbackDesc', { description: portDescription(snapshot) })
}

export function runtimeSourceLabel(snapshot: EngineSnapshot): string {
  if (snapshot.mode === 'remote') return t('core.connection.sourceServer')
  if (snapshot.adopted) return t('core.connection.sourceAdopted')
  if (!snapshot.runtimeSource) return '—'
  return { env: t('core.connection.sourceEnv'), bundled: t('core.connection.sourceBundled'), imported: t('core.connection.sourceImported'), 'dev-sibling': t('core.connection.sourceDevSibling') }[snapshot.runtimeSource]
}
