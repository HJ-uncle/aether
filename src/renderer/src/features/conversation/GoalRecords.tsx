import { memo, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { t, useT } from '@renderer/core/i18n'
import type { EngineFileChange } from '@shared/ipc'
import type { SubagentRun } from '@shared/subagent'
import type { ChatMessage, ToolActivity } from '@renderer/core/engine/useChat'
import { FileChangeRow } from '../artifacts/FileChangeRow'
import { Icon } from '@renderer/ui/icons'
import { useMotionPresence } from '@renderer/ui/MotionPresence'
import { MOTION_COLLAPSE_EXIT_MS } from '@renderer/ui/motion'
import { ToolActivity as ToolActivityRow } from './ToolActivity'
import { getSubagentRuns, subscribeSubagents } from '@renderer/core/engine/subagent-store'
import { loadSessionChanges, resetSessionChangesCache } from '@renderer/core/engine/session-changes-cache'
import { sessionToolChanges } from './tool-presentation'

import { SessionSubagentCompactContext, SubagentCard } from '../collaboration/SubagentCard'

function GoalActivity({ scope, running, tool, run }: {
  scope: ActivityScope
  running: boolean
  tool?: ToolActivity
  run?: SubagentRun
}) {
  const fileContext = scope.fileContext ?? { sessionId: scope.sessionId }
  if (!tool) return null
  if (run) return <SessionSubagentCompactContext.Provider value>
    <SubagentCard tool={{ ...tool, subagent: run }} fileContext={fileContext} active={scope.active} />
  </SessionSubagentCompactContext.Provider>
  return <ToolActivityRow tool={tool} fileContext={fileContext}
    onOpenChange={scope.onOpenChange} turnRunning={running} active={scope.active} readOnly={scope.readOnly} />
}

export interface ActivityScope {
  sessionId: string
  runId?: string
  turnId?: string
  tools: ToolActivity[]
  messages: ChatMessage[]
  renderPeer?: (message: ChatMessage) => ReactNode
  fileContext?: ComponentProps<typeof ToolActivityRow>['fileContext']
  onOpenChange?: (change: EngineFileChange) => void
  active?: boolean
  readOnly?: boolean
}

export const DEFAULT_VISIBLE_RECORDS = 12

const MEDIA_EXT = {
  image: /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i,
  video: /\.(mp4|webm|mov|mkv)$/i,
  audio: /\.(mp3|wav|ogg|m4a|aac|flac)$/i
}

export function fileMediaKind(line: string): 'image' | 'video' | 'audio' | 'file' {
  const revertedSuffix = t('conversation.core.goalRecords.revertedSuffix')
  const stripped = revertedSuffix && line.endsWith(revertedSuffix) ? line.slice(0, -revertedSuffix.length) : line
  const clean = stripped.replace(/（已撤回）$/, '').trim()
  if (MEDIA_EXT.image.test(clean)) return 'image'
  if (MEDIA_EXT.video.test(clean)) return 'video'
  if (MEDIA_EXT.audio.test(clean)) return 'audio'
  return 'file'
}


const STATE_KEYS: Record<string, string> = {
  done: 'conversation.core.goalRecords.state.done',
  succeeded: 'conversation.core.goalRecords.state.done',
  failed: 'conversation.core.goalRecords.state.failed',
  error: 'conversation.core.goalRecords.state.failed',
  cancelled: 'conversation.core.goalRecords.state.cancelled',
  running: 'conversation.core.goalRecords.state.running',
  waiting: 'conversation.core.goalRecords.state.waiting',
  interrupted: 'conversation.core.goalRecords.state.interrupted',
  queued: 'conversation.core.goalRecords.state.queued',
  unknown: 'conversation.core.goalRecords.state.unknown'
}

function goalRecordStateLabel(status: string): string {
  const key = STATE_KEYS[status]
  return key ? t(key) : status
}

export function resetGoalChangesCache(): void {
  resetSessionChangesCache()
}

export function loadRunChanges(sessionId: string, runId: string, force = false): Promise<EngineFileChange[]> {
  return loadSessionChanges(sessionId, force).then(rows => rows.filter(row => row.runId === runId))
}

function dispatchIds(tools: ToolActivity[]): Set<string> {
  const ids = new Set<string>()
  for (const tool of tools) {
    if (tool.subagentDeletion) continue
    if (tool.name.startsWith('subagent_') || tool.subagent || tool.subagentRef) ids.add(tool.id)
  }
  return ids
}

function relevantSubagents(runs: SubagentRun[], sessionId: string, dispatch: Set<string>, ids: Set<string>): SubagentRun[] {
  return runs.filter(run =>
    run.parentSessionId === sessionId &&
    dispatch.has(run.parentToolCallId) &&
    Boolean(run.planStepId && ids.has(run.planStepId))
  )
}

function subagentSignature(runs: SubagentRun[]): string {
  if (!runs.length) return ''
  return runs.map(run => `${run.runId}:${run.lastSeq}:${run.status}:${run.toolCalls.length}`).join('|')
}

export function goalRecords(ids: Set<string>, scope: ActivityScope, live: SubagentRun[], history: EngineFileChange[]) {
  const { sessionId, tools, messages, runId, turnId } = scope
  const children = new Map<string, SubagentRun>()
  const calls = new Map<string, string>()
  const files = new Map<string, string>()
  const dispatch = dispatchIds(tools)
  const belongs = (id?: string) => !!id && ids.has(id)
  function addChild(run: SubagentRun) {
    if (run.parentSessionId !== sessionId || !dispatch.has(run.parentToolCallId)) return
    const old = children.get(run.runId)
    if (!old || old.lastSeq < run.lastSeq) children.set(run.runId, run)
  }
  for (const tool of tools) {
    if (tool.subagentDeletion) continue
    if (tool.subagent) addChild(tool.subagent)
    if (belongs(tool.planStepId)) calls.set(tool.id, `${tool.name} · ${goalRecordStateLabel(tool.state)}`)
  }
  for (const run of live) addChild(run)
  const agents = [...children.values()].filter(run => belongs(run.planStepId))
  const childIds = new Set(agents.map(run => run.runId))
  const direct = new Set(calls.keys())
  for (const run of agents) calls.delete(run.parentToolCallId)
  function addFile(change: EngineFileChange, embedded?: string) {
    if (change.turnId && turnId && change.turnId !== turnId) return
    if (change.runId && runId && change.runId !== runId) return
    if (!embedded && (!runId || change.runId !== runId)) return
    if (embedded && change.toolCallId && change.toolCallId !== embedded) return
    const callId = change.toolCallId ?? embedded
    if (change.producerRunId && change.producerRunId !== runId) {
      if (!childIds.has(change.producerRunId)) return
    } else if (!callId || !direct.has(callId)) return
    files.set(change.id, `${change.kind === 'delete' ? t('conversation.core.goalRecords.actionDelete') : t('conversation.core.goalRecords.actionWrite')} · ${change.displayPath || change.path}${change.status === 'reverted' ? t('conversation.core.goalRecords.revertedSuffix') : ''}`)
  }
  for (const tool of tools) for (const change of sessionToolChanges(tool, sessionId)) addFile(change, tool.id)
  for (const change of history) addFile(change)
  return {
    子代理: agents.map(run => `${run.description || run.agentName || t('conversation.core.goalRecords.subagentFallback')} · ${goalRecordStateLabel(run.status)}`),
    协作消息: messages.filter(message => {
      const origin = message.collaborationOrigin
      const id = message.planStepId ?? origin?.planStepId
      return id ? belongs(id) : !!origin?.senderInvocationRunId && childIds.has(origin.senderInvocationRunId)
    }).map(message => message.content),
    文件变更: [...files.values()],
    工具调用: [...calls.values()]
  }
}

function collectStructured(ids: Set<string>, scope: ActivityScope, live: SubagentRun[], history: EngineFileChange[]) {
  const { sessionId, tools, messages, runId, turnId } = scope
  const children = new Map<string, SubagentRun>()
  const toolItems = new Map<string, ToolActivity>()
  const files = new Map<string, EngineFileChange>()
  const dispatch = dispatchIds(tools)
  const belongs = (id?: string) => !!id && ids.has(id)
  function addChild(run: SubagentRun) {
    if (run.parentSessionId !== sessionId || !dispatch.has(run.parentToolCallId)) return
    const old = children.get(run.runId)
    if (!old || old.lastSeq < run.lastSeq) children.set(run.runId, run)
  }
  const dispatchToolById = new Map<string, ToolActivity>()
  for (const tool of tools) {
    if (tool.subagentDeletion) continue
    if (tool.name.startsWith('subagent_') || tool.subagent || tool.subagentRef) dispatchToolById.set(tool.id, tool)
    if (tool.subagent) addChild(tool.subagent)
    if (belongs(tool.planStepId)) toolItems.set(tool.id, tool)
  }
  for (const run of live) addChild(run)
  const agents = [...children.values()].filter(run => belongs(run.planStepId))
  const childIds = new Set(agents.map(run => run.runId))
  const direct = new Set(toolItems.keys())
  for (const run of agents) toolItems.delete(run.parentToolCallId)
  function addFile(change: EngineFileChange, embedded?: string) {
    if (change.turnId && turnId && change.turnId !== turnId) return
    if (change.runId && runId && change.runId !== runId) return
    if (!embedded && (!runId || change.runId !== runId)) return
    if (embedded && change.toolCallId && change.toolCallId !== embedded) return
    const callId = change.toolCallId ?? embedded
    if (change.producerRunId && change.producerRunId !== runId) {
      if (!childIds.has(change.producerRunId)) return
    } else if (!callId || !direct.has(callId)) return
    files.set(change.id, change)
  }
  for (const tool of tools) for (const change of sessionToolChanges(tool, sessionId)) addFile(change, tool.id)
  for (const change of history) addFile(change)

  const peers = messages.filter(message => {
    const origin = message.collaborationOrigin
    const id = message.planStepId ?? origin?.planStepId
    return id ? belongs(id) : !!origin?.senderInvocationRunId && childIds.has(origin.senderInvocationRunId)
  })
  const toolStateById = new Map<string, ToolActivity['state']>()
  for (const tool of toolItems.values()) toolStateById.set(tool.id, tool.state)
  return { agents, peers, files: [...files.values()], tools: [...toolItems.values()], dispatchToolById, toolStateById }
}

function RecordSection<T>({ label, icon, rows, render, isOpen, onSetOpen, all, onToggleAll }: {
  label: string
  icon: ComponentProps<typeof Icon>['name']
  rows: T[]
  render: (row: T) => ReactNode
  isOpen: boolean
  onSetOpen: (next: boolean) => void
  all: boolean
  onToggleAll: () => void
}) {
  const translate = useT()
  // Retain record rows through the close animation so details::details-content
  // collapses from its real height instead of snapping to zero on frame 0.
  const presence = useMotionPresence(isOpen, { exitMs: MOTION_COLLAPSE_EXIT_MS })
  const visible = all ? rows : rows.slice(0, DEFAULT_VISIBLE_RECORDS)
  return <details
    className="work-plan__record-section"
    open={isOpen}
    onToggle={event => {
      const next = event.currentTarget.open
      if (next !== isOpen) onSetOpen(next)
    }}
  >
    <summary
      className="work-plan__record-summary"
      onClick={event => {
        event.preventDefault()
        onSetOpen(!isOpen)
      }}
    >
      <Icon name={icon} size={14} /><span>{label} · {rows.length}</span>
      <Icon name="chevron-right" size={12} className="work-plan__arrow" />
    </summary>
    {presence.present && <div className="work-plan__record-inner" inert={!isOpen || undefined} aria-hidden={!isOpen || undefined}>
      {visible.map(render)}
      {rows.length > DEFAULT_VISIBLE_RECORDS && <button type="button" className="work-plan__records-more" aria-expanded={all}
        onClick={onToggleAll}>
        {all ? translate('conversation.core.goalRecords.collapse') : translate('conversation.core.goalRecords.expandMore', { count: rows.length - visible.length })}
      </button>}
    </div>}
  </details>
}

export const GoalRecords = memo(function GoalRecords({ scope, ids, running, open = true }: { scope: ActivityScope; ids: Set<string>; running: boolean; open?: boolean }) {
  const translate = useT()
  const { sessionId, runId, tools } = scope
  const dispatch = useMemo(() => dispatchIds(tools), [tools])
  const [live, setLive] = useState<SubagentRun[]>(() => relevantSubagents(getSubagentRuns(sessionId), sessionId, dispatch, ids))
  const sigRef = useRef(subagentSignature(live))
  const [history, setHistory] = useState<EngineFileChange[]>([])
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const prevRunningRef = useRef(running)
  const fetchedWhileRunningRef = useRef<boolean | null>(null)

  useEffect(() => {
    if (!open) return
    const update = () => {
      const next = relevantSubagents(getSubagentRuns(sessionId), sessionId, dispatch, ids)
      const nextSig = subagentSignature(next)
      if (nextSig !== sigRef.current) {
        sigRef.current = nextSig
        setLive(next)
      }
    }
    update()
    return subscribeSubagents(update)
  }, [open, sessionId, dispatch, ids])

  useEffect(() => {
    const finishedNow = prevRunningRef.current && !running
    prevRunningRef.current = running
    if (!open || !runId || !sessionId) return
    const needsFinalRefresh = !running && fetchedWhileRunningRef.current === true
    const force = finishedNow || needsFinalRefresh || retry > 0
    let current = true
    setError(false)
    fetchedWhileRunningRef.current = running
    loadRunChanges(sessionId, runId, force)
      .then(rows => { if (current) setHistory(rows) })
      .catch(() => { if (current) setError(true) })
    return () => { current = false }
  }, [open, sessionId, runId, running, retry])

  const structured = useMemo(() => collectStructured(ids, scope, live, history), [ids, scope, live, history])

  const [opened, setOpened] = useState<Record<string, boolean>>({})
  const setSectionOpen = (key: string, next: boolean) => {
    setOpened(prev => (prev[key] === next ? prev : { ...prev, [key]: next }))
  }
  const toggleSectionAll = (key: string) => {
    setExpanded(prev => ({ ...prev, [key]: !prev[key] }))
  }
  const hasRecords = Boolean(
    structured.agents.length ||
    structured.peers.length ||
    structured.files.length ||
    structured.tools.length ||
    error
  )
  if (!hasRecords) return null
  return <div className="work-plan__records">
    {structured.agents.length ? <RecordSection label={translate('conversation.core.goalRecords.sectionAgents')} icon="users" rows={structured.agents} isOpen={Boolean(opened.agents)} onSetOpen={next => setSectionOpen('agents', next)} all={Boolean(expanded.agents)} onToggleAll={() => toggleSectionAll('agents')} render={run => <GoalActivity key={run.runId} scope={scope} running={running} run={run} tool={structured.dispatchToolById.get(run.parentToolCallId)} />} /> : null}
    {structured.peers.length ? <RecordSection label={translate('conversation.core.goalRecords.sectionPeers')} icon="users" rows={structured.peers} isOpen={Boolean(opened.peers)} onSetOpen={next => setSectionOpen('peers', next)} all={Boolean(expanded.peers)} onToggleAll={() => toggleSectionAll('peers')} render={message => <div key={message.id}>{scope.renderPeer?.(message) ?? message.content}</div>} /> : null}
    {structured.files.length ? <RecordSection label={translate('conversation.core.goalRecords.sectionFiles')} icon="file" rows={structured.files} isOpen={Boolean(opened.files)} onSetOpen={next => setSectionOpen('files', next)} all={Boolean(expanded.files)} onToggleAll={() => toggleSectionAll('files')} render={change => <div key={change.id} className="work-plan__file-row">
      <FileChangeRow change={change} state={(change.toolCallId && structured.toolStateById.get(change.toolCallId)) || 'done'} onOpenChange={scope.onOpenChange} />
      {change.status === 'reverted' && <small className="work-plan__file-reverted">{translate('conversation.core.goalRecords.reverted')}</small>}
    </div>} /> : null}
    {structured.tools.length ? <RecordSection label={translate('conversation.core.goalRecords.sectionTools')} icon="terminal" rows={structured.tools} isOpen={Boolean(opened.tools)} onSetOpen={next => setSectionOpen('tools', next)} all={Boolean(expanded.tools)} onToggleAll={() => toggleSectionAll('tools')} render={tool => <GoalActivity key={tool.id} scope={scope} running={running} tool={tool} />} /> : null}
    {error && <button type="button" className="work-plan__records-more" onClick={() => setRetry(n => n + 1)}>{translate('conversation.core.goalRecords.reloadFileChanges')}</button>}
  </div>
})
