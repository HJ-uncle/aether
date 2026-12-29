import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { MotionPresence } from '@renderer/ui/MotionPresence'
import { IconButton } from '@renderer/ui/ui-primitives'
import { Icon } from '@renderer/ui/icons'
import { useDismissedValue } from '@renderer/ui/InlineNotice'
import { presentClientIssue } from '@renderer/core/errors/client-issue'
import { IssueNotice } from '@renderer/ui/IssueNotice'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { getEngineSource, getEngineStorageKey } from '@renderer/core/engine/source'
import { toast } from '@renderer/core/toast'
import { mergePendingEntries } from '@shared/next-turn-merge'
import { sameQueueScope } from '@shared/next-turn-queue-state'
import { ComposerInput } from './shared/InputComposer'
import type { MentionInputHandle } from './shared/MentionInput'
import type { Mention } from './shared/mention-context'
import type { NextTurnQueueEntry } from '@shared/next-turn-queue'
import { queuedChatAttachments, queuedDraft, queuedDraftPreview, queuedRootFollowupLimitation, visibleQueueEntries, type NextTurnQueue } from './next-turn-queue'
import { rootFollowupMessage } from './shared/root-followup'
import type { useRootFollowup } from './shared/RootFollowup'
import { addStashedDraft, removeStashedDraft } from './shared/draft-stash'
import './next-turn-queue.css'

export function NextTurnQueuePanel({ queue, scopeKey, draftSource, rootFollowup }: { queue: NextTurnQueue; scopeKey: string; draftSource?: string; rootFollowup: ReturnType<typeof useRootFollowup> & { active: boolean } & Parameters<typeof queuedRootFollowupLimitation>[1] }): JSX.Element | null {
  const t = useT()
  const [expanded, setExpanded] = useState(false), [editing, setEditing] = useState<string | null>(null), [confirmingRemove, setConfirmingRemove] = useState<string | null>(null), [text, setText] = useState(''), [mentions, setMentions] = useState<Mention[]>([])
  const [error, setError] = useState<ReturnType<typeof presentClientIssue> | null>(null)
  const editor = useRef<MentionInputHandle>(null), errorRef = useRef<HTMLDivElement>(null), editTrigger = useRef<HTMLButtonElement | null>(null), confirmRemoveRef = useRef<HTMLButtonElement | null>(null)
  const queueErrorNotice = useDismissedValue(queue.error || null, scopeKey)
  const mutationIssue = (cause: unknown, message?: string) => {
    const issue = presentClientIssue(cause, { operation: 'session-queue', intent: 'mutation', hasContent: Boolean(queue.state?.entries.length) })
    return message ? { ...issue, message } : issue
  }
  const visibleError = error ?? (queueErrorNotice.value ? presentClientIssue(queueErrorNotice.value, {
    operation: 'session-queue', intent: queue.ready ? 'mutation' : 'background-read', hasContent: Boolean(queue.state?.entries.length)
  }) : null)
  const modeName = useId()
  const sendMode = queue.state?.sendMode ?? 'merge'
  const { entries, pending, canMerge } = useMemo(() => {
    const entries = visibleQueueEntries(queue.state)
    const pending = entries.filter(entry => entry.phase === 'pending')
    const canMerge = sendMode === 'merge' && pending.length > 1 && Boolean(mergePendingEntries(pending))
    return { entries, pending, canMerge }
  }, [queue.state, sendMode])
  const paused = Boolean(queue.state?.paused || queue.state?.recoveryBarrier)
  const rawPauseReason = queue.state?.pauseReason?.trim() || ''
  const userPauseReason = t('conversation.core.nextTurnQueue.userPauseReason')
  const isUserPauseReason = rawPauseReason === userPauseReason || rawPauseReason === '用户暂停待发队列'
  const pauseReason = rawPauseReason === 'Admission response is not an object'
    ? t('conversation.core.nextTurnQueue.pauseInvalidAdmission')
    : rawPauseReason === 'Unconfirmed admission requires reconciliation'
      ? t('conversation.core.nextTurnQueue.pauseUnconfirmedAdmission')
      : isUserPauseReason
        ? userPauseReason
        : rawPauseReason
  const autoPausedAfterInterrupt = Boolean(
    paused &&
    !queue.state?.recoveryBarrier &&
    rawPauseReason &&
    !isUserPauseReason
  )
  const current = entries.find(entry => entry.id === editing)
  const source = getEngineSource()
  const confirmationScope = useRef<{ current: boolean } | null>(null)
  const autoExpandedEntryId = useRef<string | null>(null)
  const latestQueue = useRef(queue), latestRootFollowup = useRef(rootFollowup)
  latestQueue.current = queue
  latestRootFollowup.current = rootFollowup
  useLayoutEffect(() => {
    const scope = { current: true }
    confirmationScope.current = scope
    return () => { scope.current = false }
  }, [scopeKey, source])
  useEffect(() => { setEditing(null); setConfirmingRemove(null); setError(null); setExpanded(false); autoExpandedEntryId.current = null }, [scopeKey])
  useEffect(() => {
    const reconcile = queue.reconcileState
    if (reconcile?.status === 'exhausted' && autoExpandedEntryId.current !== reconcile.entryId) {
      autoExpandedEntryId.current = reconcile.entryId
      setExpanded(true)
    } else if (!reconcile) {
      autoExpandedEntryId.current = null
    }
  }, [queue.reconcileState])
  useEffect(() => { if (current && current.phase === 'pending') editor.current?.focus() }, [editing])
  useEffect(() => {
    if (!confirmingRemove) return
    const frameId = requestAnimationFrame(() => confirmRemoveRef.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frameId)
  }, [confirmingRemove])
  const run = async (operation: () => Promise<unknown>) => { try { setError(null); await operation() } catch (cause) {
    setError(mutationIssue(cause)); requestAnimationFrame(() => errorRef.current?.focus())
  } }
  const closeEditor = () => {
    const trigger = editTrigger.current
    setEditing(null)
    requestAnimationFrame(() => {
      if (!trigger?.isConnected) return
      // Removing a focused editor must not leave keyboard users on the document body.
      trigger.focus({ preventScroll: true })
      const details = trigger.closest<HTMLElement>('.work-next-turn__details'), row = trigger.closest<HTMLElement>('.work-next-turn__row')
      if (!details || !row) return
      const viewport = details.getBoundingClientRect(), bounds = row.getBoundingClientRect()
      // Leave a CSS pixel of breathing room because fractional DPR rounds scroll offsets.
      if (bounds.top < viewport.top + 1) details.scrollTop = Math.max(0, Math.floor(details.scrollTop + bounds.top - viewport.top - 1))
      else if (bounds.bottom > viewport.bottom - 1) details.scrollTop = Math.ceil(details.scrollTop + bounds.bottom - viewport.bottom + 1)
    })
  }
  const save = () => { if (!current || current.phase !== 'pending') return
    void run(async () => { await queue.editDraft(current.id, current.revision, queuedDraft(text, mentions, current.envelope.draft.revision + 1)); closeEditor() }) }
  const moveToDraft = (entry: NextTurnQueueEntry & { phase: 'pending' }) => {
    if (entry.envelope.recovery || queue.saving || rootFollowup.busy) return
    const taskId = queue.state?.scope.taskId
    if (!taskId) return
    const storageSource = draftSource ?? getEngineStorageKey()
    void run(async () => {
      // Save draft first; roll it back if removing the queue entry fails (e.g. dispatch started).
      const saved = addStashedDraft(storageSource, taskId, {
        text: entry.envelope.draft.text,
        mentions: entry.envelope.draft.mentions.map(item => ({ ...item })),
        attachments: queuedChatAttachments(entry),
        ...(entry.envelope.imageEditBase !== undefined ? { imageEditBase: entry.envelope.imageEditBase } : {}),
        source: 'queue',
        fromQueueSnapshot: true
      })
      if (!saved) {
        setError(mutationIssue(null, t('conversation.core.nextTurnQueue.emptyCannotMoveToDraft')))
        return
      }
      try {
        await queue.mutate({ kind: 'remove', id: entry.id, entryRevision: entry.revision, at: Date.now() })
      } catch (cause) {
        removeStashedDraft(storageSource, taskId, saved.id)
        const issue = mutationIssue(cause)
        setError({ ...issue, message: t('conversation.core.nextTurnQueue.moveToDraftFailed', { message: issue.message }) })
        requestAnimationFrame(() => errorRef.current?.focus())
        return
      }
      toast.info(t('conversation.core.nextTurnQueue.movedToDraft'))
    })
  }
  const followup = (entry: NextTurnQueueEntry & { phase: 'pending' }) => {
    const limitation = queuedRootFollowupLimitation(entry, rootFollowup)
    if (limitation || queue.saving || rootFollowup.busy || !rootFollowup.active) return
    void run(async () => {
      // The queue row's cards are rebuilt from the receipt, so the controller body
      // must be derived from the same envelope rather than a parallel cache.
      const chatAttachments = queuedChatAttachments(entry)
      const message = rootFollowupMessage(entry.envelope.draft.text, entry.envelope.draft.mentions, chatAttachments, false, rootFollowup.attachmentsSupported)
      const scope = confirmationScope.current, queueScope = queue.state?.scope
      const result = await rootFollowup.submit(message, chatAttachments)
      if (result.outcome !== 'queued') {
        const issue = mutationIssue(result.error)
        setError({ ...issue, message: t('conversation.core.nextTurnQueue.followupFailed', { message: issue.message }) })
        requestAnimationFrame(() => errorRef.current?.focus())
        return
      }
      if (!scope?.current || source !== getEngineSource() || !queueScope ||
        !latestQueue.current.state || !sameQueueScope(queueScope, latestQueue.current.state.scope)) return
      const latest = latestQueue.current.state.entries.find(item => item.id === entry.id)
      if (!latest || latest.phase !== 'pending' || latest.revision !== entry.revision) return
      try {
        await latestQueue.current.mutate({ kind: 'remove', id: entry.id, entryRevision: entry.revision, at: Date.now() })
      } catch (cause) {
        // 已接纳，仅清理队列失败；不能提示重发。
        setError(mutationIssue(cause, t('conversation.core.nextTurnQueue.followupCleanupFailed')))
        requestAnimationFrame(() => errorRef.current?.focus())
      }
    })
  }
  const clearPending = async (): Promise<void> => {
    if (queue.saving || rootFollowup.busy || !queue.state || !pending.length) return
    const scope = confirmationScope.current, state = queue.state
    const currentScope = (): boolean => Boolean(scope?.current && source === getEngineSource() &&
      latestQueue.current.state && sameQueueScope(state.scope, latestQueue.current.state.scope))
    if (!await confirmDialog({ title: t('conversation.core.nextTurnQueue.clearDialogTitle'), body: t('conversation.core.nextTurnQueue.clearDialogBody', { count: pending.length }), confirmText: t('conversation.core.nextTurnQueue.clearConfirm'), danger: true }) || !currentScope()) return
    setError(null)
    try {
      // Keep the confirmed queue revision. Its existing CAS rejects any new
      // messages or edits that arrived while the confirmation was open.
      await queue.mutate({ kind: 'clear-pending', at: Date.now() })
    } catch (cause) {
      if (!currentScope()) return
      setError(mutationIssue(cause))
      requestAnimationFrame(() => { if (currentScope()) errorRef.current?.focus() })
    }
  }
  const discardUnknown = async (entry: Pick<NextTurnQueueEntry, 'id' | 'revision'>): Promise<void> => {
    if (queue.saving || rootFollowup.busy || !queue.state) return
    const scope = confirmationScope.current, state = queue.state
    const currentScope = (): boolean => Boolean(scope?.current && source === getEngineSource() &&
      latestQueue.current.state && sameQueueScope(state.scope, latestQueue.current.state.scope))
    if (!await confirmDialog({ title: t('conversation.core.nextTurnQueue.discardUnknownTitle'), body: t('conversation.core.nextTurnQueue.discardUnknownBody'), confirmText: t('conversation.core.nextTurnQueue.discardConfirm'), danger: true }) || !currentScope()) return
    setError(null)
    try {
      await queue.mutate({ kind: 'discard-unknown', id: entry.id, entryRevision: entry.revision, at: Date.now() })
    } catch (cause) {
      if (!currentScope()) return
      setError(mutationIssue(cause))
      requestAnimationFrame(() => { if (currentScope()) errorRef.current?.focus() })
    }
  }
  // Recovery feedback belongs beside its failed turn, not in a second queue card.
  // Empty queues stay hidden when only background reading fails.
  if (!entries.length && (!visibleError || (!error && !queue.ready) || queue.state?.entries.some(entry => entry.envelope.recovery))) return null
  const unknownEntry = entries.find(entry => entry.phase === 'admission-unknown')
  const unknown = Boolean(unknownEntry) || entries.some(entry => entry.phase === 'dispatching')
  const showPausedNotice = !unknown && paused && pending.length > 0 && (autoPausedAfterInterrupt || Boolean(pauseReason))
  const modeBusy = queue.saving || rootFollowup.busy || unknown
  const summary = pending.length < 2 ? t('conversation.core.nextTurnQueue.summaryPending', { count: pending.length })
    : canMerge ? t('conversation.core.nextTurnQueue.summaryMerge', { count: pending.length })
      : sendMode === 'serial' ? t('conversation.core.nextTurnQueue.summarySerial', { count: pending.length })
        : t('conversation.core.nextTurnQueue.summaryIncompatibleSerial', { count: pending.length })
  const exhausted = queue.reconcileState?.status === 'exhausted'
  const checkingAttempts = queue.reconcileState?.status === 'checking' ? queue.reconcileState.attempts : 0
  const maxAttempts = queue.reconcileState?.maxAttempts ?? 3
  const noticeText = exhausted
    ? t('conversation.core.nextTurnQueue.reconcileExhausted')
    : checkingAttempts > 0
      ? t('conversation.core.nextTurnQueue.reconcileChecking', { current: Math.min(checkingAttempts, maxAttempts), max: maxAttempts })
      : t('conversation.core.nextTurnQueue.reconcilePending')
  const firstEntry = entries[0], firstPreview = firstEntry ? (firstEntry.envelope.recovery ? t('conversation.core.nextTurnQueue.continueTaskPendingCheck') : queuedDraftPreview(firstEntry.envelope.draft)) : ''
  return <section className="work-next-turn" aria-label={t('conversation.core.nextTurnQueue.sectionAria')}>
    <div className="work-next-turn__header">
      <button type="button" className="work-next-turn__summary" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} />
        <strong>{t('conversation.core.nextTurnQueue.nextTurnLabel')}</strong><span aria-live="polite" aria-atomic="true">{summary}</span>
        <span className="work-next-turn__preview">{paused ? t('conversation.core.nextTurnQueue.paused') : firstPreview || t('conversation.core.nextTurnQueue.queueStatus')}</span>
      </button>
      {pending.length ? <div className="work-next-turn__mode" role="radiogroup" aria-label={t('conversation.core.nextTurnQueue.sendModeAria')}>
        {(['merge', 'serial'] as const).map(mode => <label key={mode}>
          <input type="radio" name={modeName} value={mode} checked={sendMode === mode} aria-disabled={modeBusy}
            onChange={() => {
              if (!modeBusy && mode !== sendMode) void run(() => queue.mutate({ kind: 'set-send-mode', mode }))
            }} />
          <span>{mode === 'merge' ? t('conversation.core.nextTurnQueue.modeMerge') : t('conversation.core.nextTurnQueue.modeSerial')}</span>
        </label>)}
      </div> : null}
      {entries.length && !showPausedNotice ? <button type="button" className="btn btn--sm" title={unknown ? t('conversation.core.nextTurnQueue.handleUnknownBeforeResume') : undefined} disabled={queue.saving || rootFollowup.busy || unknown} onClick={() => void run(() => queue.mutate(paused ? { kind: 'resume' } : { kind: 'pause', reason: userPauseReason }))}>{paused ? t('conversation.core.nextTurnQueue.resumeQueue') : t('conversation.core.nextTurnQueue.pauseQueue')}</button> : null}
    </div>
    {visibleError ? <div ref={errorRef} tabIndex={-1} className="work-next-turn__error">
      <IssueNotice issue={visibleError} compact busy={queue.saving || rootFollowup.busy}
        action={!error && !queue.ready ? { label: t('conversation.core.nextTurnQueue.reloadQueue'), onClick: queue.refresh } : undefined}
        onDismiss={() => { if (error) setError(null); if (queue.error) queueErrorNotice.dismiss() }} />
    </div> : null}
    {unknown ? <div className={`work-next-turn__notice${exhausted ? ' work-next-turn__notice--exhausted' : ''}`}><span>{noticeText}</span>
      <div className="work-next-turn__notice-actions"><button type="button" className="btn btn--sm" disabled={queue.saving || rootFollowup.busy} onClick={() => void run(() => queue.reconcile(true))}>{t('conversation.core.nextTurnQueue.reconcileAndRetry')}</button>{exhausted && unknownEntry ? <button type="button" className="btn btn--sm btn--danger" disabled={queue.saving || rootFollowup.busy} onClick={() => void discardUnknown(unknownEntry)}>{t('conversation.core.nextTurnQueue.discardConfirm')}</button> : null}</div></div> : null}
    {showPausedNotice ? (
      <div
        className={`work-next-turn__notice work-next-turn__notice--paused${autoPausedAfterInterrupt ? ' work-next-turn__notice--interrupted' : ''}`}
        role="status"
      >
        <span title={rawPauseReason !== pauseReason ? rawPauseReason : undefined}>{t('conversation.core.nextTurnQueue.pausedNoticeText', { reason: pauseReason, count: pending.length })}</span>
        <div className="work-next-turn__notice-actions">
          <button
            type="button"
            className="btn btn--sm btn--primary"
            disabled={queue.saving || rootFollowup.busy}
            onClick={() => void run(() => queue.mutate({ kind: 'resume' }))}
          >
            {t('conversation.core.nextTurnQueue.continueQueue')}
          </button>
          <button
            type="button"
            className="btn btn--sm"
            disabled={queue.saving || rootFollowup.busy}
            onClick={() => void clearPending()}
          >
            {t('conversation.core.nextTurnQueue.clearConfirm')}
          </button>
        </div>
      </div>
    ) : null}
    <MotionPresence show={expanded}><div className="work-next-turn__details" tabIndex={0} aria-label={t('conversation.core.nextTurnQueue.detailsAria')}>
      <ol className="work-next-turn__list">
        {entries.map(entry => { const index = pending.findIndex(item => item.id === entry.id), canEdit = entry.phase === 'pending', active = editing === entry.id
          const preview = entry === firstEntry ? firstPreview : queuedDraftPreview(entry.envelope.draft)
          const directMediaLabel = entry.envelope.directMedia
            ? entry.envelope.directMedia.slot === 'video' ? t('conversation.core.nextTurnQueue.directMediaVideo')
              : entry.envelope.directMedia.slot === 'audioTts' ? t('conversation.core.nextTurnQueue.directMediaAudio')
                : t('conversation.core.nextTurnQueue.directMediaMusic')
            : ''
          const followupLimitation = queuedRootFollowupLimitation(entry, rootFollowup)
          const followupDisabledReason = followupLimitation || (!rootFollowup.active ? t('conversation.core.nextTurnQueue.cannotFollowupIdle') : '')
          const base = entry.envelope.imageEditBase && entry.envelope.attachments.find(file => file.attachmentId === entry.envelope.imageEditBase?.attachmentId)
          const metaParts = [
            ...(directMediaLabel ? [directMediaLabel] : []),
            entry.phase === 'pending'
              ? paused ? t('conversation.core.nextTurnQueue.metaSavedPaused') : t('conversation.core.nextTurnQueue.metaSavedAuto')
              : t('conversation.core.nextTurnQueue.metaAdmissionPending'),
            ...(entry.envelope.attachments.length ? [t('conversation.core.nextTurnQueue.metaAttachments', { count: entry.envelope.attachments.length })] : []),
            ...(base ? [t('conversation.core.nextTurnQueue.metaBaseImage', { name: base.name })] : [])
          ]
          return <li key={entry.id} className="work-next-turn__item">
            <div className="work-next-turn__row"><span className="work-next-turn__number">{canEdit ? index + 1 : '•'}</span><div className="work-next-turn__body">
              <p className="work-next-turn__text" title={preview}>{preview || t('conversation.core.nextTurnQueue.attachmentTask')}</p>
              <span className="work-next-turn__meta">{metaParts.join(' · ')}</span>
            </div>
            {canEdit ? confirmingRemove === entry.id ? <div className="work-next-turn__actions work-next-turn__actions--confirm" role="group" aria-label={t('conversation.core.nextTurnQueue.confirmCancelAria')}
              onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); setConfirmingRemove(null) } }}>
              <button type="button" className="btn btn--sm" disabled={queue.saving || rootFollowup.busy} onClick={() => setConfirmingRemove(null)}>{t('conversation.core.nextTurnQueue.keep')}</button>
              <button ref={confirmRemoveRef} type="button" className="btn btn--danger btn--sm" aria-label={t('conversation.core.nextTurnQueue.confirmCancelAria')} disabled={queue.saving || rootFollowup.busy}
                onClick={() => { setConfirmingRemove(null); void run(() => queue.mutate({ kind: 'remove', id: entry.id, entryRevision: entry.revision, at: Date.now() })) }}>
                {t('conversation.core.nextTurnQueue.confirmCancel')}
              </button>
            </div> : <div className="work-next-turn__actions">
              <IconButton icon="chevron-up" label={t('conversation.core.nextTurnQueue.moveUpAria')} disabled={queue.saving || rootFollowup.busy || index === 0} onClick={() => void run(() => queue.mutate({ kind: 'move', id: entry.id, beforeId: pending[index - 1].id }))} />
              <IconButton icon="chevron-down" label={t('conversation.core.nextTurnQueue.moveDownAria')} disabled={queue.saving || rootFollowup.busy || index === pending.length - 1} onClick={() => void run(() => queue.mutate({ kind: 'move', id: entry.id, beforeId: pending[index + 2]?.id ?? null }))} />
              <IconButton icon="send" label={t('conversation.core.nextTurnQueue.followupNowAria')} title={rootFollowup.busy ? t('conversation.core.nextTurnQueue.followupBusy') : followupDisabledReason || t('conversation.core.nextTurnQueue.followupNowTitle')}
                disabled={queue.saving || rootFollowup.busy || Boolean(followupDisabledReason)}
                onClick={() => { if (entry.phase === 'pending') followup(entry) }} />
              {!entry.envelope.recovery ? <IconButton icon="archive" label={t('conversation.core.nextTurnQueue.moveToDraftAria')} title={t('conversation.core.nextTurnQueue.moveToDraftTitle')}
                disabled={queue.saving || rootFollowup.busy}
                onClick={() => { if (entry.phase === 'pending') moveToDraft(entry) }} /> : null}
              <IconButton icon="pencil" label={t('conversation.core.nextTurnQueue.editBodyAria')} disabled={queue.saving || rootFollowup.busy} onClick={event => { setConfirmingRemove(null); editTrigger.current = event.currentTarget; if (active) closeEditor(); else { setText(entry.envelope.draft.text); setMentions(entry.envelope.draft.mentions); setEditing(entry.id) } }} />
              <IconButton icon="trash" label={t('conversation.core.nextTurnQueue.cancelItemAria')} disabled={queue.saving || rootFollowup.busy} onClick={() => { if (active) closeEditor(); setConfirmingRemove(entry.id) }} />
            </div> : entry.phase === 'admission-unknown' ? <div className="work-next-turn__actions">
              <IconButton icon="trash" label={t('conversation.core.nextTurnQueue.discardUnknownItemAria')} disabled={queue.saving || rootFollowup.busy} onClick={() => void discardUnknown(entry)} />
            </div> : null}</div>
            <MotionPresence show={active && canEdit}><div className="work-next-turn__editor" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); closeEditor() } }}>
              <ComposerInput ref={editor} value={text} mentions={mentions} ariaLabel={t('conversation.core.nextTurnQueue.editInputAria')} disabled={queue.saving || rootFollowup.busy} onChange={(value, refs) => {
                if (current?.envelope.directMedia && refs.length) { setError(mutationIssue(null, t('conversation.core.nextTurnQueue.directMediaNoMentions'))); return }
                setText(value); setMentions(refs)
              }} onSubmit={save} onPasteFiles={() => setError(mutationIssue(null, t('conversation.core.nextTurnQueue.pasteFilesHint')))} />
              <div className="work-next-turn__editor-actions"><button className="btn btn--sm" type="button" disabled={queue.saving || rootFollowup.busy} onClick={closeEditor}>{t('conversation.core.nextTurnQueue.cancel')}</button><button className="btn btn--primary btn--sm" type="button" disabled={queue.saving || rootFollowup.busy || !text.trim()} onClick={save}>{queue.saving || rootFollowup.busy ? t('conversation.core.nextTurnQueue.saving') : t('conversation.core.nextTurnQueue.saveBody')}</button></div>
            </div></MotionPresence>
          </li> })}
      </ol>
      {pending.length ? <div className="work-next-turn__footer"><span>{t('conversation.core.nextTurnQueue.pauseFooterHint')}</span><button type="button" className="btn btn--sm" disabled={queue.saving || rootFollowup.busy} onClick={() => void clearPending()}>{t('conversation.core.nextTurnQueue.clearConfirm')}</button></div> : null}
    </div></MotionPresence>
  </section>
}
