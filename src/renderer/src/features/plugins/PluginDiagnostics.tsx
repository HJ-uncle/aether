import { useCallback, useEffect, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import {
  getPluginRuntimeDiagnostics,
  resetPluginDiagnostics,
  type PluginRuntimeDiagnostics,
} from '@renderer/core/engine/plugins'
import { Icon } from '@renderer/ui/icons'
import { InlineNotice } from '@renderer/ui/InlineNotice'

export function PluginDiagnostics({ ready }: { ready: boolean }): JSX.Element {
  const t = useT()
  const [data, setData] = useState<PluginRuntimeDiagnostics | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const load = useCallback(async (): Promise<void> => {
    if (!ready) return
    setLoading(true)
    setError('')
    try {
      setData(await getPluginRuntimeDiagnostics())
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }, [ready])

  useEffect(() => { void load() }, [load])

  const handleReset = async (pluginId: string): Promise<void> => {
    setError('')
    setNotice('')
    try {
      await resetPluginDiagnostics(pluginId)
      setNotice(t('plugins.diagnostics.notice.reset', { pluginId }))
      await load()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const totalCalls = (data?.workerPool.hitCount ?? 0) + (data?.workerPool.coldStartCount ?? 0)
  const hitRate = totalCalls > 0 ? Math.round(((data?.workerPool.hitCount ?? 0) / totalCalls) * 100) : 0

  return (
    <div className="work-plugins__surface work-plugins__diagnostics">
      <div className="work-plugins__toolbar">
        <strong>{t('plugins.diagnostics.title')}</strong>
        <button type="button" className="btn btn--ghost" disabled={loading || !ready} onClick={() => { void load() }}>
          <Icon name="refresh" size={14} />{t('plugins.common.refresh')}
        </button>
      </div>
      {error ? <InlineNotice tone="error" onDismiss={() => setError('')}>{error}</InlineNotice> : null}
      {notice ? <InlineNotice onDismiss={() => setNotice('')}>{notice}</InlineNotice> : null}
      {data ? (
        <>
          <div className="work-plugins__diag-metrics">
            <span>{t('plugins.diagnostics.activeWorkers')}<strong>{data.workerPool.activeWorkers} / {data.workerPool.maxWorkers}</strong></span>
            <span>{t('plugins.diagnostics.hitRate')}<strong>{hitRate}%</strong>{t('plugins.diagnostics.hitRateDetail', { hits: data.workerPool.hitCount, coldStarts: data.workerPool.coldStartCount })}</span>
            <span>{t('plugins.diagnostics.backgroundCount')}<strong>{data.background.length}</strong></span>
          </div>
          {data.workerPool.workers.length ? (
            <ul className="work-plugins__source-list">
              {data.workerPool.workers.map((w, idx) => (
                <li key={`${w.pluginId}-${w.revision}-${idx}`} className="work-plugins__source-row">
                  <strong>{w.pluginId}</strong>
                  <code>r{w.revision}</code>
                  <span>PID {w.pid ?? '—'}</span>
                  <button type="button" className="btn btn--ghost" onClick={() => { void handleReset(w.pluginId) }}>{t('plugins.diagnostics.resetWorker')}</button>
                </li>
              ))}
            </ul>
          ) : <p className="work-plugins__note">{t('plugins.diagnostics.empty')}</p>}
        </>
      ) : loading ? <p className="work-plugins__note">{t('plugins.diagnostics.loading')}</p> : null}
    </div>
  )
}
