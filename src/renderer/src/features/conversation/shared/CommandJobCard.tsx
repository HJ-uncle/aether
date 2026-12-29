import { useEffect, useId, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { t, useT } from '@renderer/core/i18n'
import { cleanTerminalOutput } from '@shared/ansi'
import { useApp } from '@renderer/core/app-context'
import { presentClientIssue, type ClientIssue } from '@renderer/core/errors/client-issue'
import { nextReadDelay } from '@renderer/core/errors/read-recovery'
import { sanitizeDiagnostic } from '@renderer/core/errors/issue-diagnostics'
import { IssueNotice } from '@renderer/ui/IssueNotice'
import { getEngineSource } from '@renderer/core/engine/source'
import { useWorkbenchVisible } from '@renderer/core/platform/workbench-visibility'
import type { CommandJobSnapshot } from '@shared/command-job'
import { sandboxBadgeInfo } from '@renderer/core/engine/command-sandbox'
import { commandJobActive, commandJobDisplayLabel, commandJobInvocation, commandJobStopMessage, commandToolState, mergeCommandJob } from '@renderer/core/engine/command-job-state'
import {
  guardianReviewToDecisionMeta,
  normalizeGuardianDecisionMeta,
  type GuardianDecisionMeta,
  type ToolGuardianReviewState
} from '@renderer/core/engine/security'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { cancelCommandJob, commandJobMissing, deleteCommandJob, ingestCommandJob, refreshCommandJobs, refreshCommandOutput, restartCommandJob, useCommandJob } from '@renderer/core/engine/command-job-store'
import { MotionPresence, useMotionVisibility } from '@renderer/ui/MotionPresence'
import { Icon } from '@renderer/ui/icons'
import { ToolIcon } from './tool-icon'
import { useCollapseMemory } from './useCollapseMemory'
import { useHoverDetail } from '@renderer/ui/useHoverDetail'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { exportToolDiagnostics } from '@renderer/core/engine/tool-feedback'
import { toast } from '@renderer/core/toast'
import { ToolOutcome } from '../ToolOutcome'
import { sessionToolFeedback } from '../tool-feedback'
import './command-receipt.css'

const GUARDIAN_RISK_KEYS: Record<GuardianDecisionMeta['riskLevel'], string> = {
  low: 'conversation.s1.guardian.riskLow',
  medium: 'conversation.s1.guardian.riskMedium',
  high: 'conversation.s1.guardian.riskHigh',
  unknown: 'conversation.s1.guardian.riskUnknown'
}
const GUARDIAN_BADGE_STYLE = {
  flex: 'none',
  display: 'inline-flex',
  alignItems: 'center',
  padding: '1px 6px',
  borderRadius: 'var(--radius-round)',
  border: '1px solid color-mix(in srgb, var(--ok) 32%, transparent)',
  background: 'var(--ok-soft)',
  color: 'var(--ok-fg)',
  fontSize: '10.5px',
  fontWeight: 500,
  lineHeight: 1.4,
  whiteSpace: 'nowrap' as const
}

function guardianApprovalTitle(approval: GuardianDecisionMeta): string {
  const risk = t(GUARDIAN_RISK_KEYS[approval.riskLevel] ?? GUARDIAN_RISK_KEYS.unknown)
  const duration = approval.durationMs > 0
    ? ` · ${approval.durationMs >= 1000 ? `${(approval.durationMs / 1000).toFixed(1)}s` : `${approval.durationMs}ms`}`
    : ''
  return approval.reason
    ? t('conversation.s1.guardian.autoApprovedWithReason', { risk, duration, reason: approval.reason })
    : t('conversation.s1.guardian.autoApproved', { risk, duration })
}

function resolveJobGuardianApproval(job: CommandJobSnapshot, explicit?: GuardianDecisionMeta): GuardianDecisionMeta | undefined {
  const candidate = explicit ?? normalizeGuardianDecisionMeta(
    (job as unknown as { guardianApproval?: unknown; guardian_approval?: unknown; metadata?: Record<string, unknown> }).guardianApproval ??
    (job as unknown as { guardian_approval?: unknown }).guardian_approval ??
    (job as unknown as { metadata?: Record<string, unknown> }).metadata?.guardianApproval ??
    (job as unknown as { metadata?: Record<string, unknown> }).metadata?.guardian_approval
  )
  return candidate?.decision === 'approve' ? candidate : undefined
}

export function CommandJobCard({ job: initial, sessionId, active: surfaceActive = true, preserveHistory = false, presentation = 'card', readOnly = false, guardianApproval: explicitGuardianApproval, guardianReview, memoryKey, liveOutput, liveOutputTruncated, liveOutputDroppedBytes }: { job: CommandJobSnapshot; sessionId: string; active?: boolean; preserveHistory?: boolean; presentation?: 'card' | 'service'; readOnly?: boolean; guardianApproval?: GuardianDecisionMeta; guardianReview?: ToolGuardianReviewState; memoryKey?: string; liveOutput?: string; liveOutputTruncated?: boolean; liveOutputDroppedBytes?: number }): JSX.Element {
  const translate = useT()
  const { engine, ready } = useApp()
  const visible = useWorkbenchVisible()
  const remoteReadOnly = engine.snapshot.mode === 'remote'
  const sourceEpoch = getEngineSource()
  const servicePresentation = presentation === 'service'
  // Running commands keep their status visible; output opens only on request.
  const [localOpen, setLocalOpen] = useState(false)
  const [memoryOpen, setMemoryOpen] = useCollapseMemory(memoryKey)
  const open = memoryKey ? (memoryOpen ?? false) : localOpen
  const setOpen = (next: boolean | ((value: boolean) => boolean)): void => {
    const resolved = typeof next === 'function' ? next(open) : next
    if (memoryKey) setMemoryOpen(resolved)
    else setLocalOpen(resolved)
  }
  const ancestorVisible = useMotionVisibility()
  const readOutput = surfaceActive && visible && ancestorVisible && ready && open
  const cached = useCommandJob(sessionId, initial.jobId, readOutput)
  const job = cached ? mergeCommandJob(initial, cached.job) : initial
  const sandbox = sandboxBadgeInfo(job.sandbox)
  const sandboxBadge = sandbox ? (
    <span className="command-job-card__sandbox-badge" title={servicePresentation ? sandbox.title : undefined} data-warning={sandbox.warning}>
      {sandbox.label}
    </span>
  ) : null
  const [outputError, setOutputError] = useState<ClientIssue | null>(null)
  const [cancelError, setCancelError] = useState<ClientIssue | null>(null)
  const [checking, setChecking] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const retryOutput = useRef<(() => void) | null>(null)
  const hasOutput = useRef(false)
  hasOutput.current = Boolean(cached?.output.entries.length)
  const [missing, setMissing] = useState(false)
  const [deleted, setDeleted] = useState(false)
  const [actionError, setActionError] = useState<ClientIssue | null>(null)
  const [historyAction, setHistoryAction] = useState<'restart' | 'delete' | null>(null)
  const [stopping, setStopping] = useState(false)
  const [copied, setCopied] = useState(false)
  const detailsId = useId()
  const active = commandJobActive(job)
  const belongs = job.sessionId === sessionId
  const historyScope = useRef<{ current: boolean } | null>(null)
  const historyState = useRef({ readOnly, ready, belongs, active, historyAction })
  historyState.current = { readOnly, ready, belongs, active, historyAction }
  useLayoutEffect(() => {
    const scope = { current: true }
    historyScope.current = scope
    setHistoryAction(null); setStopping(false); setChecking(false)
    return () => { scope.current = false }
  }, [sourceEpoch, sessionId, job.jobId, surfaceActive, visible])
  useLayoutEffect(() => {
    setMissing(false); setDeleted(false); setCancelError(null); setActionError(null)
  }, [sourceEpoch, sessionId, job.jobId])
  useEffect(() => { if (!active || job.status === 'cancelling') setCancelError(null) }, [active, job.status])
  const commandText = commandJobInvocation(job)
  const commandPreview = commandText.replace(/\s+/g, ' ').trim()
  const commandSummary = commandPreview.length > 180 ? `${commandPreview.slice(0, 177)}…` : commandPreview
  const cancelledByStop = job.status === 'cancelled'
  const stopMessage = commandJobStopMessage(job)
  const label = job.background ? translate('conversation.s1.commandJob.backgroundCommand') : translate('conversation.s1.commandJob.executeCommand')
  const state = commandToolState(job)
  const guardianReviewing = guardianReview?.phase === 'started'
  const guardianApprovalFromReview =
    guardianReview?.phase === 'completed' && guardianReview.decision === 'approve' && !guardianReview.fallback
      ? guardianReviewToDecisionMeta(guardianReview)
      : undefined
  const guardianApproval = guardianReviewing
    ? undefined
    : (guardianApprovalFromReview ?? resolveJobGuardianApproval(job, explicitGuardianApproval))
  const { triggerProps, tooltip } = useHoverDetail({
    enabled: !servicePresentation && Boolean(commandPreview || sandbox), label, preferredSide: 'above',
    content: <>
      {sandbox ? <div className="logline-hover__heading"><strong>{label}</strong><span>{sandbox.title}</span></div> : null}
      <div className="logline-hover__target">{commandText}</div>
    </>
  })
  // Keep the engine receipt intact. Work only removes a confirmed stopped
  // background process from its live card area, including after a reload.
  // A background service that was interrupted or disappeared has no useful
  // card to inspect. Keep ordinary failed commands (which carry diagnostics)
  // visible, but remove stale service receipts from Work after their endpoint
  // reports 404 or the durable job reaches the interrupted terminal state.
  const staleBackground = job.background && (missing || job.status === 'interrupted')
  const dismissed = belongs && job.background && (deleted || missing || !preserveHistory && (cancelledByStop || staleBackground))
  const cardRef = useRef<HTMLElement>(null)
  const restoreFocusOnExit = useRef(false)
  const outcomeTool: ToolActivity = {
    id: job.toolCallId ?? job.jobId, name: 'execute_cmd',
    args: JSON.stringify({ command: job.command, args: job.args, cwd: job.cwd }),
    state: commandToolState(job), error: job.error?.code, commandJob: job,
    result: cached?.output.entries.map(entry => entry.text).join('') ?? ''
  }
  const hasOmittedEarlierLogs = Boolean(cached?.output.tail && !cached.output.truncated && ((cached.output.entries[0]?.seq ?? 1) > 1 || job.earliestCursor > 0))
  const showChangeTracking = Boolean(job.changeTracking && (job.changeTracking.status === 'observing' || (job.changeTracking.recordedCount ?? 0) > 0))
  const isRedundantExitOutcome = Boolean(
    (job.error?.code === 'COMMAND_EXIT_FAILED' || job.error?.code === 'COMMAND_EXIT_NONZERO') &&
    cached?.output.entries.length
  )
  const feedback = sessionToolFeedback(outcomeTool)
  const statusLabel = feedback?.label ?? commandJobDisplayLabel(job)
  const includeStatus = state !== 'done' || Boolean(feedback)
  useLayoutEffect(() => {
    if (!servicePresentation) return
    const node = cardRef.current
    // A stop receipt moves the row to history, unmounting it before its own
    // dismissed effect can run. Preserve keyboard position in that transition.
    return () => {
      if (node?.contains(document.activeElement)) node.closest('.work-service-tray__panel')?.querySelector<HTMLElement>('.work-service-tray__close')?.focus({ preventScroll: true })
    }
  }, [servicePresentation])
  useLayoutEffect(() => {
    if (!dismissed || !cardRef.current || !(cardRef.current.contains(document.activeElement)
      || restoreFocusOnExit.current && document.activeElement === document.body)) return
    const message = cardRef.current.closest('.work-message')
    const target = message?.querySelector<HTMLElement>('.work-message__process-toggle, .work-process-section__toggle')
      ?? cardRef.current.closest('.work-conversation')?.querySelector<HTMLElement>('.work-composer [role="textbox"], .work-composer textarea')
      ?? cardRef.current.closest('.work-service-tray__panel')?.querySelector<HTMLElement>('.work-service-tray__close')
    target?.focus({ preventScroll: true })
  }, [dismissed])
  useEffect(() => { if (!active && !memoryKey) setLocalOpen(false) }, [active, memoryKey])
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1800)
    return () => clearTimeout(timer)
  }, [copied])
  useEffect(() => { if (initial.sessionId === sessionId) ingestCommandJob(initial) }, [initial, sessionId])
  useEffect(() => {
    setOutputError(null); setRetrying(false)
    if (dismissed || !belongs || !readOutput) return
    let alive = true, pending = false, failures = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const current = (): boolean => alive && sourceEpoch === getEngineSource()
    // Only the open reader owns a timer. A manual read replaces the pending
    // delay, never the in-flight read or its last successful output cursor.
    const refresh = async (manual = false): Promise<void> => {
      if (pending || !current()) return
      clearTimeout(timer)
      pending = true
      if (manual || failures > 0) setRetrying(true)
      let again = false
      try {
        const view = await refreshCommandOutput(sessionId, initial.jobId)
        if (!current()) return
        failures = 0
        setOutputError(null)
        again = commandJobActive(view.job) || view.output.hasMore
      } catch (cause) {
        if (!current()) return
        if (commandJobMissing(cause)) setMissing(true)
        const issue = presentClientIssue(cause, { operation: 'command-output',
          intent: manual ? 'user-read' : 'background-read', hasContent: hasOutput.current, consecutiveFailures: ++failures })
        setOutputError(issue)
        again = issue.recovery === 'read'
      } finally {
        pending = false
        if (current()) setRetrying(false)
      }
      if (again && current()) timer = setTimeout(() => { void refresh() }, nextReadDelay(1000, failures, 15000))
    }
    retryOutput.current = () => { void refresh(true) }
    void refresh()
    return () => { alive = false; retryOutput.current = null; clearTimeout(timer) }
  }, [dismissed, belongs, initial.jobId, sessionId, readOutput, sourceEpoch])
  const stop = async (): Promise<void> => {
    if (readOnly || !ready || sourceEpoch !== getEngineSource() || !belongs || stopping || !active) return
    restoreFocusOnExit.current = Boolean(cardRef.current?.contains(document.activeElement))
    const serviceFocusTarget = servicePresentation ? cardRef.current?.closest('.work-service-tray__panel')?.querySelector<HTMLElement>('.work-service-tray__close') : null
    const scope = historyScope.current
    const current = (): boolean => Boolean(scope?.current && sourceEpoch === getEngineSource())
    setStopping(true); setCancelError(null)
    // A later output read cannot invalidate the acknowledgement of a stop.
    try { await cancelCommandJob(sessionId, job.jobId) }
    catch (cause) {
      if (current() && historyState.current.active) setCancelError(presentClientIssue(cause, {
        operation: 'command-stop', intent: 'mutation', hasContent: true
      }))
    } finally {
      if (current()) setStopping(false)
      if (restoreFocusOnExit.current && document.activeElement === document.body && serviceFocusTarget?.isConnected) serviceFocusTarget.focus({ preventScroll: true })
    }
  }
  const restart = async (): Promise<void> => {
    if (readOnly || !ready || sourceEpoch !== getEngineSource() || !belongs || active || historyAction) return
    const scope = historyScope.current
    setHistoryAction('restart'); setActionError(null)
    try { await restartCommandJob(sessionId, job.jobId) }
    catch (cause) { if (scope?.current && sourceEpoch === getEngineSource()) setActionError(historyIssue(cause, translate('conversation.s1.commandJob.actionRestart'))) }
    finally { if (scope?.current && sourceEpoch === getEngineSource()) setHistoryAction(null) }
  }
  const remove = async (): Promise<void> => {
    if (readOnly || !ready || sourceEpoch !== getEngineSource() || !belongs || active || historyAction) return
    const scope = historyScope.current
    const current = (): boolean => Boolean(scope?.current && sourceEpoch === getEngineSource())
    if (!await confirmDialog({ title: translate('conversation.s1.commandJob.deleteHistoryTitle'), body: translate('conversation.s1.commandJob.deleteHistoryBody'), confirmText: translate('conversation.s1.commandJob.actionDelete'), danger: true })) return
    const latest = historyState.current
    // Unlike a native blocking dialog, this confirmation allows the target
    // session or job to change while the user reviews it.
    if (!current() || latest.readOnly || !latest.ready || !latest.belongs || latest.active || latest.historyAction) return
    setHistoryAction('delete'); setActionError(null)
    try { await deleteCommandJob(sessionId, job.jobId); if (current()) setDeleted(true) }
    catch (error) { if (current()) setActionError(historyIssue(error, translate('conversation.s1.commandJob.actionDelete'))) }
    finally { if (current()) setHistoryAction(null) }
  }
  const historyIssue = (cause: unknown, action: string): ClientIssue => {
    const issue = presentClientIssue(cause, { operation: 'command-run', intent: 'mutation', hasContent: true })
    return issue.recovery === 'reconcile' ? { ...issue, message: translate('conversation.s1.commandJob.actionUnconfirmed', { action }) } : issue
  }
  const reconcile = async (): Promise<void> => {
    const scope = historyScope.current
    if (!scope?.current || checking || !ready || !belongs || sourceEpoch !== getEngineSource()) return
    const current = (): boolean => scope.current && sourceEpoch === getEngineSource()
    setChecking(true)
    try {
      await refreshCommandJobs(sessionId, { force: true })
      if (current()) { setCancelError(null); setActionError(null) }
    } catch (cause) {
      if (!current()) return
      const issue = presentClientIssue(cause, { operation: 'command-output', intent: 'user-read', hasContent: false })
      const failed = { ...issue, message: translate('conversation.s1.commandJob.reconcileFailed'), recovery: 'reconcile' as const }
      if (cancelError) setCancelError(failed)
      else setActionError(failed)
    } finally { if (current()) setChecking(false) }
  }
  const actionIssue = cancelError ?? actionError
  const awaitingCheck = checking || actionIssue?.recovery === 'reconcile'
  const actionNotice = <IssueNotice compact issue={actionIssue} busy={checking} action={actionIssue?.recovery === 'reconcile'
    ? { label: translate('conversation.s1.commandJob.checkStatus'), onClick: reconcile, disabled: !ready || !belongs } : undefined} />
  const outputNotice = <IssueNotice compact issue={outputError} busy={retrying} action={outputError?.recovery === 'read'
    ? { label: translate('conversation.s1.commandJob.rereadOutput'), onClick: () => retryOutput.current?.(), disabled: !readOutput } : undefined} />
  if (servicePresentation) {
    // The row identifies a process; its exact invocation belongs in the disclosure.
    const executable = job.command.trim().match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/)
    const fallbackCommandName = translate('conversation.s1.commandJob.commandLabel')
    const executableName = (executable?.[1] ?? executable?.[2] ?? executable?.[3] ?? fallbackCommandName).split(/[\\/]/).pop()?.replace(/\.(exe|cmd|bat)$/i, '') ?? fallbackCommandName
    const shortArgs = job.args.slice(0, 2).filter((arg, index) => !arg.startsWith('-') && arg.length < 48 && (index === 0 || job.args[0] === 'run'))
    const name = [executableName, ...shortArgs.map(arg => arg.split(/[\\/]/).pop())].join(' ')
    const copy = async (): Promise<void> => {
      try { await navigator.clipboard.writeText(sanitizeDiagnostic(exportToolDiagnostics(outcomeTool))); setCopied(true) }
      catch { toast.error(translate('conversation.s1.commandJob.copyDiagFailed')) }
    }
    return <MotionPresence show={!dismissed} className="command-job-card-presence" data-command-presence={job.jobId}>
      <section ref={cardRef} className="work-service-card" data-surface="work" data-job-id={job.jobId} data-status={job.status} aria-label={translate('conversation.s1.commandJob.backgroundServiceAria')}>
        <div className="work-service-card__head">
          <button type="button" className="work-service-card__toggle" aria-label={open ? translate('conversation.s1.commandJob.collapseServiceDetails', { name }) : translate('conversation.s1.commandJob.viewServiceDetails', { name })} aria-expanded={open} aria-controls={detailsId} onClick={() => setOpen(value => !value)}>
            <Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} />
            <strong>{name}</strong>
            <span className="work-service-card__status" role="status" aria-label={translate('conversation.s1.commandJob.commandStatusAria')}>{commandJobDisplayLabel(job)}</span>
            {sandboxBadge}
            {guardianReviewing ? (
              <span
                className="command-job-card__guardian-badge command-job-card__guardian-badge--reviewing"
                title={translate('conversation.s1.guardian.reviewingTitle')}
                role="status"
                aria-live="polite"
              >
                <span className="logline__guardian-dot" aria-hidden="true" />
                {translate('conversation.s1.guardian.reviewingLabel')}
              </span>
            ) : guardianApproval ? (
              <span
                className="command-job-card__guardian-badge command-job-card__guardian-badge--approved"
                title={guardianApprovalTitle(guardianApproval)}
                style={GUARDIAN_BADGE_STYLE}
              >
                {translate('conversation.s1.guardian.approvedLabel')}
              </span>
            ) : null}
          </button>
          {active && belongs && !readOnly ? <button type="button" className="work-service-card__action" aria-label={translate('conversation.s1.commandJob.stopCommand')} title={translate('conversation.s1.commandJob.stopCommand')} disabled={awaitingCheck || !ready || stopping || job.status === 'cancelling'} onClick={() => void stop()}><Icon name="stop" size={12} /></button> : null}
          {!active && belongs && !readOnly ? <>
            <button type="button" className="work-service-card__action" aria-label={historyAction === 'restart' ? translate('conversation.s1.commandJob.restartingService') : translate('conversation.s1.commandJob.restartService')} title={translate('conversation.s1.commandJob.restartServiceTitle')} aria-busy={historyAction === 'restart'} disabled={awaitingCheck || !ready || historyAction !== null} onClick={() => void restart()}><Icon name="restart" size={13} /></button>
            <button type="button" className="work-service-card__action work-service-card__action--danger" aria-label={historyAction === 'delete' ? translate('conversation.s1.commandJob.deletingServiceHistory') : translate('conversation.s1.commandJob.deleteHistoryTitle')} title={translate('conversation.s1.commandJob.deleteHistoryTooltip')} aria-busy={historyAction === 'delete'} disabled={awaitingCheck || !ready || historyAction !== null} onClick={() => void remove()}><Icon name="trash" size={13} /></button>
          </> : null}
        </div>
        {!belongs ? <div className="work-service-card__error" role="alert">{translate('conversation.s1.commandJob.notInCurrentSession')}</div> : actionNotice}
        <MotionPresence show={open} id={detailsId}>
          <div className="work-service-card__details">
            <div className="work-service-card__detail-head"><span>{translate('conversation.s1.commandJob.commandLabel')}</span><button type="button" className="work-service-card__action" aria-label={copied ? translate('conversation.s1.commandJob.diagCopied') : translate('conversation.s1.commandJob.copyDiag')} title={copied ? translate('conversation.s1.commandJob.copied') : translate('conversation.s1.commandJob.copyDiagTitle')} onClick={() => void copy()}><Icon name={copied ? 'check' : 'copy'} size={13} /></button></div>
            <code className="work-service-card__command">{commandText}</code>
            <dl className="work-service-card__metadata">
              <div><dt>{translate('conversation.s1.commandJob.metaCwd')}</dt><dd>{job.cwd}</dd></div>
              {remoteReadOnly ? <div><dt>{translate('conversation.s1.commandJob.metaLocation')}</dt><dd>{translate('conversation.s1.commandJob.remoteJob')}</dd></div> : null}
              {job.ownerSessionId !== sessionId ? <div><dt>{translate('conversation.s1.commandJob.metaSubagent')}</dt><dd>{job.ownerRunId ?? job.ownerSessionId}</dd></div> : null}
              {job.exitCode !== null ? <div><dt>{translate('conversation.s1.commandJob.metaExitCode')}</dt><dd>{job.exitCode}</dd></div> : null}
              {sandbox ? <div><dt>{translate('conversation.s1.commandJob.metaOsSandbox')}</dt><dd>{sandbox.title}</dd></div> : null}
              {job.signal ? <div><dt>{translate('conversation.s1.commandJob.metaSignal')}</dt><dd>{job.signal}</dd></div> : null}
            </dl>
            {stopMessage ? <p className="work-service-card__note" role="note">{stopMessage}</p> : job.error ? <IssueNotice compact issue={presentClientIssue(job.error.message || job.error.code, {
              operation: 'command-run', intent: 'execution', hasContent: hasOutput.current, code: job.error.code
            })} /> : null}
            {outputNotice}
            <div className="work-service-card__detail-head"><span>{translate('conversation.s1.commandJob.logHeading')}</span>{cached?.output.truncated || hasOmittedEarlierLogs ? <span>{translate('conversation.s1.commandJob.recentOutputOnly')}</span> : null}</div>
            <pre className="work-service-card__output" aria-label={translate('conversation.s1.commandJob.commandOutputAria')}>{cached?.output.entries.length ? cached.output.entries.map(entry => <span key={entry.seq} data-stream={entry.stream}>{cleanTerminalOutput(entry.text)}</span>) : translate('conversation.s1.commandJob.noOutput')}</pre>
          </div>
        </MotionPresence>
      </section>
    </MotionPresence>
  }
  const card = <section ref={cardRef} className="logline-wrap compact-tool-row compact-tool-row--quiet command-job-card" data-surface="work" data-job-id={job.jobId} data-status={job.status} data-tool-state={state} aria-label={translate('conversation.s1.commandJob.commandTaskAria')}>
    <div className="command-job-card__head">
      <button {...triggerProps} type="button" className="logline command-job-card__toggle" aria-label={`${open ? translate('conversation.s1.commandJob.collapse') : translate('conversation.s1.commandJob.expand')} ${label}${commandSummary ? ` · ${commandSummary}` : ''} · ${statusLabel}`} aria-expanded={open} aria-controls={detailsId} onClick={() => setOpen(value => !value)}>
        <span className={`logline__icon logline__icon--${state}`} aria-hidden="true">
          {state === 'waiting' ? <Icon size={13} name="clock-outline" /> : state === 'cancelled' ? <Icon size={13} name="stop" /> : state === 'unknown' ? <Icon size={13} name="info" /> : <ToolIcon name="execute_cmd" size={13} />}
        </span>
        <span className="logline__name">{label}</span>
        <span className="logline__summary">{commandSummary}</span>
        {includeStatus && !feedback?.routine ? <span className={`logline__status command-job-card__status${cancelledByStop ? ' command-job-card__status--stopped' : ''}`} role="status" aria-label={translate('conversation.s1.commandJob.commandStatusAria')}>{statusLabel}</span> : null}
        {sandboxBadge}
        {guardianReviewing ? (
          <span
            className="command-job-card__guardian-badge command-job-card__guardian-badge--reviewing"
            title={translate('conversation.s1.guardian.reviewingTitle')}
            role="status"
            aria-live="polite"
          >
            <span className="logline__guardian-dot" aria-hidden="true" />
            {translate('conversation.s1.guardian.reviewingLabel')}
          </span>
        ) : guardianApproval ? (
          <span
            className="command-job-card__guardian-badge command-job-card__guardian-badge--approved"
            title={guardianApprovalTitle(guardianApproval)}
            style={GUARDIAN_BADGE_STYLE}
          >
            {translate('conversation.s1.guardian.approvedLabel')}
          </span>
        ) : null}
        <Icon name="chevron-right" size={12} className="logline__chevron" />
      </button>
      {active && belongs && !readOnly ? <button className="command-job-card__stop" disabled={awaitingCheck || !ready || stopping || job.status === 'cancelling'} aria-label={stopping || job.status === 'cancelling' ? translate('conversation.s1.commandJob.stoppingCommand') : translate('conversation.s1.commandJob.stopCommand')} title={stopping || job.status === 'cancelling' ? translate('conversation.s1.commandJob.stoppingEllipsis') : translate('conversation.s1.commandJob.stopCommand')} onClick={() => { void stop() }}><Icon name="stop" size={12} /></button> : null}
    </div>
    {tooltip}
    {actionNotice}
    <MotionPresence show={open} id={detailsId}><div className="logline__detail command-job-card__body">
      <div className="command-job-card__command"><code>{commandText}</code></div>
      {remoteReadOnly ? <div className="command-job-card__meta">{translate('conversation.s1.commandJob.remoteJob')}</div> : null}
      <div className="command-job-card__meta">{translate('conversation.s1.commandJob.cwdMeta', { cwd: job.cwd })}{cancelledByStop || job.exitCode === null ? '' : translate('conversation.s1.commandJob.exitCodeMeta', { code: job.exitCode })}{!cancelledByStop && job.signal ? ` · ${job.signal}` : ''}{sandbox ? ` · ${sandbox.title}` : ''}</div>
      {job.ownerSessionId !== sessionId ? <div className="command-job-card__meta">{translate('conversation.s1.commandJob.subagentTaskMeta', { id: job.ownerRunId ?? job.ownerSessionId })}</div> : null}
      {showChangeTracking && job.changeTracking ? <div className="command-job-card__meta" role="note" title={job.changeTracking.note}>
        {job.changeTracking.status === 'observing' ? translate('conversation.s1.commandJob.observingChanges') : translate('conversation.s1.commandJob.recordedChanges', { count: job.changeTracking.recordedCount ?? 0 })}
        {job.changeTracking.status === 'partial' ? translate('conversation.s1.commandJob.partialChanges') : job.changeTracking.status === 'unavailable' ? translate('conversation.s1.commandJob.changesUnavailable') : ''}
        {(job.changeTracking.recordedCount ?? 0) > 0 ? translate('conversation.s1.commandJob.confirmRevertHint') : ''}
      </div> : null}
      {stopMessage ? <div className="command-job-card__stop-reason" role="note">{stopMessage}</div> : null}
      {cancelledByStop ? <details className="command-job-card__diagnostics">
        <summary>{translate('conversation.s1.commandJob.stopDetails')}</summary>
        <div>{translate('conversation.s1.commandJob.stopExitCode', { code: job.exitCode ?? translate('conversation.s1.commandJob.notProvided') })}{job.signal ? translate('conversation.s1.commandJob.stopSignal', { signal: job.signal }) : ''}</div>
        {job.error ? <div>{sanitizeDiagnostic(translate('conversation.s1.commandJob.errorWithCode', { message: job.error.message ?? '', code: job.error.code }))}</div> : null}
      </details> : null}
      {job.status === 'interrupted' ? <div className="command-job-card__meta">{translate('conversation.s1.commandJob.interruptedNotice')}</div> : null}
      {!belongs ? <div className="message__error" role="alert">{translate('conversation.s1.commandJob.notInCurrentSession')}</div> : null}
      {outputNotice}
      {!isRedundantExitOutcome ? <ToolOutcome tool={outcomeTool} /> : null}
      {cached?.output.truncated ? <div className="command-job-card__meta">{translate('conversation.s1.commandJob.truncatedNotice')}</div> : null}
      {hasOmittedEarlierLogs ? <div className="command-job-card__meta">{translate('conversation.s1.commandJob.omittedLogsNotice')}</div> : null}
      {!cached?.output.entries.length && active && liveOutput && (liveOutputTruncated || (liveOutputDroppedBytes && liveOutputDroppedBytes > 0)) ? (
        <div className="command-job-card__meta">
          {[
            liveOutputTruncated ? translate('conversation.s1.commandJob.liveOutputTruncated') : '',
            liveOutputDroppedBytes && liveOutputDroppedBytes > 0 ? translate('conversation.s1.commandJob.liveOutputDropped', { kb: Math.max(1, Math.round(liveOutputDroppedBytes / 1024)) }) : ''
          ].filter(Boolean).join(' · ')}
        </div>
      ) : null}
      <pre className="command-job-card__output" aria-label={translate('conversation.s1.commandJob.commandOutputAria')}>{cached?.output.entries.length ? cached.output.entries.map(entry => <span key={entry.seq} data-stream={entry.stream} className={entry.stream === 'stderr' ? 'command-job-card__stderr' : undefined}>{cleanTerminalOutput(entry.text)}</span>) : active && liveOutput ? cleanTerminalOutput(liveOutput) : active ? translate('conversation.s1.commandJob.runningNoOutput') : translate('conversation.s1.commandJob.noOutput')}</pre>
    </div></MotionPresence>
  </section>
  return <MotionPresence show={!dismissed} className="command-job-card-presence" data-command-presence={job.jobId}>{card}</MotionPresence>
}
