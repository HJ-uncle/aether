import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import type { SubagentRunView, SubagentToolCall, SubagentToolDetailPage } from '@shared/subagent'
import { useApp } from '@renderer/core/app-context'
import { getSubagentToolDetail, listSubagentToolCalls } from '@renderer/core/engine/client'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { isVisibleToolActivity } from '@renderer/core/engine/task-plan'
import { Spinner } from '@renderer/ui/ui-primitives'
import { Icon } from '@renderer/ui/icons'
import { MotionPresence } from '@renderer/ui/MotionPresence'
import { VirtualList } from '@renderer/ui/VirtualList'
import { ToolResult } from './ToolResult'
import { looksLikeStructuredResult } from './tool-result-data'
import { ToolOutcome } from '../ToolOutcome'
import { sessionToolFeedback } from '../tool-feedback'
import { readActivityPreview } from '../activity-presentation'
import type { ToolActivity } from '@renderer/core/engine/useChat'
import { parseToolResult } from './tool-result'
import { isCommandTool } from '@shared/command-receipt'
import { toolDisplayName, toolParamSummary, toolPathArg } from './tool-names'
import { ToolIcon } from './tool-icon'
import { loadSubagentToolWindow, subagentHistoryScope, subagentDetailOffsetTrail, SubagentHistorySupersededError,
  SUBAGENT_DETAIL_CHUNK_BYTES, SUBAGENT_TOOL_PAGE_SIZE, type SubagentToolWindow } from './subagent-tool-history'
import { IssueNotice } from '@renderer/ui/IssueNotice'
import { presentClientIssue } from '@renderer/core/errors/client-issue'
import './subagent-history.css'

function ToolDetail({ call, run, latestSeq = run.lastSeq, visible }: {
  call: SubagentToolCall; run: SubagentRunView; latestSeq?: number; visible: boolean
}): JSX.Element {
  const t = useT()
  const { ready } = useApp()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [page, setPage] = useState<SubagentToolDetailPage>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const generation = useRef(0)
  const pending = useRef(false)
  const previousOffsets = useRef<number[]>([])
  const identity = JSON.stringify([source, run.tenantId, run.runId, run.rootSessionId, run.parentSessionId, run.parentConversationId, run.parentMessageId, run.parentToolCallId, run.childSessionId, call.id])
  const currentIdentity = useRef(identity)
  currentIdentity.current = identity
  const retryTarget = useRef({ offset: 0, atSeq: run.lastSeq })
  const load = async (offset = 0, atSeq = page?.asOfSeq ?? run.lastSeq): Promise<void> => {
    if (!visible || !ready || pending.current) return
    const epoch = generation.current
    const current = (): boolean => epoch === generation.current && identity === currentIdentity.current && source === getEngineSource()
    pending.current = true
    setLoading(true)
    setError('')
    try {
      retryTarget.current = { offset, atSeq }
      const next = await getSubagentToolDetail(run.runId, call.id, { atSeq, offset,
        parentSessionId: run.parentSessionId, rootSessionId: run.rootSessionId, limitBytes: SUBAGENT_DETAIL_CHUNK_BYTES })
      if (current()) {
        previousOffsets.current = page && page.asOfSeq === next.asOfSeq
          ? subagentDetailOffsetTrail(previousOffsets.current, page.detail.offset, next.detail.offset) : []
        setPage(next)
      }
    } catch (cause) { if (current()) setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { if (current()) { pending.current = false; setLoading(false) } }
  }
  useEffect(() => {
    if (!visible) return
    generation.current++
    pending.current = false
    previousOffsets.current = []
    setPage(undefined)
    setError('')
    setLoading(false)
    if (ready) void load(0, run.lastSeq)
    return () => { generation.current++ }
  }, [identity, ready, visible])
  const complete = page && page.detail.offset === 0 && !page.detail.hasMore
  const body = useMemo((): Record<string, unknown> | undefined => {
    if (!complete || !page) return undefined
    try { const value: unknown = JSON.parse(page.detail.text); return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined }
    catch { return undefined }
  }, [page, complete])
  const output = typeof body?.output === 'string' ? body.output : undefined
  const parsed = useMemo(() => isCommandTool(call.name) ? { text: output ?? '', images: [] } : parseToolResult(output), [output, call.name])
  const metadata = body?.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata) ? body.metadata as Record<string, unknown> : undefined
  return <div className="subagent-history__detail subagent-history__detail--work" aria-busy={loading}>
    <div className="subagent-history__toolbar"><span>{t('conversation.s2.subagent.toolDetailTitle')}</span>
      <button type="button" disabled={!ready || loading} onClick={() => void load(0, latestSeq)}>{loading ? <Spinner size={12} /> : <Icon name="restart" size={14} />}{t('conversation.s2.subagent.refreshDetail')}</button></div>
    {error ? <IssueNotice compact issue={presentClientIssue(error, { operation: 'subagent-history', intent: 'user-read', hasContent: Boolean(page) })}
      busy={loading} action={{ label: t('conversation.s2.subagent.retry'), disabled: !ready, onClick: () => load(retryTarget.current.offset, retryTarget.current.atSeq) }} /> : null}
    {page ? body ? <>
      {output ? <><div className="subagent-card__call-section">{t('conversation.s2.subagent.output')}</div><ToolResult parsed={parsed} toolId={call.id} toolName={call.name} toolArgs={body?.args ?? call.args} metadata={metadata} fileContext={{ sessionId: run.childSessionId, receiptParentSessionId: run.rootSessionId }} active={visible} textClassName="subagent-card__call-pre" /></> : <p className="subagent-history__notice">{t('conversation.s2.subagent.noOutputAttached')}</p>}
    </> : <p className="subagent-history__notice" role="status">{complete ? t('conversation.s2.subagent.detailUnstructuredNotice') : t('conversation.s2.subagent.detailTooLongNotice')}</p> : loading ? <p role="status">{t('conversation.s2.subagent.loadingToolDetail')}</p> : null}
    {page && page.detail.offset > 0 ? <div className="subagent-history__navigation">
      {previousOffsets.current.length ? <button type="button" className="subagent-history__more" disabled={!ready || loading} onClick={() => void load(previousOffsets.current.at(-1), page.asOfSeq)}>{t('conversation.s2.subagent.prevChunk')}</button> : null}
      <button type="button" className="subagent-history__more" disabled={!ready || loading} onClick={() => void load(0, page.asOfSeq)}>{t('conversation.s2.subagent.backToStart')}</button>
    </div> : null}
    {page?.detail.hasMore ? <button type="button" className="subagent-history__more" disabled={!ready || loading} onClick={() => void load(page.detail.nextOffset, page.asOfSeq)}>{t('conversation.s2.subagent.nextChunk')}</button> : null}
    {page && page.asOfSeq !== latestSeq ? <p className="subagent-history__notice">{t('conversation.s2.subagent.newActivityRefreshDetail')}</p> : null}
  </div>
}

export function SubagentToolRow({ call, run, latestSeq, open: controlledOpen, onToggle, visible = true }: {
  call: SubagentToolCall; run?: SubagentRunView; latestSeq?: number; open?: boolean; onToggle?: () => void; visible?: boolean
}): JSX.Element {
  const t = useT()
  const parsed = useMemo(() => isCommandTool(call.name) ? { text: call.output ?? '', images: [] } : parseToolResult(call.output), [call.output, call.name])
  const [manualOpen, setOpen] = useState<boolean | null>(null)
  const hasDetail = Boolean(run || call.output || call.error)
  const open = hasDetail && (controlledOpen ?? manualOpen ?? parsed.images.length > 0)
  const args = typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {})
  const path = toolPathArg(args)
  const summary = call.error?.code === 'TOOL_NOT_ALLOWED' ? '' : path ? path.replace(/\\/g, '/').split('/').filter(Boolean).slice(-2).join('/') : toolParamSummary(args, call.name)
  const outcomeTool: ToolActivity = {
    id: call.id, name: call.name, args: typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {}),
    result: call.output ?? '', error: call.error?.message,
    metadata: call.error ? { error: call.error } : undefined,
    state: call.status === 'failed' ? 'error' : call.status === 'succeeded' ? 'done' : call.status === 'cancelled' ? 'cancelled' : 'running'
  }
  const readRange = useMemo(() => readActivityPreview({
    name: call.name, state: call.status === 'succeeded' ? 'done' : call.status,
    result: call.output ?? '', error: call.error?.message
  })?.range, [call.name, call.status, call.output, call.error?.message])
  const feedback = sessionToolFeedback(outcomeTool)
  const status = feedback?.label ?? (call.status === 'succeeded' ? t('conversation.s2.subagent.statusSucceeded') : call.status === 'failed' ? t('conversation.s2.subagent.statusFailed') : call.status === 'cancelled' ? t('conversation.s2.subagent.statusCancelled') : t('conversation.s2.subagent.statusRunning'))
  return <div className="subagent-card__call subagent-card__call--work">
    <button type="button" className="subagent-card__call-toggle" aria-expanded={open} aria-label={`${toolDisplayName(call.name)}${summary ? ` · ${summary}` : ''} · ${status}${readRange ? ` · ${readRange.label}` : ''}`} disabled={!hasDetail} onClick={onToggle ?? (() => setOpen(!open))}>
      <span className="subagent-card__call-icon" aria-hidden="true">{call.status === 'running' ? <Spinner size={14} /> : <ToolIcon name={call.name} size={16} />}</span>
      <span className="subagent-card__call-name">{toolDisplayName(call.name)}</span>
      {summary && !looksLikeStructuredResult(summary) ? <span className="subagent-card__call-args" title={path || summary}>{summary}</span> : null}
      {call.status !== 'succeeded' ? <span className="subagent-card__call-summary">{status}</span> : null}
      {readRange ? <span className="subagent-card__call-range" title={readRange.title}>{readRange.label}</span> : null}
      {hasDetail ? <Icon name="chevron-right" size={12} className="subagent-card__call-chevron" /> : null}
    </button>
    <MotionPresence show={Boolean(open && visible)}>
      <div className="subagent-card__call-detail"><ToolOutcome tool={outcomeTool} feedback={feedback} />
        {feedback?.kind === 'denied' ? null : run ? <ToolDetail call={call} run={run} latestSeq={latestSeq} visible={open && visible} /> : call.output && !feedback?.diagnosticOnly ? <><div className="subagent-card__call-section">{t('conversation.s2.subagent.output')}</div><ToolResult parsed={parsed} toolId={call.id} toolName={call.name} toolArgs={call.args} active={open && visible} textClassName="subagent-card__call-pre" /></> : null}
      </div>
    </MotionPresence>
  </div>
}

/** Expanded history is a bounded window at an explicit watermark, separate from live summaries. */
export function SubagentToolHistory({ run, visible = true }: { run: SubagentRunView; visible?: boolean }): JSX.Element {
  const t = useT()
  const { ready } = useApp()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [window, setWindow] = useState<SubagentToolWindow>()
  const [anchor, setAnchor] = useState(run)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const generation = useRef(0)
  const pending = useRef(false)
  const identity = JSON.stringify([source, run.tenantId, run.runId, run.rootSessionId, run.parentSessionId, run.parentConversationId, run.parentMessageId, run.parentToolCallId, run.childSessionId])
  const currentIdentity = useRef(identity)
  currentIdentity.current = identity
  const retryRefresh = useRef(false)
  const load = async (refresh = false): Promise<void> => {
    if (!visible || !ready || pending.current) return
    const epoch = generation.current
    const current = (): boolean => epoch === generation.current && identity === currentIdentity.current && source === getEngineSource()
    retryRefresh.current = refresh
    const target = refresh ? run : anchor
    const scope = subagentHistoryScope(target, source)
    pending.current = true
    setLoading(true)
    setError('')
    try {
      const next = await loadSubagentToolWindow(scope, (value, cursor) => listSubagentToolCalls(value.runId, {
        atSeq: value.atSeq, parentSessionId: value.parentSessionId, rootSessionId: value.rootSessionId,
        cursor, limit: SUBAGENT_TOOL_PAGE_SIZE }), current, refresh ? undefined : window)
      if (!current()) return
      setWindow(next)
      setSelected(value => value && !next.items.some(call => call.id === value) ? null : value)
      if (refresh) { setAnchor(target); setSelected(null) }
    } catch (cause) { if (current() && !(cause instanceof SubagentHistorySupersededError)) setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { if (current()) { pending.current = false; setLoading(false) } }
  }
  useEffect(() => {
    if (!visible) return
    generation.current++
    pending.current = false
    setWindow(undefined)
    setAnchor(run)
    setSelected(null)
    setError('')
    setLoading(false)
    if (ready) void load(true)
    return () => { generation.current++ }
  }, [identity, ready, visible])
  const calls = useMemo(() => window?.items.filter(isVisibleToolActivity) ?? [], [window])
  const selectedKeys = useMemo(() => (selected ? new Set<string>([selected]) : undefined), [selected])
  return <div className="subagent-history subagent-history--work" aria-busy={loading}>
    <div className="subagent-history__toolbar"><span>{window ? t('conversation.s2.subagent.showingRecords', { shown: calls.length.toLocaleString(), total: window.totalCount.toLocaleString() }) : t('conversation.s2.subagent.loadingRecords')}</span>
      <button type="button" disabled={!ready || loading} onClick={() => void load(true)}><Icon name="restart" size={14} />{t('conversation.s2.subagent.refreshRecords')}</button></div>
    {window && window.scope.atSeq !== run.lastSeq ? <p className="subagent-history__notice" role="status">{t('conversation.s2.subagent.recordsUpdatedNotice')}</p> : null}
    {window?.droppedCount ? <p className="subagent-history__notice">{t('conversation.s2.subagent.droppedRecordsNotice', { loaded: window.loadedCount.toLocaleString() })}</p> : null}
    {error ? <IssueNotice compact issue={presentClientIssue(error, { operation: 'subagent-history', intent: 'user-read', hasContent: Boolean(window) })}
      busy={loading} action={{ label: t('conversation.s2.subagent.retry'), disabled: !ready, onClick: () => load(retryRefresh.current) }} /> : null}
    <VirtualList
      items={calls}
      itemKey={call => call.id}
      itemHeight={38}
      threshold={40}
      className="subagent-card__tools-list"
      retainedKeys={selectedKeys}
      renderItem={call => (
        <SubagentToolRow
          call={call}
          run={anchor}
          latestSeq={run.lastSeq}
          open={selected === call.id}
          onToggle={() => setSelected(selected === call.id ? null : call.id)}
          visible={visible}
        />
      )}
    />
    {window?.hasMore ? <button type="button" className="subagent-history__more" disabled={!ready || loading} onClick={() => void load()}>{loading ? <Spinner size={14} /> : null}{t('conversation.s2.subagent.loadMoreRecords')}</button> : loading ? <p className="subagent-history__notice" role="status">{t('conversation.s2.subagent.loadingToolRecords')}</p> : !calls.length && !error ? <p className="subagent-history__notice">{t('conversation.s2.subagent.noDisplayableRecords')}</p> : null}
  </div>
}
