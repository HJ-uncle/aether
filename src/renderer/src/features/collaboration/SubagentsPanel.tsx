import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { t, useT } from '@renderer/core/i18n'
import type { SubagentRun } from '@shared/subagent'
import { builtinAgentName } from '@shared/builtin-agents'
import type { PublishedChildReference } from '@shared/published-child'
import { useApp } from '@renderer/core/app-context'
import { useSecondClock } from '@renderer/core/shared-second-clock'
import type { ChatAttachment, ToolActivity } from '@renderer/core/engine/useChat'
import { isVisibleToolActivity } from '@renderer/core/engine/task-plan'
import { getEngineSource, isRemoteEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import { clearSessionSteers, getPendingSteers, sendSteer, subscribeSteerQueue } from '@renderer/core/engine/steer-queue'
import { assertSubagentConnection, captureSubagentConnection, getSubagentRun } from '@renderer/core/engine/client'
import { getSubagentDirectory, getSubagentDiscovery, getSubagentRuns, loadMoreSubagentRuns, refreshSubagentRuns, restartSubagentDirectory, requestSubagentCancellation, captureSubagentRunScope, subscribeSubagents, subscribeSubagentMetadata } from '@renderer/core/engine/subagent-store'
import { isSubagentActive, isSubagentNeedsUser, isSubagentWaitingForRoot, toolStatusLabel } from '@renderer/core/engine/subagent-state'
import { Icon } from '@renderer/ui/icons'
import { IssueNotice } from '@renderer/ui/IssueNotice'
import { presentClientIssue, type ClientIssue } from '@renderer/core/errors/client-issue'
import { DismissButton } from '@renderer/ui/InlineNotice'
import { Spinner } from '@renderer/ui/ui-primitives'
import { Popover } from '@renderer/ui/Popover'
import { VirtualList } from '@renderer/ui/VirtualList'
import { SubagentCard } from '../conversation/shared/SubagentCard'
import { UsageMeter } from '../conversation/shared/ConversationUsage'
import { subagentMeterData } from './subagent-usage'
import { FileGlyph } from '../explorer/FileGlyph'
import { SubagentFollowupInput } from '../conversation/shared/SubagentFollowup'
import { subagentToolPresentation } from '../conversation/shared/subagent-tool-presentation'
import { toolDisplayName } from '../conversation/shared/tool-names'
import { formatSessionSubagentDuration, resolveSessionSubagentGroup, sessionSubagentGroups, sessionSubagentStats, type SessionSubagentGroup } from './subagents'
import { newSessionSubagentTranscriptMemory, SubagentTranscript, type SubagentTranscriptMemory } from './SubagentTranscript'
import { trimSessionSubagentSessionCaches, trimSessionSubagentTranscriptWindows } from './subagent-memory'
import { searchSessionSubagentGroups, sessionSubagentTaskSummary } from './subagent-list-presentation'
import { SubagentListRow } from './SubagentListRow'
import { sessionSubagentTiming } from './subagent-timing'
import { publishedDetailKey, publishedVisibleWindow, rememberPublishedDetail } from '@renderer/core/engine/published-card-memory'
import './subagents.css'
import { subagentFollowupMessage, subagentInstructionIssue } from './subagent-followup-message'
import type { SessionSubagentReveal } from './subagent-navigation'

export interface SubagentsPanelProps {
  reveal?: SessionSubagentReveal | null
  sessionId: string | null
  rootRunId?: string
  tools: ToolActivity[]
  busy?: boolean
  active?: boolean
  publishedFixedChildren?: boolean
  onContinue?: (run: SubagentRun, prompt: string) => Promise<void>
  attachments?: readonly ChatAttachment[]
}

interface PanelMemory {
  selected: string | null
  publishedRunId?: string
  query: string
  listTop: number
  detailTop: Map<string, number>
  drafts: Map<string, string>
  attachments: Map<string, Set<string>>
  errors: Map<string, string>
  views: Map<string, 'rounds' | 'transcript'>
  followups: Map<string, boolean>
  transcripts: Map<string, SubagentTranscriptMemory>
}

function newMemory(): PanelMemory {
  return { selected: null, query: '', listTop: 0, detailTop: new Map(), drafts: new Map(), attachments: new Map(), errors: new Map(), views: new Map(), followups: new Map(), transcripts: new Map() }
}

// The workspace remounts on task switches. Keep this bounded reading state
// outside its lifetime, but discard it immediately when the engine changes.
const memoryBySession = new Map<string, PanelMemory>()
subscribeEngineSource(() => memoryBySession.clear())

export function forgetSubagentPanelMemory(sessionId: string): void {
  const suffix = `:${sessionId}`
  for (const key of [...memoryBySession.keys()]) {
    if (key.endsWith(suffix)) memoryBySession.delete(key)
  }
}

function currentAction(group: SessionSubagentGroup): string {
  if (group.latest.subagentRef) return t('collaboration.panel.publishedAction')
  const run = group.tools.find(tool => tool.subagent && isSubagentActive(tool.subagent.status))?.subagent ?? group.latest.subagent
  if (run?.status === 'queued') return t('collaboration.panel.queuedHint')
  const presentation = subagentToolPresentation(run)
  const latest = run?.schemaVersion === 2 && run.latestActivity && isVisibleToolActivity(run.latestActivity) ? run.latestActivity : undefined
  const call = latest?.status === 'running' ? latest : [...presentation.calls].sort((a, b) =>
    ('revisionSeq' in b && typeof b.revisionSeq === 'number' ? b.revisionSeq : b.startedAt ?? 0) -
    ('revisionSeq' in a && typeof a.revisionSeq === 'number' ? a.revisionSeq : a.startedAt ?? 0)).find(item => item.status === 'running')
  if (call) return t('collaboration.panel.runningTool', { tool: toolDisplayName(call.name) })
  if (run?.status === 'cancelling') return t('collaboration.panel.stoppingRound')
  if (run && isSubagentActive(run.status) && presentation.unseenActiveCount > 0) return t('collaboration.panel.runningTask')
  if (latest) return t('collaboration.panel.latestTool', { tool: toolDisplayName(latest.name) })
  return group.active ? t('collaboration.panel.runningTask') : group.latest.subagent?.description || t('collaboration.panel.viewDetailsHint')
}

/** The list represents durable child contexts; run cards belong only in their own detail view. */
export function SubagentsPanel({ sessionId, tools, busy = false, active: panelActive = true, publishedFixedChildren = false, onContinue, attachments = [], reveal }: SubagentsPanelProps): JSX.Element {
  const t = useT()
  const { ready, settings } = useApp()
  const followupId = useId()
  const [revision, setRevision] = useState(0)
  const [directoryFailure, setDirectoryFailure] = useState<{ issue: ClientIssue; restart: boolean } | null>(null)
  const [actionFailure, setActionFailure] = useState<{ selection: string; issue: ClientIssue } | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const manualRefresh = useRef(false)
  const [visibleCount, setVisibleCount] = useState(64)
  const [roundCount, setRoundCount] = useState(64)
  const [fixedDetails, setFixedDetails] = useState(new Map<string, SubagentRun>())
  const [conversationControl, setConversationControl] = useState<{ scope: string; key: string; run: SubagentRun } | null>(null)
  const [sendingKey, setSendingKey] = useState<string | null>(null)
  const [cancellingKey, setCancellingKey] = useState<string | null>(null)
  const sendingRef = useRef(false)
  const continuingRef = useRef<{ scope: string; key: string; runId: string; childSessionId: string; draft: string; files?: Set<string> } | null>(null)
  const cancellingRef = useRef(false)
  const generation = useRef(0)
  const mounted = useRef(true)
  const listRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const detailRef = useRef<HTMLDivElement>(null)
  const backRef = useRef<HTMLButtonElement>(null)
  const rowRefs = useRef(new Map<string, HTMLButtonElement>())
  const returningTo = useRef<string | null>(null)
  const appliedReveal = useRef<SessionSubagentReveal | null>(null)
  const selectedRunIdRef = useRef<string | undefined>(undefined)
  const selectedKeyRef = useRef<string | undefined>(undefined)
  const selectionRef = useRef({ key: '', generation: 0 })
  const source = getEngineSource()
  const scope = `${source}:${sessionId ?? ''}`
  if (!memoryBySession.has(scope)) memoryBySession.set(scope, newMemory())
  const memory = memoryBySession.get(scope)!
  memoryBySession.delete(scope)
  memoryBySession.set(scope, memory)
  trimSessionSubagentSessionCaches(memoryBySession)
  const redraw = (): void => setRevision(value => value + 1)
  const remote = isRemoteEngine()
  const availableAttachments = [...new Map(attachments.filter(file => !remote ||
    (!/^(?:[a-z]+:|[\\/])/i.test(file.path.trim()) && !file.path.split(/[\\/]/).includes('..') && !/[\\/]/.test(file.name))
  ).map(file => [file.path, file])).values()]
  const referencedFiles = (key: string): ChatAttachment[] => availableAttachments.filter(file => memory.attachments.get(key)?.has(file.path))

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; generation.current++ }
  }, [])
  useLayoutEffect(() => {
    if (!panelActive) return
    const off = subscribeSubagents(redraw)
    const offMeta = subscribeSubagentMetadata(redraw)
    const offSource = subscribeEngineSource(redraw)
    redraw()
    return () => { off(); offMeta(); offSource() }
  }, [panelActive])
  useEffect(() => {
    setDirectoryFailure(null)
    setVisibleCount(64)
    setRoundCount(64)
    setFixedDetails(new Map())
    setConversationControl(null)
    generation.current++
    sendingRef.current = false
    continuingRef.current = null
    cancellingRef.current = false
    manualRefresh.current = false
    setSendingKey(null)
    setCancellingKey(null)
  }, [scope])
  useEffect(() => {
    if (!sessionId || !ready || !panelActive || publishedFixedChildren) return
    let alive = true
    let pending = false
    let fallbackTimer: ReturnType<typeof setInterval> | null = null
    let delegatedToUtility = false
    const subagentBridge = window.aether?.engine?.subagent

    const stopFallbackTimer = (): void => {
      if (fallbackTimer !== null) {
        clearInterval(fallbackTimer)
        fallbackTimer = null
      }
    }

    const refresh = async (): Promise<void> => {
      if (pending || document.hidden) return
      pending = true
      try {
        const force = manualRefresh.current
        manualRefresh.current = false
        await refreshSubagentRuns(sessionId, { selectedRunId: selectedRunIdRef.current, force })
      } catch {
        // The store counts completed cycles, including shared background reads.
      } finally { pending = false }
    }

    const startFallbackPolling = (): void => {
      if (!alive || fallbackTimer !== null) return
      fallbackTimer = setInterval(() => void refresh(), 5000)
    }

    const syncDelegatedWatch = async (): Promise<void> => {
      if (!alive) return
      if (document.hidden) {
        stopFallbackTimer()
        if (delegatedToUtility) {
          delegatedToUtility = false
          void subagentBridge?.unwatch(sessionId).catch(() => {})
        }
        return
      }
      if (subagentBridge?.watch) {
        try {
          const result = await subagentBridge.watch({
            sessionId,
            selectedRunId: selectedRunIdRef.current,
            intervalMs: 5000
          })
          if (!alive) {
            if (result?.delegated) void subagentBridge.unwatch(sessionId).catch(() => {})
            return
          }
          if (result?.delegated) {
            delegatedToUtility = true
            stopFallbackTimer()
            return
          }
        } catch {
          // Fall back to renderer polling when utility watch delegation is unavailable.
        }
      }
      delegatedToUtility = false
      startFallbackPolling()
    }

    // Initial full directory metadata sync (and explicit manual refresh); steady-state 5s polling
    // is offloaded to `utilityProcess` whenever available.
    void refresh()
    void syncDelegatedWatch()
    const onVisibilityChange = (): void => {
      if (!document.hidden && !delegatedToUtility) void refresh()
      void syncDelegatedWatch()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      alive = false
      stopFallbackTimer()
      document.removeEventListener('visibilitychange', onVisibilityChange)
      if (delegatedToUtility) {
        delegatedToUtility = false
        void subagentBridge?.unwatch(sessionId).catch(() => {})
      }
    }
  }, [sessionId, ready, source, refreshKey, panelActive, publishedFixedChildren])

  const groups = useMemo(() => sessionId ? sessionSubagentGroups(sessionId, tools.map(tool => tool.subagentRef && fixedDetails.has(publishedDetailKey(tool.subagentRef))
    ? { ...tool, subagent: fixedDetails.get(publishedDetailKey(tool.subagentRef)) } : tool), publishedFixedChildren ? [] : getSubagentRuns(sessionId)) : [], [sessionId, tools, revision, fixedDetails, publishedFixedChildren])
  const selectedGroup = resolveSessionSubagentGroup(groups, memory.selected)
  const publishedTool = memory.publishedRunId ? selectedGroup?.tools.find(tool => tool.subagentRef?.identity.runId === memory.publishedRunId) : undefined
  const selected = selectedGroup && publishedTool ? { ...selectedGroup, latest: publishedTool, tools: [publishedTool], active: false } : selectedGroup
  useEffect(() => {
    const sent = continuingRef.current
    if (!sent || sent.scope !== scope) return
    const admitted = groups.find(group => group.childSessionId === sent.childSessionId)?.tools.some(tool =>
      tool.subagent?.runId !== sent.runId && tool.subagent?.resumeFromRunId === sent.runId)
    if (!admitted) return
    // The parent stream remains open while the resumed child works. Release only
    // this accepted submission so live requirements can reach its new invocation.
    continuingRef.current = null
    sendingRef.current = false
    setSendingKey(key => key === sent.key ? null : key)
    if (memory.drafts.get(sent.key) === sent.draft && memory.attachments.get(sent.key) === sent.files) {
      memory.drafts.delete(sent.key)
      memory.attachments.delete(sent.key)
    }
    redraw()
  }, [groups, scope, memory])
  const activeRun = selected?.tools.find(tool => !tool.subagentRef && tool.subagent && isSubagentActive(tool.subagent.status))?.subagent
  const filteredGroups = useMemo(() => searchSessionSubagentGroups(groups, memory.query), [groups, memory.query])
  const filteredRunning = filteredGroups.filter(group => group.active)
  const awaitingAnswer = filteredGroups.filter(group => !group.active && isSubagentNeedsUser(group.latest.subagent))
  const awaitingRoot = filteredGroups.filter(group => !group.active && isSubagentWaitingForRoot(group.latest.subagent))
  const completed = filteredGroups.filter(group => !group.active && !isSubagentNeedsUser(group.latest.subagent) && !isSubagentWaitingForRoot(group.latest.subagent))
  const groupWindow = publishedVisibleWindow(filteredGroups, visibleCount)
  const visibleGroups = new Set(groupWindow.items.map(group => group.key))
  const visibleRunning = filteredRunning.filter(group => visibleGroups.has(group.key))
  const visibleAwaitingAnswer = awaitingAnswer.filter(group => visibleGroups.has(group.key))
  const visibleAwaitingRoot = awaitingRoot.filter(group => visibleGroups.has(group.key))
  const visibleCompleted = completed.filter(group => visibleGroups.has(group.key))
  const roundWindow = publishedVisibleWindow(selected?.tools ?? [], roundCount)
  const transcriptRun = activeRun ?? selected?.tools.find(tool => tool.subagent)?.subagent
  const transcriptIdentity = activeRun ?? selected?.latest.subagentRef?.identity ?? transcriptRun
  const fixedConversation = Boolean(publishedFixedChildren || selected?.latest.subagentRef)
  const continuationRun = fixedConversation ? conversationControl?.scope === scope && conversationControl.key === selected?.key
    ? conversationControl.run : undefined : selected?.latest.subagent
  const fixedBusy = Boolean(fixedConversation && continuationRun && isSubagentActive(continuationRun.status))
  useEffect(() => {
    const reference = selected?.latest.subagentRef
    if (!reference || !sessionId || !ready || !panelActive) return
    let alive = true
    const connection = captureSubagentConnection()
    const selection = selected.key
    const verify = (): void => {
      assertSubagentConnection(connection)
      if (!alive || source !== getEngineSource()) throw new Error(t('collaboration.panel.selectionChanged'))
    }
    const loadControl = async (): Promise<void> => {
      try {
        // This is a separate current read. The immutable publication and its
        // atSeq remain untouched; admission still checks concurrent child work.
        await refreshSubagentRuns(sessionId, { selectedRunId: reference.identity.runId }).catch(() => {})
        verify()
        const known = getSubagentRuns(sessionId).filter(run => run.tenantId === reference.identity.tenantId &&
          run.rootSessionId === reference.identity.rootSessionId && run.childSessionId === reference.identity.childSessionId)
          .sort((a, b) => Number(isSubagentActive(b.status)) - Number(isSubagentActive(a.status)) || b.createdAt - a.createdAt || b.updatedAt - a.updatedAt)[0]
        const run = await getSubagentRun(known?.runId ?? reference.identity.runId, { connection, verify,
          parentSessionId: sessionId, rootSessionId: reference.identity.rootSessionId })
        verify()
        if (run.tenantId !== reference.identity.tenantId || run.parentSessionId !== sessionId ||
          run.rootSessionId !== reference.identity.rootSessionId || run.childSessionId !== reference.identity.childSessionId) throw new Error(t('collaboration.panel.ownershipMismatch'))
        setConversationControl({ scope, key: selection, run })
        setActionFailure(null)
        memory.errors.delete(selection); redraw()
      } catch (cause) {
        if (alive && source === getEngineSource()) setActionFailure({ selection: selectionKey,
          issue: presentClientIssue(cause, { operation: 'subagent-history', intent: 'user-read', hasContent: false }) })
      }
    }
    void loadControl()
    return () => { alive = false }
  }, [scope, selected?.key, selected?.latest.subagentRef?.identity.runId, sessionId, ready, panelActive, refreshKey])
  selectedRunIdRef.current = activeRun?.runId ?? transcriptRun?.runId
  selectedKeyRef.current = selected?.key
  const selectionKey = JSON.stringify([scope, selected?.key, selectedRunIdRef.current])
  if (selectionRef.current.key !== selectionKey) selectionRef.current = { key: selectionKey, generation: selectionRef.current.generation + 1 }
  const selectedChildSessionId = selected?.childSessionId ?? ''
  const pendingSteers = useSyncExternalStore(
    subscribeSteerQueue,
    () => getPendingSteers(selectedChildSessionId)
  )
  const [steerBusy, setSteerBusy] = useState(false)
  useEffect(() => {
    if (selectedChildSessionId && !activeRun) clearSessionSteers(selectedChildSessionId)
  }, [selectedChildSessionId, activeRun])
  const directory = getSubagentDirectory(sessionId)
  const discovery = getSubagentDiscovery(sessionId)
  const syncIssue = !publishedFixedChildren && discovery.failedCycles ? presentClientIssue(discovery.error, {
    operation: 'subagent-sync', intent: 'background-read', hasContent: groups.length > 0, consecutiveFailures: discovery.failedCycles
  }) : null
  const actionIssue = actionFailure?.selection === selectionKey ? actionFailure.issue : null
  useEffect(() => { setActionFailure(null) }, [selectionKey])
  const refreshStatus = (): void => {
    manualRefresh.current = true
    setRefreshKey(value => value + 1)
  }
  const selectedMemoryError = selected ? memory.errors.get(selected.key) : undefined
  const timingActive = panelActive && Boolean(selected?.active)
  const now = useSecondClock(timingActive)
  const selectedStats = selected ? sessionSubagentStats(selected, now) : null
  const selectedTiming = selected ? sessionSubagentTiming(selected.latest, now) : null
  useEffect(() => { setRoundCount(64) }, [selected?.key])
  // The resolver proves a legacy key belongs to this durable child. Read its
  // draft and disclosure choice before layout migration to avoid a hidden frame.
  const previousSelectedKey = selected && memory.selected !== selected.key ? memory.selected : null
  const selectedDraft = selected ? memory.drafts.get(selected.key) ?? (previousSelectedKey ? memory.drafts.get(previousSelectedKey) : undefined) ?? '' : ''
  if (selected && !memory.transcripts.has(selected.key)) memory.transcripts.set(selected.key, newSessionSubagentTranscriptMemory())
  if (selected) {
    const transcript = memory.transcripts.get(selected.key)!
    memory.transcripts.delete(selected.key)
    memory.transcripts.set(selected.key, transcript)
  }
  while (memory.transcripts.size > 2) memory.transcripts.delete(memory.transcripts.keys().next().value!)
  const trimTranscriptWindows = (): void => trimSessionSubagentTranscriptWindows(memoryBySession,
    panelActive && selected ? memory.transcripts.get(selected.key) : undefined)
  trimTranscriptWindows()
  const usageTools = settings.showConversationUsage && panelActive ? selected?.tools : undefined
  const usageArchive = selected && transcriptIdentity?.childSessionId ? memory.transcripts.get(selected.key)?.messages : undefined
  const usage = useMemo(() => usageTools ? subagentMeterData(usageTools, usageArchive, fixedConversation) : null,
    [usageTools, usageArchive, fixedConversation])
  useLayoutEffect(() => {
    if (!panelActive) return
    if (selected) {
      const previousKey = memory.selected
      const migrated = previousKey !== null && previousKey !== selected.key
      if (migrated) {
        for (const values of [memory.drafts, memory.errors]) {
          if (values.has(previousKey) && !values.has(selected.key)) values.set(selected.key, values.get(previousKey)!)
          values.delete(previousKey)
        }
        if (memory.detailTop.has(previousKey) && !memory.detailTop.has(selected.key)) memory.detailTop.set(selected.key, memory.detailTop.get(previousKey)!)
        memory.detailTop.delete(previousKey)
        if (memory.attachments.has(previousKey) && !memory.attachments.has(selected.key)) memory.attachments.set(selected.key, memory.attachments.get(previousKey)!)
        memory.attachments.delete(previousKey)
        if (memory.views.has(previousKey) && !memory.views.has(selected.key)) memory.views.set(selected.key, memory.views.get(previousKey)!)
        if (memory.followups.has(previousKey) && !memory.followups.has(selected.key)) memory.followups.set(selected.key, memory.followups.get(previousKey)!)
        if (memory.transcripts.has(previousKey)) memory.transcripts.set(selected.key, memory.transcripts.get(previousKey)!)
        memory.views.delete(previousKey)
        memory.followups.delete(previousKey)
        memory.transcripts.delete(previousKey)
        memory.selected = selected.key
        redraw()
      }
      if (detailRef.current) detailRef.current.scrollTop = memory.detailTop.get(selected.key) ?? 0
      if (!migrated) backRef.current?.focus({ preventScroll: true })
    } else {
      if (listRef.current) listRef.current.scrollTop = memory.listTop
      if (returningTo.current) (rowRefs.current.get(returningTo.current) ?? searchRef.current)?.focus({ preventScroll: true })
      returningTo.current = null
    }
  }, [scope, selected?.key, panelActive])
  useLayoutEffect(() => {
    if (panelActive && selected && detailRef.current)
      detailRef.current.scrollTop = memory.detailTop.get(selected.key) ?? 0
  }, [scope, selected?.key, panelActive])

  useLayoutEffect(() => {
    if (!panelActive || !reveal || appliedReveal.current === reveal || reveal.source !== source || reveal.sessionId !== sessionId) return
    const group = reveal.childSessionId ? groups.find(item => item.childSessionId === reveal.childSessionId)
      : resolveSessionSubagentGroup(groups, `legacy:${reveal.toolCallId}`)
    if (!group) return
    appliedReveal.current = reveal
    memory.listTop = listRef.current?.scrollTop ?? memory.listTop
    memory.selected = group.key
    memory.publishedRunId = reveal.publishedRunId
    redraw()
  }, [panelActive, reveal, source, sessionId, groups, memory])

  const openDetail = (group: SessionSubagentGroup): void => {
    memory.listTop = listRef.current?.scrollTop ?? memory.listTop
    memory.selected = group.key
    memory.publishedRunId = undefined
    redraw()
  }
  const searchGroups = (query: string): void => {
    memory.query = query
    memory.listTop = 0
    if (listRef.current) listRef.current.scrollTop = 0
    setVisibleCount(64)
    redraw()
  }
  const backToList = (): void => {
    if (selected) {
      if (detailRef.current) memory.detailTop.set(selected.key, detailRef.current.scrollTop)
      returningTo.current = selected.key
    }
    memory.selected = null
    memory.publishedRunId = undefined
    redraw()
  }
  const readDirectory = async (restart: boolean): Promise<void> => {
    if (!sessionId || !ready || publishedFixedChildren) return
    const currentGeneration = generation.current
    try {
      await (restart ? restartSubagentDirectory(sessionId) : loadMoreSubagentRuns(sessionId))
      if (mounted.current && currentGeneration === generation.current && source === getEngineSource()) setDirectoryFailure(null)
    } catch (cause) {
      if (mounted.current && currentGeneration === generation.current && source === getEngineSource())
        setDirectoryFailure({ restart, issue: presentClientIssue(cause, {
          operation: 'subagent-history', intent: 'user-read', hasContent: groups.length > 0
        }) })
    }
  }
  const rememberFixedDetail = (run: SubagentRun, reference: PublishedChildReference): void => {
    setFixedDetails(previous => rememberPublishedDetail(previous, run, reference, { source: getEngineSource(), sessionId }))
  }
  const continueRun = async (group: SessionSubagentGroup, draft: string, resume = false): Promise<void> => {
    const run = fixedConversation ? continuationRun : group.latest.subagent
    if (group.latest.subagentRef && run && isSubagentActive(run.status)) return
    if (!run?.continuation || !onContinue || (!resume && !draft.trim()) || group.active || fixedBusy || busy || sendingRef.current || !ready) return
    if (resume && !['cancelled', 'failed', 'interrupted'].includes(run.status)) return
    sendingRef.current = true
    setSendingKey(group.key)
    setActionFailure(null)
    memory.errors.delete(group.key)
    const currentGeneration = generation.current
    const currentSelection = selectionRef.current.generation
    const originalFiles = memory.attachments.get(group.key)
    const sent = { scope, key: group.key, runId: run.runId, childSessionId: run.childSessionId, draft, files: originalFiles }
    continuingRef.current = sent
    const current = (): boolean => mounted.current && currentGeneration === generation.current && source === getEngineSource()
      && currentSelection === selectionRef.current.generation && selectedKeyRef.current === group.key && selectedRunIdRef.current === run.runId
    try {
      await onContinue(run, resume ? '' : subagentFollowupMessage(draft, referencedFiles(group.key)))
      if (!resume && current() && memory.drafts.get(group.key) === draft) {
        memory.drafts.delete(group.key)
        if (memory.attachments.get(group.key) === originalFiles) memory.attachments.delete(group.key)
      }
    } catch (cause) {
      if (current()) setActionFailure({ selection: selectionKey,
        issue: presentClientIssue(cause, { operation: 'subagent-followup', intent: 'mutation', hasContent: true }) })
    } finally {
      if (mounted.current && currentGeneration === generation.current && continuingRef.current === sent) {
        continuingRef.current = null
        sendingRef.current = false
        setSendingKey(key => key === group.key ? null : key)
        redraw()
      }
    }
  }
  const submitFollowup = async (group: SessionSubagentGroup): Promise<void> => {
    if (steerBusy) return
    const selectedGeneration = selectionRef.current.generation
    const sourceGeneration = generation.current
    const originalDraft = memory.drafts.get(group.key)
    const originalFiles = memory.attachments.get(group.key)
    const original = originalDraft ?? ''
    const issue = subagentInstructionIssue(original)
    if (issue) { memory.errors.set(group.key, issue); redraw(); return }
    let composed: string
    try { composed = subagentFollowupMessage(original, referencedFiles(group.key)) }
    catch (cause) { memory.errors.set(group.key, cause instanceof Error ? cause.message : String(cause)); redraw(); return }
    if (!group.active) {
      await continueRun(group, original)
      return
    }
    if (!group.childSessionId || !activeRun?.runId) {
      memory.errors.set(group.key, t('collaboration.panel.sessionNotReady'))
      redraw()
      return
    }
    setSteerBusy(true)
    memory.errors.delete(group.key)
    try {
      const result = await sendSteer({
        sessionId: group.childSessionId,
        runId: activeRun.runId,
        message: composed
      })
      if (!mounted.current || source !== getEngineSource() || sourceGeneration !== generation.current
        || selectedGeneration !== selectionRef.current.generation || selectedKeyRef.current !== group.key) return
      if (result.outcome === 'queued') {
        if (memory.drafts.get(group.key) === originalDraft) {
          memory.drafts.delete(group.key)
          if (memory.attachments.get(group.key) === originalFiles) memory.attachments.delete(group.key)
          redraw()
        }
      } else {
        memory.errors.set(group.key, result.error)
        redraw()
      }
    } finally {
      if (mounted.current) setSteerBusy(false)
    }
  }
  const cancelRun = async (group: SessionSubagentGroup): Promise<void> => {
    const run = group.tools.find(tool => tool.subagent && isSubagentActive(tool.subagent.status))?.subagent
    if (!run || !ready || cancellingRef.current || run.status === 'cancelling') return
    cancellingRef.current = true
    setCancellingKey(group.key)
    setActionFailure(null)
    memory.errors.delete(group.key)
    const currentGeneration = generation.current
    const current = (): boolean => mounted.current && currentGeneration === generation.current && source === getEngineSource()
    try {
      await requestSubagentCancellation(run.runId, captureSubagentRunScope(run, source))
    } catch (cause) {
      if (current() && selectionKey === selectionRef.current.key) setActionFailure({ selection: selectionKey,
        issue: presentClientIssue(cause, { operation: 'subagent-stop', intent: 'mutation', hasContent: true }) })
    } finally {
      if (current()) { cancellingRef.current = false; setCancellingKey(null); redraw() }
    }
  }
  const renderRow = (group: SessionSubagentGroup): JSX.Element => {
    const stats = sessionSubagentStats(group)
    const status = toolStatusLabel(group.latest)
    const task = sessionSubagentTaskSummary(group) || currentAction(group)
    const role = builtinAgentName(group.latest.subagent?.continuation?.builtinRole)
    const tone = stats.status === 'queued' || isSubagentNeedsUser(group.latest.subagent) || isSubagentWaitingForRoot(group.latest.subagent) ? 'waiting' : group.active ? 'active' : ['failed', 'error', 'interrupted', 'blocked'].includes(stats.status) ? 'error' : 'complete'
    return <SubagentListRow key={group.key} group={group} stats={stats} now={now} active={panelActive} status={status} task={task} role={role} tone={tone}
      onOpen={() => openDetail(group)}
      rowRef={node => { if (node) rowRefs.current.set(group.key, node); else rowRefs.current.delete(group.key) }} />
  }
  // 每行自带状态且标题已有计数徽标；再汇总一行“N 个进行中”既重复，
  // 又会在发现计数滞后时与行内“已完成”矛盾（如子代理刚结束的瞬间）。
  const listStatus = publishedFixedChildren ? t('collaboration.panel.publishedRecords')
    : groups.length || syncIssue ? '' : discovery.loading ? t('collaboration.panel.discovering') : t('collaboration.panel.emptyListStatus')

  return <section className={`work-subagents${selected ? ' work-subagents--detail' : ''}`} aria-label={t('collaboration.panel.title')} onKeyDown={event => {
    if (!selected && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f' && searchRef.current) { event.preventDefault(); event.stopPropagation(); searchRef.current.focus() }
    // Popover handles Escape at document level. Let it close the information
    // surface before a later Escape navigates away from the agent detail.
    if (event.key === 'Escape' && event.currentTarget.querySelector(':is(.work-subagents__info-trigger, .work-subagents__attachment-trigger, .usage-meter__trigger)[aria-expanded="true"]')) return
    if (event.key === 'Escape' && selected && event.target instanceof HTMLElement && !event.target.closest('textarea')) { event.preventDefault(); backToList() }
  }}>
    <header className="work-subagents__header">
      {selected ? <>
        <button type="button" className="work-subagents__back" ref={backRef} onClick={backToList} aria-label={t('collaboration.panel.backAria')} title={t('collaboration.panel.backTitle')}><Icon name="chevron-right" size={18} /></button>
        <div className="work-subagents__heading"><h3 title={selected.label}>{selected.label}</h3><p>
          <span role="status" className={`work-subagents__status${fixedConversation ? '' : ` work-subagents__status--${selected.latest.state}`}`}>{fixedConversation ? t('collaboration.panel.conversationHistory') : toolStatusLabel(selected.latest)}</span>
          <span className="work-subagents__detail-duration">{selectedTiming?.durationText}</span>
          {selectedTiming?.timestamp ? <time className="work-subagents__detail-time" dateTime={selectedTiming.timestamp.dateTime} title={selectedTiming.timestamp.full}>{selectedTiming.timestamp.text}</time> : null}
        </p></div>
        {activeRun ? <button type="button" className="work-subagents__stop" aria-label={t('collaboration.panel.stopRound')} title={t('collaboration.panel.stopRound')} disabled={!ready || cancellingKey !== null || activeRun.status === 'cancelling'} onClick={() => void cancelRun(selected)}>{cancellingKey === selected.key || activeRun.status === 'cancelling' ? <Spinner size={14} /> : <Icon name="stop" size={14} />}</button> : null}
        {!activeRun && continuationRun?.continuation && ['cancelled', 'failed', 'interrupted'].includes(continuationRun.status) && onContinue ?
          <button type="button" className="work-subagents__stop" aria-label={t('collaboration.panel.resumeAria')} title={t('collaboration.panel.resumeTitle')} disabled={!ready || busy || fixedBusy || sendingKey !== null}
            onClick={() => void continueRun(selected, '', true)}>{sendingKey === selected.key ? <Spinner size={14} /> : <Icon name="play" size={14} />}</button> : null}
        {usage ? <UsageMeter key={`usage:${scope}:${selected.key}`} subagent {...usage} /> : null}
        <Popover key={`${scope}:${selected.key}`} align="end" width={280} label={t('collaboration.panel.agentInfo')} className="work-subagents__info" panelClassName="work-subagents__info-panel"
          trigger={({ open }) => <button type="button" className="work-subagents__info-trigger" aria-label={t('collaboration.panel.agentInfo')} aria-expanded={open} title={t('collaboration.panel.agentInfo')}><Icon name="info" size={16} /></button>}>
          <dl className="work-subagents__facts">
            {fixedConversation ? <div><dt>{t('collaboration.panel.factContentLabel')}</dt><dd>{t('collaboration.panel.factContentValue')}</dd></div> : null}
            {builtinAgentName(selected.latest.subagent?.continuation?.builtinRole) ? <div><dt>{t('collaboration.panel.factRoleLabel')}</dt><dd>{builtinAgentName(selected.latest.subagent?.continuation?.builtinRole)}</dd></div> : null}
            {selectedStats?.modelId ? <div><dt>{t('collaboration.panel.factModelLabel')}</dt><dd>{selectedStats.modelId}</dd></div> : null}
            <div><dt>{t('collaboration.panel.factRoundsLabel')}</dt><dd>{t('collaboration.panel.factRoundsValue', { count: selected.tools.length })}</dd></div>
            <div><dt>{t('collaboration.panel.factToolsLabel')}</dt><dd>{selectedStats?.activeToolCount ? t('collaboration.panel.factToolsValueActive', { count: selectedStats.toolCount, active: selectedStats.activeToolCount }) : t('collaboration.panel.factToolsValue', { count: selectedStats?.toolCount ?? 0 })}</dd></div>
            {formatSessionSubagentDuration(selectedStats?.durationMs) ? <div><dt>{t('collaboration.panel.factDurationLabel')}</dt><dd>{formatSessionSubagentDuration(selectedStats?.durationMs)}</dd></div> : null}
          </dl>
        </Popover>
      </> : <div className="work-subagents__heading"><h3>{t('collaboration.panel.title')} {groups.length ? <span className="work-subagents__count" title={t('collaboration.panel.loadedCountAria', { count: groups.length })} aria-label={t('collaboration.panel.loadedCountAria', { count: groups.length })}>{groups.length}</span> : null}</h3>{listStatus ? <p>{listStatus}</p> : null}</div>}
      {!publishedFixedChildren || selected && transcriptIdentity?.childSessionId ? <button type="button" className="work-subagents__refresh" disabled={!sessionId || !ready} onClick={refreshStatus} aria-label={selected ? t('collaboration.panel.refreshTranscriptAria') : t('collaboration.panel.refreshStatusAria')} title={selected ? t('collaboration.panel.refreshTranscriptTitle') : t('collaboration.panel.refreshStatusTitle')}><Icon name="refresh" size={16} /></button> : null}
    </header>
    {!selected && (groups.length >= 12 || memory.query) ? <div className="work-subagents__searchbar">
      <label className="work-subagents__search"><Icon name="search" size={14} /><input className="ui-input ui-input--compact" ref={searchRef} type="search" aria-label={t('collaboration.panel.searchLoaded')} placeholder={t('collaboration.panel.searchLoaded')} value={memory.query}
        onChange={event => searchGroups(event.currentTarget.value)} onKeyDown={event => { if (event.key === 'Escape' && memory.query) { event.preventDefault(); event.stopPropagation(); searchGroups('') } }} /></label>
      {memory.query.trim() ? <span className="work-subagents__search-count" role="status">{t('collaboration.panel.searchCount', { matched: filteredGroups.length, total: groups.length })}</span> : null}
    </div> : null}
    <IssueNotice compact issue={syncIssue} busy={discovery.loading} action={syncIssue?.recovery === 'read' ? {
      label: t('collaboration.panel.retry'), disabled: !sessionId || !ready || discovery.loading, onClick: async () => {
        if (sessionId) await refreshSubagentRuns(sessionId, { selectedRunId: selectedRunIdRef.current, force: true }).catch(() => {})
      }
    } : undefined} />
    {!selected && directoryFailure ? <IssueNotice compact issue={directoryFailure.issue} busy={directory.loading}
      onDismiss={() => setDirectoryFailure(null)} action={directoryFailure.issue.recovery === 'read' ? {
        label: t('collaboration.panel.reload'), disabled: !ready || directory.loading, onClick: () => readDirectory(directoryFailure.restart)
      } : undefined} /> : null}
    {selected ? <>
      {transcriptRun?.compaction && transcriptRun.compaction.phase !== 'succeeded' ? <p className="work-subagents__compaction" role="status" title={transcriptRun.compaction.phase === 'failed' ? transcriptRun.compaction.error : undefined}>
        {transcriptRun.compaction.phase === 'running' ? <Spinner size={12} /> : <Icon name="info" size={12} />}
        {transcriptRun.compaction.phase === 'running' ? t('collaboration.panel.compacting') : t('collaboration.panel.compactionIncomplete')}
      </p> : null}
      {transcriptIdentity?.childSessionId ? <SubagentTranscript source={source} parentSessionId={sessionId!} childSessionId={transcriptIdentity.childSessionId} runId={transcriptIdentity.runId} name={selected.label} memory={memory.transcripts.get(selected.key)!} active={panelActive} running={!fixedConversation && selected.active} lastSeq={transcriptRun?.lastSeq} status={transcriptRun?.status} refreshKey={refreshKey} statusNote={!fixedConversation ? transcriptRun?.error?.message : undefined} liveRun={!fixedConversation ? activeRun : undefined} onHistoryLoaded={() => { trimTranscriptWindows(); if (settings.showConversationUsage) redraw() }} /> : <div className="work-subagents__detail" ref={detailRef} onScroll={event => memory.detailTop.set(selected.key, event.currentTarget.scrollTop)} aria-label={t('collaboration.panel.workRecordAria', { name: selected.label })}>
        <p className="work-subagents__snapshot-note">{selected.latest.subagentRef || publishedFixedChildren ? t('collaboration.panel.publishedSnapshotNote') : t('collaboration.panel.pendingTranscriptNote')}</p>
        {[...roundWindow.items].reverse().map((tool, index) => <article className="work-subagents__round" key={tool.subagent?.runId || tool.id} data-run-id={tool.subagent?.runId}>
          <SubagentCard tool={tool} sessionId={sessionId!} defaultOpen={index === roundWindow.items.length - 1} visible={panelActive} onPublishedLoaded={rememberFixedDetail} round={{ number: selected.tools.length - roundWindow.end + index + 1, createdAt: tool.subagent?.createdAt }} />
        </article>)}
        {selected.tools.length > 64 ? <div className="work-subagents__pagination"><span>{t('collaboration.panel.roundPagination', { start: roundWindow.start + 1, end: roundWindow.end, total: selected.tools.length })}</span>
          {roundWindow.start > 0 ? <button type="button" className="btn btn--sm" onClick={() => setRoundCount(count => Math.max(64, count - 64))}>{t('collaboration.panel.newerRounds')}</button> : null}
          {roundWindow.end < selected.tools.length ? <button type="button" className="btn btn--sm" onClick={() => setRoundCount(count => count + 64)}>{t('collaboration.panel.olderRounds')}</button> : null}</div> : null}
      </div>}
      {activeRun && !selected.latest.subagentRef || continuationRun?.continuation && onContinue ? <div className="work-subagents__followup">
        <form id={`${followupId}-form`} className="work-subagents__composer" onSubmit={event => { event.preventDefault(); void submitFollowup(selected) }}>
        <span id={`${followupId}-label`} className="work-subagents__input-label">{selected.active ? t('collaboration.panel.followupLabelActive', { name: selected.label }) : t('collaboration.panel.followupLabelContinue', { name: selected.label })}</span>
        <div className="work-subagents__composer-editor ui-input-shell ui-input-shell--multiline">
        <SubagentFollowupInput className="ui-input-field" id={`${followupId}-input`} value={selectedDraft} readOnly={false} onChange={value => { memory.drafts.set(selected.key, value); memory.errors.delete(selected.key); redraw() }} placeholder={selected.active ? t('collaboration.panel.placeholderActive') : isSubagentNeedsUser(selected.latest.subagent) ? t('collaboration.panel.placeholderNeedsUser') : isSubagentWaitingForRoot(selected.latest.subagent) ? t('collaboration.panel.placeholderWaitingRoot') : t('collaboration.panel.placeholderContinue')} labelledBy={`${followupId}-label`} describedBy={`${followupId}-hint${memory.errors.has(selected.key) ? ` ${followupId}-error` : ''}`}
          onDismiss={() => backRef.current?.focus()} onSubmit={() => void submitFollowup(selected)} />
        <div className="work-subagents__composer-actions">
          {availableAttachments.length ? <Popover align="start" width={280} label={t('collaboration.panel.attachReference')} panelClassName="work-subagents__attachment-menu"
            trigger={({ open }) => <button type="button" className="work-subagents__attachment-trigger" aria-label={t('collaboration.panel.attachReference')} title={t('collaboration.panel.attachReference')} aria-expanded={open} disabled={steerBusy || sendingKey !== null}><Icon name="paperclip" size={15} />{referencedFiles(selected.key).length ? <span>{referencedFiles(selected.key).length}</span> : null}</button>}>
            <div role="group" aria-label={t('collaboration.panel.availableAttachmentsAria')}>{availableAttachments.map(file => <label key={file.path}><input type="checkbox" checked={memory.attachments.get(selected.key)?.has(file.path) ?? false} disabled={steerBusy || sendingKey !== null}
              onChange={event => { const next = new Set(memory.attachments.get(selected.key)); if (event.target.checked) next.add(file.path); else next.delete(file.path); memory.attachments.set(selected.key, next); redraw() }} /><FileGlyph name={file.name} size={16} /><span title={file.path}>{file.name}</span></label>)}</div>
          </Popover> : null}
          <button type="submit" aria-label={selected.active ? t('collaboration.panel.sendFollowupAria') : t('collaboration.panel.sendContinueAria')} title="Ctrl / ⌘ Enter" disabled={steerBusy || sendingKey !== null || !ready || !selectedDraft.trim() || (!selected.active && (busy || fixedBusy))}>{sendingKey === selected.key || steerBusy ? <Spinner size={14} /> : <Icon name="send" size={15} />}</button>
        </div>
        </div>
        {referencedFiles(selected.key).length ? <div className="work-subagents__attachment-chips">{referencedFiles(selected.key).map(file => <span key={file.path} title={file.path}><FileGlyph name={file.name} size={12} />{file.name}<button type="button" aria-label={t('collaboration.panel.removeAttachmentAria', { name: file.name })} disabled={steerBusy || sendingKey !== null} onClick={() => { const next = new Set(memory.attachments.get(selected.key)); next.delete(file.path); memory.attachments.set(selected.key, next); redraw() }}><Icon name="close" size={12} /></button></span>)}</div> : null}
        <p id={`${followupId}-hint`} className={`work-subagents__composer-hint${(selected.active ? !pendingSteers.length : !busy && !fixedBusy) ? " work-subagents__composer-hint--quiet" : ""}`}>{pendingSteers.length ? t('collaboration.panel.hintQueued') : selected.active ? t('collaboration.panel.hintActive') : fixedBusy ? t('collaboration.panel.hintFixedBusy') : busy ? t('collaboration.panel.hintMainBusy') : t('collaboration.panel.hintContinue')}</p>
        </form>
        {selectedMemoryError ? <div id={`${followupId}-error`} className="work-subagents__error" role="alert"><span>{selectedMemoryError}</span><DismissButton onDismiss={() => { memory.errors.delete(selected.key); redraw() }} /></div> : null}
      </div> : selectedMemoryError ? <div className="work-subagents__error" role="alert"><span>{selectedMemoryError}</span><DismissButton onDismiss={() => { memory.errors.delete(selected.key); redraw() }} /></div> : null}
      <IssueNotice compact issue={actionIssue} onDismiss={() => setActionFailure(null)}
        action={actionIssue?.recovery === 'read' || actionIssue?.recovery === 'reconcile'
          ? { label: t('collaboration.panel.refreshStatusTitle'), disabled: !ready || discovery.loading, onClick: refreshStatus } : undefined} />
    </> : <div className="work-subagents__list" ref={listRef} onScroll={event => { memory.listTop = event.currentTarget.scrollTop }}>
      {groups.length ? <>
        {visibleAwaitingRoot.length ? <section className="work-subagents__group" aria-label={t('collaboration.panel.groupWaitingRootAria')}><h4>{t('collaboration.panel.groupWaitingRoot')} <span>{awaitingRoot.length}</span></h4><VirtualList items={visibleAwaitingRoot} itemKey={group => group.key} itemHeight={64} threshold={30} scrollParentSelector=".work-subagents__list" renderItem={renderRow} /></section> : null}
        {visibleAwaitingAnswer.length ? <section className="work-subagents__group" aria-label={t('collaboration.panel.groupWaitingAnswerAria')}><h4>{t('collaboration.panel.groupWaitingAnswer')} <span>{awaitingAnswer.length}</span></h4><VirtualList items={visibleAwaitingAnswer} itemKey={group => group.key} itemHeight={64} threshold={30} scrollParentSelector=".work-subagents__list" renderItem={renderRow} /></section> : null}
        {visibleRunning.length ? <section className="work-subagents__group" aria-label={t('collaboration.panel.groupRunningAria')}><h4>{t('collaboration.panel.groupRunning')} <span>{filteredRunning.length}</span></h4><VirtualList items={visibleRunning} itemKey={group => group.key} itemHeight={64} threshold={30} scrollParentSelector=".work-subagents__list" renderItem={renderRow} /></section> : null}
        {visibleCompleted.length ? <section className="work-subagents__group" aria-label={t('collaboration.panel.groupCompletedAria')}><h4>{publishedFixedChildren ? t('collaboration.panel.publishedRecords') : t('collaboration.panel.groupCompleted')} <span>{completed.length}</span></h4><VirtualList items={visibleCompleted} itemKey={group => group.key} itemHeight={64} threshold={30} scrollParentSelector=".work-subagents__list" renderItem={renderRow} /></section> : null}
        {!filteredGroups.length ? <p className="work-subagents__search-empty">{t('collaboration.panel.searchEmpty')}</p> : null}
      </> : syncIssue ? null : <div className="work-subagents__empty"><Icon name="users" size={28} /><h4>{t('collaboration.panel.emptyTitle')}</h4><p>{t('collaboration.panel.emptyDescription')}</p></div>}
      {filteredGroups.length > 64 ? <div className="work-subagents__pagination"><span>{memory.query.trim() ? t('collaboration.panel.pageRangeFiltered', { start: groupWindow.start + 1, end: groupWindow.end, total: filteredGroups.length }) : t('collaboration.panel.pageRange', { start: groupWindow.start + 1, end: groupWindow.end, total: filteredGroups.length })}</span>
        {groupWindow.start > 0 ? <button type="button" className="btn btn--sm" onClick={() => setVisibleCount(count => Math.max(64, count - 64))}>{t('collaboration.panel.prevPage')}</button> : null}
        {groupWindow.end < filteredGroups.length ? <button type="button" className="btn btn--sm" onClick={() => setVisibleCount(count => count + 64)}>{t('collaboration.panel.nextPage')}</button> : null}</div> : null}
      {!publishedFixedChildren && directory.directory ? <div className="work-subagents__pagination" aria-busy={directory.loading}>
        <p>{directory.directory.schemaVersion === 1 ? t('collaboration.panel.dirLegacy') : directory.directory.partial
          ? t('collaboration.panel.dirPartial') : t('collaboration.panel.dirComplete')}</p>
        <div>
          {directory.directory.hasMore ? <button type="button" disabled={!ready || directory.loading} onClick={() => void readDirectory(false)}>{directory.loadingMore ? <><Spinner size={14} />{t('collaboration.panel.loadingMore')}</> : t('collaboration.panel.loadMore')}</button> : null}
          {directory.directory.schemaVersion === 2 && (directory.directory.pages.length > 1 || directory.directory.budgetTrimmed || directory.directory.recentCursors.length > 0)
            ? <button type="button" disabled={!ready || directory.loading} onClick={() => void readDirectory(true)}>{t('collaboration.panel.firstPage')}</button> : null}
        </div>
      </div> : null}
    </div>}
  </section>
}
