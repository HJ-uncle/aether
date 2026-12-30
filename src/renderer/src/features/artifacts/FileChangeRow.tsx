import { memo, useMemo, type JSX } from 'react'
import type { EngineFileChange } from '@shared/ipc'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { Icon } from '@renderer/ui/icons'
import { useHoverDetail } from '@renderer/ui/useHoverDetail'
import { useT } from '@renderer/core/i18n'
import { diffApproximationHint } from '../conversation/shared/diff'
import { FileGlyph } from '../explorer/FileGlyph'
import { sessionFileChangeCode, sessionFileChangeStats, sessionFileIsNew } from './file-change-presentation'
import '../conversation/tool-details.css'

function toolStateLabel(state: ToolActivity['state'], t: ReturnType<typeof useT>): string {
  switch (state) {
    case 'running': return t('artifacts.fileChange.state.running')
    case 'done': return t('artifacts.fileChange.state.done')
    case 'error': return t('artifacts.fileChange.state.error')
    case 'unknown': return t('artifacts.fileChange.state.unknown')
    case 'cancelled': return t('artifacts.fileChange.state.cancelled')
    case 'waiting': return t('artifacts.fileChange.state.waiting')
    case 'interrupted': return t('artifacts.fileChange.state.interrupted')
  }
}

/** The inspector owns diff rendering; the transcript retains an actionable receipt. */
export const FileChangeRow = memo(function FileChangeRow({ change, state, onOpenChange }: {
  change: EngineFileChange
  state: ToolActivity['state']
  onOpenChange?: (change: EngineFileChange) => void
}): JSX.Element {
  const t = useT()
  const stats = useMemo(() => change.kind === 'delete' ? null : sessionFileChangeStats(change), [change])
  const path = change.displayPath || change.path
  const name = path.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) || path
  const action = change.kind === 'delete' ? t('artifacts.fileChange.action.delete') : sessionFileIsNew(change) ? t('artifacts.fileChange.action.create') : t('artifacts.fileChange.action.edit')
  const stateLabel = toolStateLabel(state, t)
  const failure = state === 'error' || state === 'interrupted'
  const { triggerProps, tooltip } = useHoverDetail({ enabled: true, label: action, preferredSide: 'above', content: <>
    <div className="logline-hover__heading"><strong>{action}</strong><span>{stateLabel}</span></div>
    <div className="logline-hover__target">{path}</div>
    <div className="work-file-change-row__hover-stats">{stats ? `${t('artifacts.fileChange.hoverStats', { added: stats.added, removed: stats.removed })}${stats.approximate ? `\n${diffApproximationHint()}` : ''}` : `${sessionFileChangeCode(change)} · ${action}`}</div>
  </> })
  return <><button {...triggerProps} type="button" className="work-file-change-row" data-change-id={change.id} data-tool-state={state}
    aria-label={t('artifacts.fileChange.rowAria', { action, path, state: stateLabel })}
    disabled={!onOpenChange} onClick={() => onOpenChange?.(change)}>
    <span className="work-file-change-row__icon" aria-hidden="true">{failure ? <Icon name="alert-circle" size={14} /> : state === 'waiting' ? <Icon name="clock-outline" size={14} />
        : state === 'cancelled' ? <Icon name="stop" size={14} /> : state === 'unknown' ? <Icon name="info" size={14} /> : <FileGlyph name={path} size={15} />}</span>
    <span className="work-file-change-row__action">{action}</span>
    <span className="work-file-change-row__name">{name}</span>
    {state !== 'done' ? <span className="work-file-change-row__state">{stateLabel}</span> : null}
    {stats && (stats.added > 0 || stats.removed > 0) ? <span className="work-file-change-row__stats"
      aria-label={t(stats.approximate ? 'artifacts.fileChange.statsAriaApprox' : 'artifacts.fileChange.statsAria', { added: stats.added, removed: stats.removed })}>
      {stats.approximate ? <span className="work-file-change-row__estimate">{t('artifacts.fileChange.approximate')}</span> : null}
      {stats.added > 0 ? <span className="work-file-change-row__added">+{stats.added}</span> : null}
      {stats.removed > 0 ? <span className="work-file-change-row__removed">-{stats.removed}</span> : null}
    </span> : <span className="work-file-change-row__code" data-change-code={sessionFileChangeCode(change)}>{sessionFileChangeCode(change)}</span>}
    <Icon name="chevron-right" size={12} className="work-file-change-row__chevron" />
  </button>{tooltip}</>
})
