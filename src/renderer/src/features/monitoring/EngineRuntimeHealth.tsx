import { useEffect, useRef, useState, type JSX, type RefObject } from 'react'
import type { EngineSnapshot } from '@shared/ipc'
import { useT } from '@renderer/core/i18n'
import { ErrorText } from '@renderer/ui/ErrorText'
import { request } from '@renderer/core/engine/client'
import { engineConnectionKey, getEngineSource, getExpectedEngine } from '@renderer/core/engine/source'
import { useWorkbenchVisible } from '@renderer/core/platform/workbench-visibility'
import { engineDiagnosticsIdentity, formatResourceBytes, formatResourceTimestamp } from './engine-resource-presentation'
import { createEngineRuntimeSampler, type EngineRuntimeState } from './engine-runtime'
import { EngineMonitorRefreshButton } from './EngineMonitorRefreshButton'
import './engine-runtime-health.css'

/** Local refresh reads runtime directly; the header invokes the same reader via
 * refreshRef when collecting the whole page. Neither path schedules a poll. */
export function EngineRuntimeHealth({ snapshot, refreshRef, onCollecting, refreshing }: {
  snapshot: EngineSnapshot
  refreshRef: RefObject<(() => Promise<void>) | null>
  onCollecting: (busy: boolean) => void
  refreshing: boolean
}): JSX.Element {
  const t = useT()
  const identity = engineDiagnosticsIdentity(snapshot)
  const latestIdentity = useRef(identity); latestIdentity.current = identity
  const [open, setOpen] = useState(false)
  const visible = useWorkbenchVisible()
  const [result, setResult] = useState<{ identity: string; value: EngineRuntimeState } | null>(null)
  const samplerRef = useRef<ReturnType<typeof createEngineRuntimeSampler> | null>(null)
  useEffect(() => {
    const source = getEngineSource(), expectedEngine = { mode: snapshot.mode, baseUrl: snapshot.baseUrl, instanceId: snapshot.instanceId, accountId: snapshot.accountId }
    const sampler = createEngineRuntimeSampler({
      target: { instanceId: snapshot.instanceId, pid: snapshot.pid },
      current: () => latestIdentity.current === identity && getEngineSource() === source && engineConnectionKey({ ...expectedEngine, phase: snapshot.phase }) === engineConnectionKey({ ...getExpectedEngine(), phase: snapshot.phase }),
      read: () => request<unknown>({ method: 'GET', path: '/performance/runtime?refresh=true', expectedEngine }),
      publish: value => setResult({ identity, value }),
      busy: onCollecting
    })
    samplerRef.current = sampler
    refreshRef.current = sampler.retry
    return () => { sampler.dispose(); if (samplerRef.current === sampler) samplerRef.current = null; if (refreshRef.current === sampler.retry) refreshRef.current = null }
  }, [identity, snapshot.phase, snapshot.entryPath, snapshot.runtimeSource, refreshRef, onCollecting])
  useEffect(() => { samplerRef.current?.setActive(open && visible && snapshot.phase === 'ready') }, [identity, snapshot.phase, snapshot.entryPath, snapshot.runtimeSource, open, visible])

  const value = result?.identity === identity ? result.value : null
  const sample = value?.sample
  const warming = sample?.eventLoop.state !== 'available'
  const active = open && visible && snapshot.phase === 'ready'
  const message = !open ? t('monitoring.runtime.idleHint')
    : snapshot.phase !== 'ready' ? t('monitoring.runtime.notReadyHint')
      : !visible ? t('monitoring.runtime.pausedHint')
        : value?.message || (value?.phase === 'loading' ? t('monitoring.runtime.loading') : value?.cached ? t('monitoring.runtime.cachedHint') : sample ? warming ? t('monitoring.runtime.warmingHint') : t('monitoring.runtime.loadedHint') : t('monitoring.runtime.noSampleHint'))
  const displaySample = open && sample
  const numberMs = (number: number | undefined) => number === undefined ? t('monitoring.common.resampleOnRefresh') : `${number.toFixed(1)} ms`
  return <details className="engine-disclosure engine-runtime" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><span>{t('monitoring.runtime.title')}</span>{open ?
      <EngineMonitorRefreshButton label={t('monitoring.runtime.refresh')} busy={refreshing}
        disabled={!active} onRefresh={() => samplerRef.current?.retry()} /> : <small>{t('monitoring.runtime.expand')}</small>}</summary>
    <div className="engine-runtime__body engine-disclosure__body" aria-label={t('monitoring.runtime.panelAria')} data-runtime-state={!active ? 'paused' : value?.phase ?? 'idle'}>
      <div className="engine-runtime__status" role="status">{active && value?.phase === 'error' ? <ErrorText message={message} fallback={t('monitoring.runtime.loadErrorFallback')} /> : message}</div>
      {displaySample ? <>
        <dl className="engine-runtime__stats">
          <div><dt>{t('monitoring.runtime.v8Heap')}</dt><dd>{formatResourceBytes(sample.memory.heapUsedBytes)}</dd><small>{t('monitoring.runtime.heapMeta', { total: formatResourceBytes(sample.memory.heapTotalBytes), limit: formatResourceBytes(sample.memory.heapLimitBytes) })}</small></div>
          <div><dt>{t('monitoring.runtime.rss')}</dt><dd>{formatResourceBytes(sample.memory.rssBytes)}</dd><small>{t('monitoring.runtime.rssMeta', { pid: sample.pid })}</small></div>
          <div><dt>{t('monitoring.runtime.external')}</dt><dd>{formatResourceBytes(sample.memory.externalBytes)}</dd><small>{t('monitoring.runtime.externalMeta', { value: formatResourceBytes(sample.memory.arrayBuffersBytes) })}</small></div>
          <div><dt>{t('monitoring.runtime.elu')}</dt><dd>{warming || sample.eventLoop.utilization === null ? t('monitoring.common.resampleOnRefresh') : `${(sample.eventLoop.utilization * 100).toFixed(1)}%`}</dd><small>{t('monitoring.runtime.eluInterval', { interval: sample.eventLoop.intervalMs === null ? t('monitoring.common.notProvided') : t('monitoring.runtime.seconds', { value: (sample.eventLoop.intervalMs / 1000).toFixed(1) }) })}</small></div>
          <div><dt>{t('monitoring.runtime.delayP95')}</dt><dd>{warming ? t('monitoring.common.resampleOnRefresh') : numberMs(sample.eventLoop.delay?.p95Ms)}</dd><small>{t('monitoring.runtime.delayMeta', { mean: warming ? t('monitoring.common.resampleOnRefresh') : numberMs(sample.eventLoop.delay?.meanMs), max: warming ? t('monitoring.common.resampleOnRefresh') : numberMs(sample.eventLoop.delay?.maxMs) })}</small></div>
        </dl>
        <p className="engine-runtime__note">{t('monitoring.runtime.delayResolutionNote', { resolution: sample.collection.delayResolutionMs })}</p>
        <p className="engine-runtime__note">{sample.collection.sampleWindowMs === undefined
          ? t('monitoring.runtime.legacyCacheNote', { minSeconds: sample.collection.minIntervalMs / 1000, idleSeconds: sample.collection.idleTimeoutMs / 1000 })
          : t('monitoring.runtime.onDemandWindowNote', { windowMs: sample.collection.sampleWindowMs })}</p>
        <footer className="engine-runtime__footer"><span data-sampled-at={sample.sampledAt}>{t('monitoring.runtime.sampleFooter', { timestamp: `${formatResourceTimestamp(sample.sampledAt)}.${String(Math.floor(sample.sampledAt) % 1000).padStart(3, '0')}`, kind: value?.cached ? t('monitoring.runtime.sampleCached') : t('monitoring.runtime.sampleFresh') })}</span><span>{t('monitoring.runtime.uptimeFooter', { minutes: (sample.uptimeMs / 60000).toFixed(1), pid: sample.pid })}</span></footer>
      </> : <dl className="engine-runtime__missing"><div><dt>{t('monitoring.runtime.v8Heap')}</dt><dd>{t('monitoring.common.notProvided')}</dd></div><div><dt>{t('monitoring.runtime.delayLabel')}</dt><dd>{t('monitoring.common.notProvided')}</dd></div></dl>}
      <p className="engine-runtime__note">{t('monitoring.runtime.scopeNote')}</p>
    </div>
  </details>
}
