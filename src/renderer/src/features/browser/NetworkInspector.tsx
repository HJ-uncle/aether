import { useEffect, useRef, useState, type JSX, type PointerEvent } from 'react'
import { useT } from '@renderer/core/i18n'
import type { BrowserTabState } from '@shared/browser'
import type { BrowserNetworkList, BrowserNetworkQuery } from '@shared/browser-network'
import { Icon } from '@renderer/ui/icons'
import { InlineNotice, useDismissedValue } from '@renderer/ui/InlineNotice'
import { PreviewSplit } from '@renderer/ui/PreviewSplit'
import { Select } from '@renderer/ui/Select'
import { NetworkRequestDetails } from './NetworkRequestDetails'
import { networkDuration, networkSize, networkStatus, requestName } from './network-format'
import './network-inspector.css'

const PAGE_SIZE = 50
const MIN_PAGE_HEIGHT = 96
const PREFERRED_MIN_DRAWER_HEIGHT = 200
const resourceTypes = [
  'Document',
  'Stylesheet',
  'Script',
  'XHR',
  'Fetch',
  'Image',
  'Font',
  'Media',
  'Other'
]

export function NetworkInspector({
  tab,
  onClose
}: {
  tab: BrowserTabState
  onClose: () => void
}): JSX.Element {
  const t = useT()
  const root = useRef<HTMLElement>(null)
  const [height, setHeight] = useState(380)
  const [maximumHeight, setMaximumHeight] = useState(0)
  const minimumHeight = Math.min(PREFERRED_MIN_DRAWER_HEIGHT, maximumHeight)
  const drawerHeight = Math.max(minimumHeight, Math.min(height, maximumHeight))
  const [query, setQuery] = useState<BrowserNetworkQuery>({ offset: 0, limit: PAGE_SIZE })
  const [result, setResult] = useState<{ key: string; data: BrowserNetworkList } | null>(null)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const queryKey = JSON.stringify(query)
  const warningsKey = result?.key === queryKey && result.data.warnings?.length ? result.data.warnings.join('\n') : ''
  const dismissedWarnings = useDismissedValue(warningsKey, `${tab.tabId}:${tab.navigationId}`)
  useEffect(() => {
    // Network records belong to one document load. Drop the rendered result
    // as soon as navigation changes; the next query then fills this drawer
    // with only the new document's capture stream.
    setResult(null)
    setSelectedId(null)
    setQuery((previous) => (previous.offset === 0 ? previous : { ...previous, offset: 0 }))
    setError('')
  }, [tab.tabId, tab.navigationId])
  useEffect(() => {
    const panel = root.current
    const parent = panel?.parentElement
    if (!parent || !panel) return
    let frame = 0
    const pixels = (value: string): number => Number.parseFloat(value) || 0
    const fixedSiblings = (): Element[] =>
      [...parent.children].filter(
        (child) => child !== panel && !child.matches('.browser-surface, .browser-empty')
      )
    const measure = (): void => {
      const parentStyle = getComputedStyle(parent)
      let fixedHeight = 0
      let flowChildren = 2
      for (const sibling of fixedSiblings()) {
        const style = getComputedStyle(sibling)
        if (style.display === 'none' || style.position === 'absolute' || style.position === 'fixed')
          continue
        fixedHeight +=
          sibling.getBoundingClientRect().height +
          pixels(style.marginTop) +
          pixels(style.marginBottom)
        flowChildren++
      }
      // Toolbars wrap independently when editor columns or IDE zoom change.
      // Measuring them avoids shrinking the native webpage out of existence.
      const available =
        parent.clientHeight -
        pixels(parentStyle.paddingTop) -
        pixels(parentStyle.paddingBottom) -
        pixels(parentStyle.rowGap) * Math.max(0, flowChildren - 1) -
        fixedHeight
      setMaximumHeight(Math.max(0, Math.floor(available - MIN_PAGE_HEIGHT)))
    }
    const observer = new ResizeObserver(measure)
    const observe = (): void => {
      observer.disconnect()
      observer.observe(parent)
      for (const sibling of fixedSiblings()) observer.observe(sibling)
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(measure)
    }
    const children = new MutationObserver(observe)
    children.observe(parent, { childList: true })
    observe()
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      children.disconnect()
    }
  }, [])
  useEffect(() => {
    let alive = true
    let reading = false
    const read = async (): Promise<void> => {
      if (reading) return
      reading = true
      try {
        const data = await window.aether.browser.network(
          tab.tabId,
          JSON.parse(queryKey) as BrowserNetworkQuery
        )
        if (alive) {
          setResult({ key: queryKey, data })
          setError('')
        }
      } catch (reason) {
        if (alive) setError(String(reason))
      } finally {
        reading = false
      }
    }
    void read()
    const timer = window.setInterval(() => void read(), 1500)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [tab.tabId, tab.navigationId, queryKey, revision])
  const data = result?.key === queryKey ? result.data : null
  const hasFilters = Boolean(
    query.url ||
    query.method ||
    query.resourceType ||
    query.status ||
    query.failedOnly ||
    query.minDurationMs
  )
  const filter = (change: Partial<BrowserNetworkQuery>): void => {
    setQuery((previous) => ({ ...previous, ...change, offset: 0 }))
    setSelectedId(null)
  }
  const resize = (event: PointerEvent<HTMLDivElement>): void => {
    const element = event.currentTarget
    const bounds = root.current?.getBoundingClientRect()
    if (!bounds) return
    event.preventDefault()
    element.setPointerCapture(event.pointerId)
    const startY = event.clientY
    const move = (next: globalThis.PointerEvent): void =>
      setHeight(
        Math.max(minimumHeight, Math.min(maximumHeight, bounds.height + startY - next.clientY))
      )
    const end = (): void => {
      element.removeEventListener('pointermove', move)
      element.removeEventListener('pointerup', end)
      element.removeEventListener('pointercancel', end)
      element.removeEventListener('lostpointercapture', end)
    }
    element.addEventListener('pointermove', move)
    element.addEventListener('pointerup', end)
    element.addEventListener('pointercancel', end)
    element.addEventListener('lostpointercapture', end)
  }
  const selected = data?.entries.find((entry) => entry.id === selectedId)
  const offset = data?.offset ?? query.offset ?? 0
  return (
    <section
      ref={root}
      className="network-inspector"
      aria-label={t('browser.common.networkPanelAria')}
      style={{ flexBasis: drawerHeight, borderTopWidth: drawerHeight === 0 ? 0 : undefined }}
    >
      <div
        className="network-inspector__resize"
        role="separator"
        aria-label={t('browser.network.inspector.resizeAria')}
        aria-orientation="horizontal"
        aria-valuemin={minimumHeight}
        aria-valuemax={maximumHeight}
        aria-valuenow={Math.round(drawerHeight)}
        tabIndex={0}
        onPointerDown={resize}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
          event.preventDefault()
          setHeight(
            Math.max(
              minimumHeight,
              Math.min(maximumHeight, drawerHeight + (event.key === 'ArrowUp' ? 24 : -24))
            )
          )
        }}
      />
      <div className="network-inspector__heading">
        <strong>{t('browser.common.networkTitle')}</strong>
        <span className="network-inspector__counts" role="status">
          {data
            ? `${t('browser.network.inspector.counts', { total: data.total, captured: data.captured })}${data.dropped ? t('browser.network.inspector.countsDropped', { dropped: data.dropped }) : ''}`
            : t('browser.common.loadingEllipsis')}
        </span>
        <div className="browser-spacer" />
        <button
          type="button"
          className="browser-tool"
          aria-label={t('browser.network.inspector.refresh')}
          title={t('browser.network.inspector.refresh')}
          onClick={() => setRevision((value) => value + 1)}
        >
          <Icon name="refresh" size={15} />
        </button>
        <button
          type="button"
          className="browser-tool"
          aria-label={t('browser.common.closeInspector')}
          title={t('browser.common.closeInspector')}
          onClick={onClose}
        >
          <Icon name="close" size={15} />
        </button>
      </div>
      <div className="network-inspector__workspace">
        <div className="network-inspector__filters">
          <div className="network-inspector__search">
            <Icon name="search" size={14} />
            <input
              className="field__input ui-input--compact"
              aria-label={t('browser.network.inspector.searchAria')}
              placeholder={t('browser.network.inspector.searchPlaceholder')}
              value={query.url ?? ''}
              onChange={(event) => filter({ url: event.target.value })}
            />
          </div>
          <Select
            value={query.method ?? ''}
            ariaLabel={t('browser.network.inspector.methodAria')}
            title={t('browser.network.inspector.methodAria')}
            width={140}
            options={[
              { value: '', label: t('browser.network.inspector.allMethods') },
              ...['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].map((value) => ({
                value,
                label: value
              }))
            ]}
            onChange={(method) => filter({ method })}
          />
          <Select
            value={query.resourceType ?? ''}
            ariaLabel={t('browser.network.inspector.typeAria')}
            title={t('browser.network.inspector.typeAria')}
            width={160}
            options={[
              { value: '', label: t('browser.network.inspector.allTypes') },
              ...resourceTypes.map((value) => ({ value, label: value }))
            ]}
            onChange={(resourceType) => filter({ resourceType })}
          />
          <Select
            value={query.status ?? ''}
            ariaLabel={t('browser.network.inspector.statusAria')}
            title={t('browser.network.inspector.statusAria')}
            width={150}
            options={[
              { value: '', label: t('browser.network.inspector.allStatuses') },
              { value: 'pending', label: t('browser.network.inspector.statusPending') },
              { value: '1xx', label: t('browser.network.inspector.status1xx') },
              { value: '2xx', label: t('browser.network.inspector.status2xx') },
              { value: '3xx', label: t('browser.network.inspector.status3xx') },
              { value: '4xx', label: t('browser.network.inspector.status4xx') },
              { value: '5xx', label: t('browser.network.inspector.status5xx') }
            ]}
            onChange={(status) => filter({ status })}
          />
          <Select
            value={String(query.minDurationMs ?? 0)}
            ariaLabel={t('browser.network.inspector.durationAria')}
            title={t('browser.network.inspector.durationAria')}
            width={160}
            options={[
              { value: '0', label: t('browser.network.inspector.durationAny') },
              { value: '500', label: t('browser.network.inspector.duration500') },
              { value: '1000', label: t('browser.network.inspector.duration1000') },
              { value: '3000', label: t('browser.network.inspector.duration3000') }
            ]}
            onChange={(value) => filter({ minDurationMs: Number(value) || undefined })}
          />
          <label className="network-inspector__failed">
            <input
              type="checkbox"
              checked={query.failedOnly ?? false}
              onChange={(event) => filter({ failedOnly: event.target.checked })}
            />
            {t('browser.network.inspector.failedOnly')}
          </label>
          {hasFilters ? (
            <button
              type="button"
              className="browser-tool"
              title={t('browser.network.inspector.clearFilters')}
              aria-label={t('browser.network.inspector.clearFilters')}
              onClick={() => {
                setQuery({ offset: 0, limit: PAGE_SIZE })
                setSelectedId(null)
              }}
            >
              <Icon name="filter-remove" size={15} />
            </button>
          ) : null}
        </div>
        {data?.warnings?.length && dismissedWarnings.visible ? (
          <InlineNotice
            className="network-message"
            role="status"
            onDismiss={dismissedWarnings.dismiss}
          >
            {data.warnings.map((warning) => (
              <p key={warning}>{warning}</p>
            ))}
          </InlineNotice>
        ) : null}
        {error ? (
          <InlineNotice
            className="network-message is-error"
            role="alert"
            onDismiss={() => setError('')}
          >
            {error}
          </InlineNotice>
        ) : null}
        <PreviewSplit
          className="network-inspector__content"
          storageKey="aether:browser-network-list"
          label={t('browser.network.inspector.listAria')}
          defaultRatio={50}
          min={20}
          max={75}
          listPosition="end"
          enabled={Boolean(selectedId)}
          list={<div className="network-list">
            <div className="network-list__scroll" aria-busy={!data}>
              <table className="network-list__table" aria-label={t('browser.network.inspector.listAria')}>
                <thead>
                  <tr>
                    <th>{t('browser.network.inspector.colRequest')}</th>
                    <th>{t('browser.network.inspector.colMethod')}</th>
                    <th>{t('browser.network.inspector.colStatus')}</th>
                    <th>{t('browser.network.inspector.colType')}</th>
                    <th>{t('browser.network.inspector.colDuration')}</th>
                    <th>{t('browser.network.inspector.colSize')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data?.entries.map((entry) => (
                    <tr
                      key={entry.id}
                      className={`${entry.id === selectedId ? 'is-selected' : ''}${entry.error || (entry.status ?? 0) >= 400 ? ' is-error' : ''}`}
                      onClick={() => setSelectedId(entry.id)}
                    >
                      <td>
                        <button
                          type="button"
                          className="network-list__request"
                          aria-label={t('browser.network.inspector.viewRequestAria', { method: entry.method, url: entry.url })}
                          title={entry.url}
                          aria-pressed={entry.id === selectedId}
                          onClick={() => setSelectedId(entry.id)}
                        >
                          <span>{requestName(entry.url)}</span>
                          <small>{entry.url}</small>
                        </button>
                      </td>
                      <td>{entry.method}</td>
                      <td title={entry.error}>{networkStatus(entry)}</td>
                      <td>{entry.resourceType ?? '—'}</td>
                      <td>{networkDuration(entry.durationMs)}</td>
                      <td>{networkSize(entry.transferredBytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {data?.entries.length === 0 ? (
                <p className="network-empty">
                  {hasFilters
                    ? t('browser.network.inspector.emptyFiltered')
                    : t('browser.network.inspector.empty')}
                </p>
              ) : null}
            </div>
            <div className="network-list__pagination">
              <span>
                {data?.total
                  ? `${offset + 1}–${offset + data.entries.length} / ${data.total}`
                  : t('browser.network.inspector.zeroRequests')}
              </span>
              <div className="browser-spacer" />
              <button
                type="button"
                className="browser-text-tool"
                aria-label={t('browser.network.inspector.prevAria')}
                disabled={offset === 0 || !data}
                onClick={() =>
                  setQuery((value) => ({ ...value, offset: Math.max(0, offset - PAGE_SIZE) }))
                }
              >
                {t('browser.network.inspector.prev')}
              </button>
              <button
                type="button"
                className="browser-text-tool"
                aria-label={t('browser.network.inspector.nextAria')}
                disabled={!data?.hasMore}
                onClick={() =>
                  setQuery((value) => ({
                    ...value,
                    offset: data?.nextOffset ?? offset + PAGE_SIZE
                  }))
                }
              >
                {t('browser.network.inspector.next')}
              </button>
            </div>
          </div>}
        >
          {selectedId ? (
            <NetworkRequestDetails
              key={`${tab.tabId}:${selectedId}`}
              tabId={tab.tabId}
              requestId={selectedId}
              entry={selected}
              refreshRevision={revision}
              onSelect={setSelectedId}
              onClose={() => setSelectedId(null)}
            />
          ) : null}
        </PreviewSplit>
      </div>
    </section>
  )
}
