import { useId, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { groupRevertResults, revertComplete, revertStatusLabel, revertSummary, type RevertReport } from '@renderer/core/engine/change-revert'
import { Icon } from '@renderer/ui/icons'
import { FileGlyph } from '../../explorer/FileGlyph'
import './change-revert-report.css'

interface ChangeRevertReportProps {
  report: RevertReport
  onDismiss: () => void
  label?: string
}

/** All entry points present the same receipt; a new receipt resets disclosure,
 * while unrelated refreshes preserve the reader's choice. */
export function ChangeRevertReport(props: ChangeRevertReportProps): JSX.Element {
  return <ReportContent key={JSON.stringify(props.report)} {...props} />
}

function ReportContent({ report, onDismiss, label }: ChangeRevertReportProps): JSX.Element {
  const t = useT()
  const resolvedLabel = label ?? t('conversation.s1.revert.defaultAriaLabel')
  const complete = revertComplete(report)
  const empty = complete && report.total === 0
  const previouslyReverted = complete && !empty && report.results.every(item => item.status === 'already_reverted')
  const hasRestored = report.results.some(item => item.status === 'reverted' || item.status === 'already_reverted')
  const [expanded, setExpanded] = useState(!complete)
  const detailsId = useId()
  const missing = Math.max(0, report.total - report.results.length)
  const title = empty ? t('conversation.s1.revert.titleEmpty') : !complete ? hasRestored ? t('conversation.s1.revert.titlePartial') : t('conversation.s1.revert.titleIncomplete') : previouslyReverted ? t('conversation.s1.revert.titlePreviouslyReverted') : t('conversation.s1.revert.titleComplete')
  return <section className="change-revert-report" aria-label={resolvedLabel} aria-live="polite" data-complete={complete}>
    <div className="change-revert-report__header">
      <span className="change-revert-report__icon"><Icon name={empty ? 'info' : complete ? 'check' : 'alert-circle'} size={15} /></span>
      <div className="change-revert-report__heading">
        <strong>{title}</strong>
        {!empty ? <span className="change-revert-report__count">{t('conversation.s1.revert.changeCount', { count: report.total })}</span> : null}
      </div>
      <div className="change-revert-report__controls">
        {!empty ? <button type="button" className="change-revert-report__button" aria-label={t('conversation.s1.revert.perFileResults')} aria-expanded={expanded} aria-controls={detailsId} onClick={() => setExpanded(value => !value)}>
          <span>{t('conversation.s1.revert.details')}</span><Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={12} />
        </button> : null}
        <button type="button" className="change-revert-report__button change-revert-report__dismiss" aria-label={t('conversation.s1.revert.dismiss')} title={t('conversation.s1.revert.dismiss')} onClick={onDismiss}><Icon name="close" size={14} /></button>
      </div>
    </div>
    {!empty ? <div className="change-revert-report__details" id={detailsId} hidden={!expanded}>
      <p className="change-revert-report__summary">{revertSummary(report)}</p>
      {!complete ? <p className="change-revert-report__hint">{missing ? t('conversation.s1.revert.hintMissing', { count: missing }) : report.results.length !== report.total ? t('conversation.s1.revert.hintMismatch') : t('conversation.s1.revert.hintDefault')}</p> : null}
      <ul>{groupRevertResults(report).map(({ path, items }) => <li key={path}>
        <span className="change-revert-report__file-icon">{items.every(item => item.entryType === 'directory')
          ? <Icon name="folder-outline" size={16} /> : <FileGlyph name={path} size={16} />}</span>
        <div className="change-revert-report__file">
          <span className="change-revert-report__path">{path.replace(/\\/g, '/') || t('conversation.s1.revert.missingPathChange')}</span>
          <span className="change-revert-report__statuses">{[...new Set(items.map(item => item.status))].map(status => <span key={status} data-status={status}>{t('conversation.s1.revert.statusCount', { status: revertStatusLabel[status], count: items.filter(item => item.status === status).length })}</span>)}</span>
          {[...new Set(items.map(item => item.message).filter(Boolean))].map(message => <p className="change-revert-report__message" key={message}>{message}</p>)}
        </div>
      </li>)}</ul>
    </div> : null}
  </section>
}
