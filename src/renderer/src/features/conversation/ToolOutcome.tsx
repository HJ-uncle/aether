import { useEffect, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { exportToolDiagnostics, toolFailureMessage } from '@renderer/core/engine/tool-feedback'
import { toast } from '@renderer/core/toast'
import { Icon } from '@renderer/ui/icons'
import { partialBatchSummary, sessionToolFeedback, type SessionToolFeedback } from './tool-feedback'
import './tool-outcome.css'

/** A step can fail during normal iteration; only the root run owns task alerts. */
export function ToolOutcome({ tool, feedback = sessionToolFeedback(tool), includeOutput = false }: {
  tool: ToolActivity; feedback?: SessionToolFeedback | null; includeOutput?: boolean
}): JSX.Element | null {
  const t = useT()
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1800)
    return () => window.clearTimeout(timer)
  }, [copied])
  if (!feedback?.detail) return null
  if (feedback.summaryOnly || ['empty-directory', 'deferred', 'not-executed'].includes(feedback.kind)) return <div className="work-tool-outcome" role="note">{feedback.detail}</div>
  const reason = toolFailureMessage(tool)
  const partial = feedback.kind === 'partial-success' ? partialBatchSummary(tool) : null
  const diagnostic = feedback.kind === 'denied' ? exportToolDiagnostics(tool) : [reason && reason !== feedback.detail && !tool.result.includes(reason) ? reason : '',
    ...(partial?.failures.map(failure => failure.path && failure.reason
      ? t('conversation.core.toolOutcome.failureEntry', { path: failure.path, reason: failure.reason })
      : failure.path || failure.reason || '') ?? []),
    includeOutput || feedback.diagnosticOnly ? tool.result : ''].filter(Boolean).join('\n')
  const copy = async (): Promise<void> => {
    try { await navigator.clipboard.writeText(exportToolDiagnostics(tool) || feedback.detail); setCopied(true) }
    catch { toast.error(t('conversation.core.toolOutcome.copyFailed')) }
  }
  return <div className="work-tool-outcome" role="note">
    <div className="work-tool-outcome__summary"><span>{feedback.detail}</span>
    <button type="button" aria-label={copied ? t('conversation.core.toolOutcome.copiedAria') : t('conversation.core.toolOutcome.copy')} title={copied ? t('conversation.core.toolOutcome.copied') : t('conversation.core.toolOutcome.copyTitle')} onClick={() => void copy()}>
      <Icon name={copied ? 'check' : 'copy'} size={12} /><span>{copied ? t('conversation.core.toolOutcome.copied') : t('conversation.core.toolOutcome.copy')}</span>
    </button></div>
    {diagnostic ? <details className="work-tool-outcome__diagnostic">
      <summary>{t('conversation.core.toolOutcome.diagnosticDetails')}</summary><pre>{diagnostic}</pre>
    </details> : null}
  </div>
}
