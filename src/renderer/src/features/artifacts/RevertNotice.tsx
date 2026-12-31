import { useSyncExternalStore, type JSX } from 'react'
import { dismissRevertReport, getRevertReport, subscribeReverts } from '@renderer/core/engine/change-revert'
import { useT } from '@renderer/core/i18n'
import { ChangeRevertReport } from '../conversation/shared/ChangeRevertReport'
import './change-review.css'

/** Keep the latest receipt available across the right-hand results views. */
export function RevertNotice({ sessionId }: { sessionId: string }): JSX.Element | null {
  const t = useT()
  const report = useSyncExternalStore(subscribeReverts, () => getRevertReport(sessionId))
  if (!report) return null
  return <div className="work-revert-notice">
    <ChangeRevertReport report={report} label={t('artifacts.revert.reportLabel')} onDismiss={() => dismissRevertReport(sessionId)} />
  </div>
}
