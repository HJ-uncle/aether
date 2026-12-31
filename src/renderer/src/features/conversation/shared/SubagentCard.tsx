import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { useApp } from '@renderer/core/app-context'
import { useSecondClock } from '@renderer/core/shared-second-clock'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { isVisibleToolActivity } from '@renderer/core/engine/task-plan'
import type { SubagentToolCall } from '@shared/subagent'
import { getSubagentProtocol } from '@renderer/core/engine/client'
import {
  isSubagentActive,
  isSubagentNeedsUser,
  isSubagentWaitingForRoot,
  mergeSubagentRun,
  subagentStopReasonLabel,
  toolStatusLabel
} from '@renderer/core/engine/subagent-state'
import {
  refreshSubagentRun,
  captureSubagentRunScope,
  useSubagentRun
} from '@renderer/core/engine/subagent-store'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { useMotionPresence } from '@renderer/ui/MotionPresence'
import { MOTION_COLLAPSE_EXIT_MS } from '@renderer/ui/motion'
import { Markdown } from './Markdown'
import { IssueNotice } from '@renderer/ui/IssueNotice'
import { presentClientIssue } from '@renderer/core/errors/client-issue'
import { ErrorNotice } from '../ErrorNotice'
import { getSessionMeta } from '../../history/session-meta'
import { toolDisplayName } from './tool-names'
import { SubagentToolHistory, SubagentToolRow } from './SubagentToolHistory'
import { canPageSubagentHistory, subagentToolPresentation } from './subagent-tool-presentation'
import { useCollapseMemory } from './useCollapseMemory'
import { formatTokens } from './usage'
import { readPublishedChild } from '@renderer/core/engine/published-snapshot-client'
import type { SubagentRun } from '@shared/subagent'
import { subagentResultPresentation } from '@renderer/core/engine/subagent-result'
import { SubagentResultReader } from './SubagentResultReader'
import './subagent-card-work.css'

type SubagentCardProps = { tool: ToolActivity; sessionId: string; defaultOpen?: boolean; visible?: boolean;
  /** A detail view already owns agent identity and live controls. */
  round?: { number: number; createdAt?: number }
  onPublishedLoaded?: (run: SubagentRun, reference: import('@shared/published-child').PublishedChildReference) => void }

function RoundTime({ createdAt }: { createdAt?: number }): JSX.Element {
  const t = useT()
  return <time className="subagent-card__round-time" dateTime={createdAt ? new Date(createdAt).toISOString() : undefined}>
    {createdAt ? new Date(createdAt).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : t('conversation.s2.subagent.historyRecord')}
  </time>
}

/** Read-only round history; live controls belong to the collaboration panel. */
export function SubagentCard(props: SubagentCardProps): JSX.Element {
  const ref = props.tool.subagentRef
  return ref && !props.tool.subagent ? <PublishedReferenceCard key={JSON.stringify([ref.source, ref.sessionId, ref.snapshotId, ref.identity.runId, ref.atSeq, ref.projectionIndex])} {...props} /> : <SubagentRunCard {...props} />
}

function PublishedReferenceCard(props: SubagentCardProps): JSX.Element {
  const t = useT()
  const reference = props.tool.subagentRef!
  const round = props.round
  const key = JSON.stringify([reference.source, reference.sessionId, reference.snapshotId, reference.identity.runId, reference.atSeq, reference.projectionIndex])
  const [state, setState] = useState<{ key: string; loading: boolean; error?: string; run?: SubagentRun }>({ key, loading: false })
  const pending = useRef<Promise<void> | null>(null)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const loaded = state.key === key ? state : undefined
  const read = (): void => {
    if (pending.current || loaded?.loading || props.visible === false) return
    setState({ key, loading: true })
    const operation = readPublishedChild(reference).then(run => {
      if (mounted.current) { setState({ key, loading: false, run }); props.onPublishedLoaded?.(run, reference) }
    }).catch((error: unknown) => {
      if (mounted.current) setState({ key, loading: false, error: error instanceof Error ? error.message : t('conversation.s2.subagent.readRecordFailed') })
    }).finally(() => { if (pending.current === operation) pending.current = null })
    pending.current = operation
  }
  if (loaded?.run) return <SubagentRunCard {...props} tool={{ ...props.tool, subagent: loaded.run }} />
  const fallbackAgent = t('conversation.s2.subagent.defaultName')
  return <section className={`subagent-card subagent-card--published subagent-card--work${round ? ' subagent-card--round' : ''}`} data-published-run={reference.identity.runId} data-published-seq={reference.atSeq} aria-busy={loaded?.loading === true}>
    <button type="button" className="subagent-card__header" onClick={read} disabled={loaded?.loading || props.visible === false}
      aria-label={t('conversation.s2.subagent.viewPublishedRecordAria', { name: reference.identity.agentName || fallbackAgent })} title={t('conversation.s2.subagent.publishedRecordSeq', { seq: reference.atSeq })}>
      <span className="subagent-card__dot">{loaded?.loading ? <Spinner size={12} /> : <Icon name="account-outline" size={16} />}</span>
      <span className="subagent-card__name">{round ? t('conversation.s2.subagent.roundNumber', { number: round.number }) : reference.identity.agentName || fallbackAgent}</span>
      {round ? <RoundTime createdAt={round.createdAt} /> : null}
      <span className={loaded?.error ? 'subagent-card__fail' : 'subagent-card__stopped'}>{loaded?.loading ? t('conversation.s2.subagent.reading') : loaded?.error ? t('conversation.s2.subagent.readFailed') : t('conversation.s2.subagent.published')}</span>
      <Icon name="chevron-down" size={16} className="subagent-card__chevron" />
    </button>
    {loaded?.error ? <IssueNotice compact issue={presentClientIssue(loaded.error, { operation: 'subagent-history', intent: 'user-read', hasContent: false })} action={{ label: t('conversation.s2.subagent.rereadRecord'), onClick: read }} /> : null}
  </section>
}

function parseObject(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/** Legacy markers only supply details; they cannot prove that an old task succeeded. */
function parseLegacy(result: string): {
  text: string
  calls: SubagentToolCall[]
  tokens?: number
  durationMs?: number
} {
  const index = result.lastIndexOf('__SUBAGENT_META__')
  if (index < 0) return { text: result, calls: [] }
  const meta = parseObject(result.slice(index + '__SUBAGENT_META__'.length))
  if (!Array.isArray(meta.toolCalls)) return { text: result, calls: [] }
  const calls: SubagentToolCall[] = []
  for (const [i, raw] of meta.toolCalls.entries()) {
    if (!raw || typeof raw !== 'object') continue
    const call = raw as Record<string, unknown>
    if (typeof call.name !== 'string') continue
    calls.push({
      id: `legacy-${i}`,
      name: call.name,
      args: call.summary ?? '',
      status: call.success === false ? 'failed' : 'succeeded'
    })
  }
  return {
    text: result.slice(0, index).trim(),
    calls,
    tokens: typeof meta.tokens === 'number' ? meta.tokens : undefined,
    durationMs: typeof meta.durationMs === 'number' ? meta.durationMs : undefined
  }
}

function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`
}

/** The run is the authority; a closed parent stream is not a child completion signal. */
function SubagentRunCard({
  tool,
  sessionId,
  defaultOpen,
  visible = true,
  round
}: SubagentCardProps): JSX.Element {
  const t = useT()
  const { engine, ready } = useApp()
  const remoteReadOnly = engine.snapshot.mode === 'remote'
  const sourceEpoch = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const pinned = Boolean(tool.subagentRef)
  const cached = useSubagentRun(pinned ? undefined : tool.subagent?.runId, visible && !pinned)
  const run = cached ? mergeSubagentRun(tool.subagent, cached) : tool.subagent
  const args = useMemo(() => parseObject(tool.args), [tool.args])
  const legacy = useMemo(() => parseLegacy(tool.result), [tool.result])
  // Detail disclosure choices must not collapse the same run in its parent conversation.
  const [manualOpen, setManualOpen] = useCollapseMemory(`${round ? 'subagent-round' : 'subagent'}:${tool.id}`)
  const [goalExpanded, setGoalExpanded] = useState(false)
  // 「执行详情」折叠：默认收起，点开后跨重建记住用户选择
  const [toolsManual, setToolsManual] = useCollapseMemory(`${round ? 'subagent-round-tools' : 'subagent-tools'}:${tool.id}`)
  const [detailError, setDetailError] = useState('')
  const [historyProtocol, setHistoryProtocol] = useState<{ source: number; runId: string; protocol: 1 | 2 | null; loading: boolean; error: string } | null>(null)
  const [historyRetry, setHistoryRetry] = useState(0)
  const historyPending = useRef(false)
  const active = run ? isSubagentActive(run.status) : tool.state === 'running'
  const now = useSecondClock(active && visible && !pinned)
  const needsUser = isSubagentNeedsUser(run)
  const waitingForRoot = isSubagentWaitingForRoot(run)
  const failed = run
    ? !needsUser && !waitingForRoot && ['failed', 'blocked', 'interrupted'].includes(run.status)
    : tool.state === 'error'
  const open = manualOpen ?? defaultOpen ?? (active || failed || needsUser)
  const status = toolStatusLabel(run ? { ...tool, subagent: run } : tool)
  const statusLabel = status
  const publishedStatus = active ? t('conversation.s2.subagent.runningAtRecord') : statusLabel
  const summaryStatus = pinned ? publishedStatus : statusLabel
  const reason = run?.error?.message || tool.error || (failed && !run ? legacy.text : '')
  const goal = run?.task || (typeof args.task === 'string' ? args.task : '')
  const explicitTitle =
    run?.description ||
    (typeof args.description === 'string' ? args.description : '') ||
    goal.replace(/\s+/g, ' ').slice(0, 60)
  const title = explicitTitle || t('conversation.s2.subagent.defaultTaskTitle')
  const agentLabel = run?.agentName?.trim() || t('conversation.s2.subagent.defaultName')
  const showTask = Boolean(explicitTitle) && explicitTitle.trim() !== agentLabel
  const presentation = useMemo(() => subagentToolPresentation(run, legacy.calls), [run, legacy.calls])
  const { calls, countLabel } = presentation
  const totalCalls = presentation.complete ? calls.length : presentation.historyCount
  const historyState = historyProtocol?.source === sourceEpoch && historyProtocol.runId === run?.runId ? historyProtocol : null
  const protocol = historyState?.protocol ?? null
  const historyError = historyState?.error ?? ''
  const historyLoading = historyState?.loading ?? Boolean(ready && run?.runId)
  const result = run?.resultSummary || run?.partialOutput || legacy.text
  const elapsed =
    active && (run?.startedAt ?? tool.startedAt)
      ? now - (run?.startedAt ?? tool.startedAt ?? now)
      : (run?.durationMs ??
        (run?.finishedAt && run.startedAt ? run.finishedAt - run.startedAt : legacy.durationMs))
  const tokens = run ? run.usage.totalTokens : legacy.tokens
  const tokenLabel = run?.usage.unknown
    ? t('conversation.s2.subagent.tokensUnknown')
    : tokens === undefined
      ? t('conversation.s2.subagent.tokensUnrecorded')
      : run?.usage.estimated ? t('conversation.s2.subagent.tokensApprox', { tokens: formatTokens(tokens) }) : formatTokens(tokens)
  const failures = calls.filter((call) => call.status === 'failed').length
  const latestCall = run?.schemaVersion === 2 && run.latestActivity && isVisibleToolActivity(run.latestActivity) ? run.latestActivity : undefined
  const currentCall = latestCall?.status === 'running' ? latestCall : [...calls].sort((a, b) =>
    ('revisionSeq' in b && typeof b.revisionSeq === 'number' ? b.revisionSeq : b.startedAt ?? 0) -
    ('revisionSeq' in a && typeof a.revisionSeq === 'number' ? a.revisionSeq : a.startedAt ?? 0)).find(call => call.status === 'running')

  // 「执行详情」折叠态：默认收起（运行进展由「当前：xxx」行露出）；用户点过后以用户为准
  const toolsCollapsed = toolsManual ?? true
  const toolsVisible = open && visible && !toolsCollapsed
  const toolsPresence = useMotionPresence(toolsVisible, { exitMs: MOTION_COLLAPSE_EXIT_MS })
  const workspaceRoot = getSessionMeta(sessionId).workspacePath
  const fileContext = useMemo(() => ({ sessionId, workspaceRoot }), [sessionId, workspaceRoot])

  /** 收起态按类型统计：「读取文件 × 5 · 搜索内容 × 78…」，最多露 3 类 */
  const toolsTypeSummary = useMemo(() => {
    const counts = new Map<string, number>()
    for (const call of calls) {
      const name = toolDisplayName(call.name)
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    const parts = [...counts.entries()].map(([name, n]) => `${name} × ${n}`)
    if (parts.length <= 3) return parts.join(' · ')
    return t('conversation.s2.subagent.toolsSummaryMore', { summary: parts.slice(0, 3).join(' · ') })
  }, [calls, t])

  useEffect(() => {
    setDetailError('')
  }, [sessionId, run?.runId, sourceEpoch])

  useEffect(() => {
    if (!visible) return
    if (!ready || !run?.runId) {
      historyPending.current = false
      setHistoryProtocol(null)
      return
    }
    let alive = true
    const runId = run.runId
    historyPending.current = true
    setHistoryProtocol(previous => ({ source: sourceEpoch, runId, protocol: null, loading: true,
      error: previous?.source === sourceEpoch && previous.runId === runId ? previous.error : '' }))
    void getSubagentProtocol().then(protocol => {
      if (alive && sourceEpoch === getEngineSource()) setHistoryProtocol({ source: sourceEpoch, runId, protocol, loading: false, error: '' })
    }).catch((error: unknown) => {
      if (alive && sourceEpoch === getEngineSource()) setHistoryProtocol({ source: sourceEpoch, runId, protocol: null, loading: false,
        error: t('conversation.s2.subagent.readRecordFailedWithError', { error: error instanceof Error ? error.message : String(error) }) })
    }).finally(() => {
      if (alive && sourceEpoch === getEngineSource()) historyPending.current = false
    })
    return () => { alive = false }
  }, [run?.runId, sourceEpoch, ready, historyRetry, visible])

  const retryHistory = (): void => {
    if (!ready || !run?.runId || historyPending.current || sourceEpoch !== getEngineSource()) return
    historyPending.current = true
    setHistoryProtocol({ source: sourceEpoch, runId: run.runId, protocol: null, loading: true, error: historyError })
    setHistoryRetry(value => value + 1)
  }

  useEffect(() => {
    if (!visible || !open || !ready || !run?.runId || pinned) return
    let alive = true
    void refreshSubagentRun(run.runId, captureSubagentRunScope(run, sourceEpoch))
      .then(() => {
        if (alive) setDetailError('')
      })
      .catch((error: unknown) => {
        if (alive)
          setDetailError(t('conversation.s2.subagent.updateDetailFailed', { error: error instanceof Error ? error.message : String(error) }))
      })
    return () => {
      alive = false
    }
  }, [open, run?.runId, sourceEpoch, ready, visible, pinned])


  return (
    <details
      className={`subagent-card subagent-card--work${round ? ' subagent-card--round' : ''}`}
      open={open}
      data-run-id={run?.runId}
      data-status={run?.status ?? tool.state}
      data-published-seq={tool.subagentRef?.atSeq}
    >
      <summary
        aria-expanded={open}
        title={round && run?.modelId ? t('conversation.s2.subagent.modelLabel', { model: run.modelId }) : undefined}
        onClick={(event) => {
          event.preventDefault()
          setManualOpen(!open)
        }}
      >
        <span className={`subagent-card__dot${failed ? ' subagent-card__dot--fail' : ''}`}>
          {round && run?.status === 'queued' ? <Icon name="clock-outline" size={14} /> : active && !pinned ? <Spinner size={12} className="subagent-card__spinner" /> : <Icon name={run?.status === 'succeeded' ? 'check' : 'circle'} size={14} />}
        </span>
        <span className="subagent-card__name" title={round ? undefined : remoteReadOnly ? t('conversation.s2.subagent.remoteAgentTitle', { name: agentLabel }) : agentLabel}>{round ? t('conversation.s2.subagent.roundNumber', { number: round.number }) : agentLabel}</span>
        {round ? <RoundTime createdAt={round.createdAt ?? run?.createdAt} /> : null}
        {!round && showTask ? <span className="subagent-card__task" title={goal || title}>
          {title}
        </span> : null}
        <span className={failed ? 'subagent-card__fail' : 'subagent-card__stopped'} title={pinned ? t('conversation.s2.subagent.publishedRecordSeq', { seq: tool.subagentRef?.atSeq ?? '' }) : undefined}>{summaryStatus}</span>
        <Icon name="chevron-down" size={16} className="subagent-card__chevron" />
      </summary>

      {reason ? needsUser || waitingForRoot ? <p className="subagent-card__question" role="status">{reason}</p> : <ErrorNotice error={reason} /> : null}
      {detailError ? <IssueNotice compact issue={presentClientIssue(detailError, { operation: 'subagent-history', intent: 'user-read', hasContent: false })} /> : null}
      {historyError ? <IssueNotice compact issue={presentClientIssue(historyError, { operation: 'subagent-history', intent: 'user-read', hasContent: Boolean(run) })}
        busy={historyLoading} action={{ label: t('conversation.s2.subagent.retryRead'), disabled: !ready, onClick: retryHistory }} /> : null}
      {run?.stopReason ? (
        <div className="subagent-card__running">
          {t('conversation.s2.subagent.stopReason', { reason: subagentStopReasonLabel(run.stopReason) })}
        </div>
      ) : null}
      {run?.externalEffectStatus === 'unknown' ? (
        <div className="subagent-card__running">{t('conversation.s2.subagent.externalEffectUnknown')}</div>
      ) : null}

      {/* 目标任务：淡背景块，默认两行截断，点开看全文（亮出原文方便核对任务目标） */}
      <div className="subagent-card__goal-block">
        <div className="subagent-card__goal-label">{t('conversation.s2.subagent.goalTask')}</div>
        <div className="subagent-card__goal-inner">
          <pre className={`subagent-card__goal-text${goalExpanded ? '' : ' subagent-card__goal-text--clamp'}`}>{goal || t('conversation.s2.subagent.noTaskDescription')}</pre>
          {goal.length > 200 ? (
            <button
              type="button"
              className="subagent-card__goal-toggle"
              aria-expanded={goalExpanded}
              onClick={() => setGoalExpanded(!goalExpanded)}
            >
              {goalExpanded ? t('conversation.s2.subagent.collapse') : t('conversation.s2.subagent.expandFull')}
            </button>
          ) : null}
        </div>
      </div>

      {currentCall ? (
        <div className="subagent-card__running">{pinned ? t('conversation.s2.subagent.activityAtRecord', { tool: toolDisplayName(currentCall.name) }) : t('conversation.s2.subagent.activityCurrent', { tool: toolDisplayName(currentCall.name) })}</div>
      ) : active && presentation.unseenActiveCount > 0 ? <div className="subagent-card__running">{pinned ? t('conversation.s2.subagent.unseenActiveAtRecord') : t('conversation.s2.subagent.unseenActiveRunning')}</div> : latestCall ? <div className="subagent-card__running">{t('conversation.s2.subagent.latestActivity', { tool: toolDisplayName(latestCall.name), status: latestCall.status === 'succeeded' ? t('conversation.s2.subagent.statusSucceeded') : latestCall.status === 'cancelled' ? t('conversation.s2.subagent.statusCancelled') : t('conversation.s2.subagent.statusFailed') })}</div> : null}

      {/* 执行详情：默认收起一行（按类型统计），展开是紧凑日志行 */}
      {totalCalls === 0 ? (
        <div className="subagent-card__running">
          {active ? pinned ? t('conversation.s2.subagent.stillRunningAtRecord') : t('conversation.s2.subagent.runningEllipsis') : t('conversation.s2.subagent.noToolCalls')}
        </div>
      ) : (
        <div className="subagent-card__tools-block">
          <button
            type="button"
            className="subagent-card__tools-header"
            aria-expanded={!toolsCollapsed}
            onClick={() => setToolsManual(toolsCollapsed ? false : true)}
          >
            <Icon name={toolsCollapsed ? 'chevron-right' : 'chevron-down'} size={16} />
            <span>{t('conversation.s2.subagent.executionDetails', { countLabel })}</span>
            {toolsCollapsed && toolsTypeSummary ? (
              <span className="subagent-card__tools-summary">{run?.schemaVersion === 2 && run.coverage.hasMore ? t('conversation.s2.subagent.recentRecordsPrefix', { summary: toolsTypeSummary }) : toolsTypeSummary}</span>
            ) : null}
            {failures > 0 ? (
              <span className="subagent-card__fail">{t('conversation.s2.subagent.visibleFailures', { count: failures })}</span>
            ) : null}
          </button>
          {toolsPresence.present ? <div className="ui-motion-collapse" {...toolsPresence.motionProps}><div className="ui-motion-collapse__content">{
            run?.schemaVersion === 2 && canPageSubagentHistory(run, protocol) ? <SubagentToolHistory run={run} visible={toolsVisible} /> : <div className="subagent-card__tools-list">
              {run && historyLoading ? <p className="subagent-history__notice" role="status">{t('conversation.s2.subagent.checkingReadMode')}</p> : null}
              {run && !ready ? <p className="subagent-history__notice">{t('conversation.s2.subagent.savedRecordsOfflineNotice')}</p> : null}
              {run && protocol === 1 ? <p className="subagent-history__notice">{t('conversation.s2.subagent.legacyEngineNotice')}</p> : null}
              {calls.map((call) => (
                <SubagentToolRow key={call.id} call={call} visible={toolsVisible} />
              ))}
            </div>
          }</div></div> : null}
        </div>
      )}

      {/* 返回结果：实背景块，产出主体（与过程记录拉开层次） */}
      {result ? (
        <div className="subagent-card__result-block">
          <div className="subagent-card__result-label">
            {run ? subagentResultPresentation(run, result).label : t('conversation.s2.subagent.returnResult')}
          </div>
          <div className="subagent-card__result-inner">
            {run ? <SubagentResultReader key={JSON.stringify([sourceEpoch, run.runId, run.resultRef])} run={run} visible={open && visible}>{failed ? (
              <ErrorNotice error={result} className="work-error-notice--subagent" />
            ) : (
              <div className="subagent-card__result-markdown"><Markdown text={result} fileContext={fileContext} /></div>
            )}</SubagentResultReader> : failed ? (
              <ErrorNotice error={result} className="work-error-notice--subagent" />
            ) : (
              <div className="subagent-card__result-markdown">
                <Markdown text={result} fileContext={fileContext} />
              </div>
            )}
          </div>
        </div>
      ) : null}
      <div className="subagent-card__footer">
        {pinned ? <span>{t('conversation.s2.subagent.publishedRecordSeq', { seq: tool.subagentRef?.atSeq ?? '' })}</span> : null}
        {remoteReadOnly ? <span>{t('conversation.s2.subagent.remoteBadge')}</span> : null}
        {!round && run?.modelId ? <span>{t('conversation.s2.subagent.modelLabel', { model: run.modelId })}</span> : null}
        {!round ? <span>{countLabel}</span> : null}
        <span>{t('conversation.s2.subagent.tokensLabel', { tokens: tokenLabel })}</span>
        {elapsed !== undefined && elapsed > 0 ? <span>{t('conversation.s2.subagent.elapsedLabel', { duration: elapsed < 1000 ? '<1s' : duration(elapsed) })}</span> : null}
      </div>
    </details>
  )
}
