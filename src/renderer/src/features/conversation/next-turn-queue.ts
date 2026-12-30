import { useCallback, useEffect, useRef, useState } from 'react'
import { t } from '@renderer/core/i18n'
import type { SessionQueueAction, SessionQueueDraft, SessionQueueRead } from '@shared/session-next-turn-api'
import type { NextTurnQueueEntry, NextTurnQueueState, QueueContinuationTarget } from '@shared/next-turn-queue'
import { assertQueueState, sameQueueScope } from '@shared/next-turn-queue-state'
import { assertEngineSource, getEngineSource, getExpectedEngine } from '@renderer/core/engine/source'
import type { Mention } from './shared/mention-context'
import { mentionToken } from './shared/mention-context'
import { rootFollowupMessage } from './shared/root-followup'
import type { ChatAttachment } from '@renderer/core/engine/useChat'
import type { ComposerMediaSelections } from '@renderer/core/engine/image-delegate'

const MAX_FOLLOWUP_MESSAGE_BYTES = 32 * 1024
import type { RootRun } from '@shared/root-run'
import { resolveCatalogModel, type ModelCatalog } from '@renderer/core/engine/model-selection'
import { requestedThinkingMode } from './shared/session-request-config'

export interface QueuedRootFollowupContext {
  run?: Pick<RootRun, 'modelId' | 'actualModelId' | 'requestConfig' | 'boundAgentId'> & { agentId?: string | null }
  catalog?: ModelCatalog
  thinkingMode?: boolean | string
  memoryScope?: 'off' | 'session' | 'global'
  /** Undefined means the capability is still being probed; only false blocks attachments. */
  attachmentsSupported?: boolean
}

export function queuedChatAttachments(entry: NextTurnQueueEntry): ChatAttachment[] {
  return entry.envelope.attachments.map(file => ({
    path: file.path, name: file.name, type: file.mime, size: file.bytes,
    ...(file.attachmentId ? { attachmentId: file.attachmentId } : {}),
    ...(file.referenceLabel ? { referenceLabel: file.referenceLabel } : {}),
    ...(file.sourceImage ? { sourceImage: file.sourceImage } : {}),
    ...(file.sourceAttachment ? { sourceAttachment: file.sourceAttachment } : {})
  }))
}

function activeAgent(run: QueuedRootFollowupContext['run']): string | null {
  return run?.boundAgentId === undefined ? (run?.requestConfig?.agentId ?? run?.agentId) || null : run.boundAgentId
}

/** A follow-up is text for an existing run, not a new /chat with a different tool set. */
export function followupSelectionLimitation(
  run: QueuedRootFollowupContext['run'], agentId?: string, selections?: ComposerMediaSelections
): string {
  if (agentId !== undefined && (agentId || null) !== activeAgent(run)) return t('conversation.core.queue.agentNextTurn')
  if (selections) {
    const refs = { image: 'imageGenerationModelRef', video: 'videoGenerationModelRef',
      'audio-tts': 'audioTtsModelRef', 'audio-music': 'audioMusicModelRef' } as const
    for (const slot of Object.keys(refs) as (keyof typeof refs)[]) {
      const selected = selections[slot], current = run?.requestConfig?.[refs[slot]]
      if (selected?.kind === 'explicit' && selected.connectionId !== current || selected?.kind === 'off' && current) {
        return t('conversation.core.queue.mediaNextTurn')
      }
    }
  }
  return ''
}

/** Queue-only settings cannot be silently carried into the active root. */
export function queuedRootFollowupLimitation(entry: NextTurnQueueEntry, context: QueuedRootFollowupContext = {}): string {
  if (entry.phase !== 'pending') return t('conversation.core.queue.alreadySending')
  if (entry.envelope.directMedia) return t('conversation.core.queue.directMediaOnlyNextTurn')
  const envelope = entry.envelope, run = context.run, config = run?.requestConfig
  if (!envelope.draft.text.trim()) return t('conversation.core.queue.emptyBody')
  if (envelope.imageEditBase) return t('conversation.core.queue.imageEditBaseNextTurn')
  if (envelope.mediaTurnOverrides) return t('composer.media.paramsOnlyNewTurn')
  const change = followupSelectionLimitation(run, envelope.agent.requestedAgentId ?? undefined)
  if (change) return change
  if (envelope.imageDelegation?.selection === 'explicit' && !envelope.imageGenerationModelRef) return t('conversation.core.queue.mediaNextTurn')
  if (envelope.attachments.length) {
    if (context.attachmentsSupported === false) return t('conversation.core.queue.attachmentsUnsupportedEngine')
    // Remote queue receipts carry an upload token, not a workspace-relative path
    // the controller can ask the engine to re-read.
    if (envelope.attachments.some(file => file.kind === 'remote-session')) return t('conversation.core.queue.remoteAttachmentsNextTurn')
  }
  if (envelope.agent.collaborators.length || envelope.draft.mentions.some(item => item.source === 'agent') ||
    envelope.agent.primaryAgentId !== activeAgent(run)) return t('conversation.core.queue.collaboratorNextTurn')
  const sameIds = (left: readonly string[] | undefined, right: readonly string[] | undefined): boolean =>
    JSON.stringify([...(left ?? [])].sort()) === JSON.stringify([...(right ?? [])].sort())
  const resourceChanged = (['skills', 'mcpServers', 'knowledgeBases', 'toolkits'] as const).some(key => {
    const selection = envelope.resources[key], current = config?.[key]
    return selection ? selection.kind === 'inherit' ? current !== undefined
      : selection.kind === 'none' ? current !== undefined && current.length > 0
      : current === undefined || !sameIds(selection.ids, current) : false
  })
  if (envelope.draft.mentions.some(item => ['toolkit', 'skill', 'mcp', 'kb'].includes(item.source)) || resourceChanged) return t('conversation.core.queue.resourcesNextTurn')
  const queuedModel = envelope.model.kind === 'explicit' ? envelope.model.modelId : envelope.model.observedModelId
  if (queuedModel !== undefined) {
    const resolved = context.catalog ? resolveCatalogModel(context.catalog, queuedModel).model : undefined
    const runningModel = run?.actualModelId ?? run?.modelId
    if ((resolved?.modelId ?? queuedModel) !== runningModel) return t('conversation.core.queue.modelOverrideNextTurn')
  }
  for (const key of ['subagentModel', 'utilityModel', 'imageGenerationModelRef', 'videoGenerationModelRef', 'audioTtsModelRef', 'audioTranscriptionModelRef', 'audioMusicModelRef'] as const) {
    if (envelope[key] !== config?.[key]) return t('conversation.core.queue.modelOverrideNextTurn')
  }
  const thinking = envelope.thinking.kind === 'inherit' ? undefined : envelope.thinking.kind === 'effort' ? envelope.thinking.effort : envelope.thinking.kind === 'off' ? false : true
  const currentThinking = config?.thinkingMode ?? (
    typeof context.thinkingMode === 'boolean'
      ? context.thinkingMode
      : context.thinkingMode !== undefined
        ? requestedThinkingMode(context.thinkingMode)
        : undefined
  )
  if (thinking !== currentThinking) return t('conversation.core.queue.thinkingOverrideNextTurn')
  if (envelope.memory.kind === 'override' && envelope.memory.scope !== (config?.memoryScope ?? context.memoryScope)) return t('conversation.core.queue.memoryOverrideNextTurn')
  let message: string
  try { message = rootFollowupMessage(envelope.draft.text, envelope.draft.mentions, queuedChatAttachments(entry), false, context.attachmentsSupported) }
  catch (cause) { return cause instanceof Error ? cause.message : t('conversation.core.queue.cannotSendImmediately') }
  return new TextEncoder().encode(message).byteLength <= MAX_FOLLOWUP_MESSAGE_BYTES ? '' : t('conversation.core.queue.bodyTooLong')
}

/** Authored chips retain exact offsets; a pasted @ label never creates a collaborator. */
export function queuedDraft(text: string, mentions: readonly Mention[], revision: number): SessionQueueDraft['draft'] {
  let cursor = 0
  const captured = mentions.map(mention => {
    const token = mentionToken(mention), offset = mention.textOffset
    const textOffset = offset === undefined ? text.indexOf(token, cursor) : offset
    if (textOffset < cursor || textOffset < 0 || text.slice(textOffset, textOffset + token.length) !== token) throw new Error(t('conversation.core.queue.mentionOffsetChanged'))
    cursor = textOffset + token.length
    return { ...mention, textOffset }
  })
  return { text, mentions: captured, revision }
}

export function queuedDraftPreview({ text, mentions }: SessionQueueDraft['draft']): string {
  const parts: string[] = []
  let cursor = 0
  for (const mention of mentions) {
    const start = mention.textOffset
    if (start === undefined || !Number.isInteger(start) || start < cursor || !mention.displayText) continue
    const token = mentionToken(mention)
    if (!token || !text.startsWith(token, start)) continue
    parts.push(text.slice(cursor, start), mention.displayText)
    cursor = start + token.length
  }
  parts.push(text.slice(cursor))
  return parts.join('')
}

export function useSessionNextTurnQueue(taskId: string | null, source: number, ready: boolean) {
  const [read, setRead] = useState<SessionQueueRead | null>(null), [error, setError] = useState<string | null>(null), [saving, setSaving] = useState(false)
  const readOwner = useRef<{ taskId: string; source: number } | null>(null)
  const generation = useRef(0), currentScope = useRef({ taskId, source }), busy = useRef(false), revision = useRef(-1)
  currentScope.current = { taskId, source }
  const invoke = useCallback(async (action: SessionQueueAction): Promise<SessionQueueRead> => {
    if (!taskId) throw new Error(t('conversation.core.queue.startTaskFirst'))
    assertEngineSource(source)
    const response = await window.aether.workQueue.invoke({ taskId, expectedEngine: getExpectedEngine(), action })
    assertEngineSource(source)
    // Build the Error in this realm so CAS/validation retry cleanup retains the exact code.
    if (!response.ok) throw Object.assign(new Error(response.message), { code: response.code })
    const result = response.value
    if (currentScope.current.taskId !== taskId || currentScope.current.source !== source) throw new Error(t('conversation.core.queue.taskSwitchedSaved'))
    assertQueueState(result.state, result.state.scope)
    if (result.state.scope.taskId !== taskId) throw new Error(t('conversation.core.queue.receiptWrongTask'))
    if (result.state.revision >= revision.current) { revision.current = result.state.revision; readOwner.current = { taskId, source }; setRead(result); setError(null) }
    return result
  }, [source, taskId])
  const refresh = useCallback(async () => { try { await invoke({ kind: 'read' }) } catch (cause) {
    if (currentScope.current.taskId === taskId && currentScope.current.source === source) setError(cause instanceof Error ? cause.message : t('conversation.core.queue.readFailed'))
  } }, [invoke, source, taskId])
  useEffect(() => {
    generation.current++; revision.current = -1; readOwner.current = null; setRead(null); setError(null); busy.current = false; setSaving(false)
    if (!ready || !taskId) return
    const epoch = generation.current
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    let retries = 0
    const loadWithRetry = async () => {
      try {
        await invoke({ kind: 'read' })
      } catch (cause) {
        if (epoch !== generation.current || currentScope.current.taskId !== taskId || currentScope.current.source !== source) return
        setError(cause instanceof Error ? cause.message : t('conversation.core.queue.readFailed'))
        if (retries < 3) {
          retries++
          retryTimer = setTimeout(() => { void loadWithRetry() }, 1500)
        }
      }
    }
    void loadWithRetry()
    const unsubscribe = window.aether.workQueue.onChanged(event => {
      if (epoch !== generation.current || event.scope.taskId !== taskId || source !== getEngineSource()) return
      const expected = getExpectedEngine(), endpoint = expected.mode === 'embedded' ? '' : expected.baseUrl.replace(/\/+$/, '')
      if (event.scope.source.mode !== expected.mode || event.scope.source.endpoint !== endpoint || event.scope.source.accountId !== (expected.accountId ?? null)) return
      void refresh()
    })
    return () => {
      if (retryTimer) clearTimeout(retryTimer)
      unsubscribe()
    }
  }, [source, taskId, ready, refresh])
  const commit = useCallback(async (action: SessionQueueAction | (() => Promise<SessionQueueRead>)) => {
    if (busy.current) throw new Error(t('conversation.core.queue.savingBusy'))
    const epoch = generation.current
    busy.current = true; setSaving(true)
    try { return await (typeof action === 'function' ? action() : invoke(action)) } catch (cause) {
      if (epoch === generation.current) setError(cause instanceof Error ? cause.message : t('conversation.core.queue.saveFailedDraftKept'))
      throw cause
    } finally { if (epoch === generation.current) { busy.current = false; setSaving(false) } }
  }, [invoke])
  const attempt = useRef<{ taskId: string; source: number; scope: NextTurnQueueState['scope']; id: string; operationId: string; expectedRevision: number; submission: SessionQueueDraft } | null>(null)
  const enqueue = async (submission: SessionQueueDraft) => {
    if (!taskId || !read) throw new Error(error || t('conversation.core.queue.notReadyDraftKept'))
    const previous = attempt.current
    if (previous && previous.taskId === taskId && previous.source === source && JSON.stringify(previous.submission) !== JSON.stringify(submission))
      throw new Error(t('conversation.core.queue.unconfirmedPreviousEnqueue'))
    const pending = previous && previous.taskId === taskId && previous.source === source ? previous : {
      taskId, source, scope: structuredClone(read.state.scope), id: crypto.randomUUID(), operationId: crypto.randomUUID(), expectedRevision: read.state.revision, submission: structuredClone(submission)
    }
    attempt.current = pending
    const epoch = generation.current
    try {
      const result = await commit(async () => {
        for (let rebases = 0; ; rebases++) {
          try {
            return await invoke({ kind: 'enqueue', expectedRevision: pending.expectedRevision, operationId: pending.operationId, id: pending.id, submission: pending.submission })
          } catch (cause) {
            // A typed CAS proves no commit happened. Appending the same draft may
            // follow background terminal transitions; edits/reorders cannot rebase.
            // Unknown responses retain the exact revision and identity for replay.
            if (!cause || typeof cause !== 'object' || !('code' in cause) || cause.code !== 'CAS') throw cause
            if (rebases >= 2) throw Object.assign(new Error(t('conversation.core.queue.updatedRetry')), { code: 'CAS' })
            const latest = await invoke({ kind: 'read' })
            if (epoch !== generation.current || currentScope.current.taskId !== taskId || currentScope.current.source !== source)
              throw new Error(t('conversation.core.queue.taskSwitchedDraftKept'))
            if (!sameQueueScope(pending.scope, latest.state.scope)) throw new Error(t('conversation.core.queue.scopeChangedDraftKept'))
            pending.expectedRevision = latest.state.revision
          }
        }
      })
      if (attempt.current === pending) attempt.current = null
      return result
    } catch (cause) {
      if (cause && typeof cause === 'object' && 'code' in cause && ['INVALID', 'CAS', 'CAPACITY', 'CONFLICT', 'SCOPE'].includes(String(cause.code))) {
        if (attempt.current === pending) attempt.current = null
        await refresh()
        // Refresh the CAS baseline without silently dismissing the failed draft's feedback.
        if (currentScope.current.taskId === taskId && currentScope.current.source === source)
          setError(cause instanceof Error ? cause.message : t('conversation.core.queue.saveFailedDraftKept'))
      }
      throw cause
    }
  }
  const mutate = (operation: Extract<SessionQueueAction, { kind: 'mutate' }>['operation']) => {
    if (!read) return Promise.reject(new Error(t('conversation.core.queue.notReady')))
    return commit({ kind: 'mutate', expectedRevision: read.state.revision, operationId: crypto.randomUUID(), operation })
  }
  const editDraft = (id: string, entryRevision: number, draft: SessionQueueDraft['draft']) => {
    if (!read) return Promise.reject(new Error(t('conversation.core.queue.notReady')))
    return commit({ kind: 'edit-draft', expectedRevision: read.state.revision, operationId: crypto.randomUUID(), id, entryRevision, draft })
  }
  const restart = useCallback((target: QueueContinuationTarget) => commit({ kind: 'restart', target }), [commit])
  const assertIdle = useCallback(async (): Promise<void> => {
    if (busy.current || attempt.current) throw new Error(t('conversation.core.queue.busyBeforeWorkspaceSwitch'))
    await assertSessionNextTurnQueueIdle(taskId, source)
    if (busy.current || attempt.current) throw new Error(t('conversation.core.queue.busyBeforeWorkspaceSwitch'))
  }, [taskId, source])
  const currentRead = readOwner.current?.taskId === taskId && readOwner.current.source === source ? read : null
  return { state: currentRead?.state ?? null, error: error ?? currentRead?.dispatchError ?? null, reconcileState: currentRead?.reconcileState ?? null, saving, ready: Boolean(currentRead), assertIdle, enqueue, mutate, editDraft,
    restart,
    reconcile: (retryIfAbsent = false) => commit({ kind: 'reconcile', retryIfAbsent }), refresh,
    pendingCount: currentRead?.state.entries.filter(entry => entry.phase === 'pending' && !entry.envelope.recovery).length ?? 0 }
}
/** Reads any session's queue, not just the currently rendered conversation. */
export async function readSessionNextTurnQueue(taskId: string, source: number): Promise<NextTurnQueueState> {
  assertEngineSource(source)
  const response = await window.aether.workQueue.invoke({ taskId, expectedEngine: getExpectedEngine(), action: { kind: 'read' } })
  assertEngineSource(source)
  if (!response.ok) throw new Error(response.message || t('conversation.core.queue.readNextTurnFailed'))
  assertQueueState(response.value.state, response.value.state.scope)
  if (response.value.state.scope.taskId !== taskId) throw new Error(t('conversation.core.queue.receiptWrongTask'))
  return response.value.state
}

/** Reads any session's queue, not just the currently rendered conversation. */
export async function assertSessionNextTurnQueueIdle(taskId: string | null, source: number): Promise<void> {
  if (!taskId) return
  if ((await readSessionNextTurnQueue(taskId, source)).entries.some(entry => entry.phase !== 'terminal')) {
    throw new Error(t('conversation.core.queue.pendingBeforeWorkspaceSwitch'))
  }
}

export type NextTurnQueue = ReturnType<typeof useSessionNextTurnQueue>
/** Entries that still own a turn, including accepted rows that have handed off to the conversation. */
export function activeQueueEntries(state: NextTurnQueueState | null) { return state?.entries.filter(entry => entry.phase !== 'terminal' && !entry.envelope.recovery) ?? [] }
/** Tray rows only; an accepted message already owns its turn in the conversation and leaves no duplicate row. */
export function visibleQueueEntries(state: NextTurnQueueState | null) { return state?.entries.filter(entry => entry.phase !== 'terminal' && entry.phase !== 'accepted' && (!entry.envelope.recovery || entry.phase === 'admission-unknown')) ?? [] }
