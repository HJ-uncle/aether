import { useMemo, useState, type JSX } from 'react'
import type { EngineProcessDetail, EngineProcessTreeSnapshot } from '@shared/engine-diagnostics'
import { t as translate, useT } from '@renderer/core/i18n'
import { ErrorText } from '@renderer/ui/ErrorText'
import { Icon } from '@renderer/ui/icons'
import { formatResourceBytes, formatResourcePercent } from './engine-resource-presentation'
import { compareProcessValues, nextProcessSort, type ProcessSort, type ProcessSortKey } from './monitor-series'

const PROCESS_ROWS_LIMIT = 3
const PROCESS_COLLECTION_LIMIT = 24
function getColumns(tr: ReturnType<typeof useT>): ReadonlyArray<{ key: ProcessSortKey; label: string }> {
  return [
    { key: 'name', label: tr('monitoring.process.colName') },
    { key: 'cpu', label: 'CPU' },
    { key: 'rss', label: 'RSS' },
    { key: 'pid', label: 'PID' },
    { key: 'age', label: tr('monitoring.process.colAge') }
  ]
}

function processName(command: string, fallback: string): string {
  return command.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) || fallback
}

function formatProcessAge(ageMs: number | null): string {
  if (ageMs === null || !Number.isFinite(ageMs) || ageMs < 0) return '—'
  const seconds = Math.floor(ageMs / 1000)
  if (seconds < 60) return translate('monitoring.process.ageSeconds', { count: seconds })
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return translate('monitoring.process.ageMinutes', { count: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return translate('monitoring.process.ageHours', { count: hours })
  return translate('monitoring.process.ageDays', { count: Math.floor(hours / 24) })
}

export function EngineProcessTable({ processTree, collecting }: {
  processTree: EngineProcessTreeSnapshot | undefined
  collecting: boolean
}): JSX.Element {
  const t = useT()
  const columns = getColumns(t)
  const [sort, setSort] = useState<ProcessSort | null>(null)
  const [expanded, setExpanded] = useState(false)
  const rows = useMemo(() => {
    if (!processTree || processTree.state !== 'available') return []
    const indexed = processTree.processes.slice(0, PROCESS_COLLECTION_LIMIT).map((process, index) => ({ process, index }))
    if (!sort) return indexed
    return indexed.sort((a, b) => {
      const first = a.process, second = b.process
      const values: Record<ProcessSortKey, number | string | null> = {
        name: processName(first.command, first.name), cpu: first.cpu.percent,
        rss: first.memory.rssBytes, pid: first.pid, age: first.ageMs
      }
      const other: Record<ProcessSortKey, number | string | null> = {
        name: processName(second.command, second.name), cpu: second.cpu.percent,
        rss: second.memory.rssBytes, pid: second.pid, age: second.ageMs
      }
      return compareProcessValues(values[sort.key], other[sort.key], sort.direction) || a.index - b.index
    })
  }, [processTree, sort])
  const visible = expanded ? rows : rows.slice(0, PROCESS_ROWS_LIMIT)
  const activeLabel = sort ? t('monitoring.process.sortedBy', {
    column: columns.find(column => column.key === sort.key)?.label ?? '',
    direction: t(sort.direction === 'asc' ? 'monitoring.process.sortAsc' : 'monitoring.process.sortDesc')
  }) : ''
  return <section className="engine-panel engine-processes" aria-label={t('monitoring.process.aria')}>
    <header className="engine-panel__heading">
      <h2>{t('monitoring.process.colName')}</h2>
      <p>{processTree?.state === 'available' ? `${t('monitoring.process.subtitleCount', { count: processTree.totals.count })}${activeLabel ? ` · ${activeLabel}` : ''}` : t('monitoring.process.subtitle')}</p>
    </header>
    {processTree?.state !== 'available' ? <div className="engine-resource__storage-note">{processTree?.reason ? <ErrorText message={processTree.reason} fallback={t('monitoring.process.loadErrorFallback')} /> : collecting ? t('monitoring.process.loading') : t('monitoring.process.empty')}</div> : <>
      <div className="engine-processes__table-wrap" data-scroll-axis="x">
        <table className="engine-processes__table">
          <caption className="sr-only">{t('monitoring.process.caption')}</caption>
          <thead><tr>{columns.map(column => <th key={column.key} scope="col" aria-sort={sort?.key === column.key ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'}>
            <button type="button" aria-label={t('monitoring.process.sortByAria', { column: column.label })} onClick={() => setSort(current => nextProcessSort(current, column.key))}>
              {column.label}<span aria-hidden="true">{sort?.key === column.key ? <Icon name={sort.direction === 'asc' ? 'chevron-up' : 'chevron-down'} size={12} /> : null}</span>
            </button>
          </th>)}</tr></thead>
          <tbody>{visible.map(({ process }: { process: EngineProcessDetail; index: number }) => <tr key={`${process.pid}:${process.kind}`}>
            <th scope="row"><span className="engine-processes__name" style={{ paddingInlineStart: `${Math.min(process.depth, 6) * 12}px` }} title={process.command}>
              <span className="engine-processes__mark" data-kind={process.kind} aria-hidden="true" />
              {processName(process.command, process.name)}
            </span></th>
            <td>{process.cpu.percent === null ? t('monitoring.common.resample') : formatResourcePercent(process.cpu.percent)}</td>
            <td>{formatResourceBytes(process.memory.rssBytes)}</td>
            <td>{process.pid}</td>
            <td>{formatProcessAge(process.ageMs)}</td>
          </tr>)}</tbody>
        </table>
      </div>
      {rows.length > PROCESS_ROWS_LIMIT ? <button type="button" className="engine-processes__more" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
        {expanded ? t('monitoring.process.collapseRows', { limit: PROCESS_ROWS_LIMIT }) : t('monitoring.process.expandRows', { count: rows.length - PROCESS_ROWS_LIMIT })}
      </button> : null}
      {processTree.partial || processTree.processes.length > PROCESS_COLLECTION_LIMIT ? <p className="engine-resource__storage-note">{t('monitoring.process.partialNote')}</p> : null}
    </>}
  </section>
}
