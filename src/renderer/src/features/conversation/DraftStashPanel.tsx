import { useEffect, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { MotionPresence } from '@renderer/ui/MotionPresence'
import { IconButton } from '@renderer/ui/ui-primitives'
import { Icon } from '@renderer/ui/icons'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { toast } from '@renderer/core/toast'
import { getSessionDraft } from '../sessions/state'
import type { SessionController } from '../sessions/session-presentation'
import {
  addStashedDraft,
  clearStashedDrafts,
  hasStashableDraftContent,
  insertStashedDraftAt,
  removeStashedDraft,
  stashedDraftPreview,
  useDraftStash,
  type StashedDraftEntry
} from './shared/draft-stash'
import './draft-stash-panel.css'

function formatDraftTime(timestamp: number): string {
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime())) return ''
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function DraftStashPanel({
  controller,
  canEnqueue,
  inline = false
}: {
  controller: SessionController
  /** True when the session can accept entries into the next-turn queue. */
  canEnqueue: boolean
  inline?: boolean
}): JSX.Element | null {
  const t = useT()
  const source = controller.draftSource
  const taskId = controller.activeTask?.id ?? null
  const scopeKey = `${source}:${taskId ?? 'home'}`
  const entries = useDraftStash(source, taskId)
  const [expanded, setExpanded] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)

  useEffect(() => {
    setExpanded(false)
    setBusyId(null)
  }, [scopeKey])

  if (!entries.length) return null

  const currentDraft = getSessionDraft(source, taskId)
  const hasComposerContent = hasStashableDraftContent({
    text: currentDraft.text,
    mentions: currentDraft.mentions,
    attachments: controller.attachments,
    imageEditBase: currentDraft.imageEditBase,
    mediaTurnDraft: currentDraft.mediaTurnDraft
  })

  const restoreEntry = (entry: StashedDraftEntry): void => {
    if (busyId) return
    if (controller.uploading) {
      toast.info(t('conversation.core.draftStash.uploadingWaitRestore'))
      return
    }
    const latestDraft = getSessionDraft(source, taskId)
    const latestAttachments = [...controller.attachments]
    const shouldSwap = hasStashableDraftContent({
      text: latestDraft.text,
      mentions: latestDraft.mentions,
      attachments: latestAttachments,
      imageEditBase: latestDraft.imageEditBase,
      mediaTurnDraft: latestDraft.mediaTurnDraft
    })
    const removed = removeStashedDraft(source, taskId, entry.id)
    if (!removed) return
    let swapped: StashedDraftEntry | null = null
    if (shouldSwap) {
      swapped = addStashedDraft(source, taskId, {
        text: latestDraft.text,
        mentions: latestDraft.mentions,
        attachments: latestAttachments,
        imageEditBase: latestDraft.imageEditBase,
        mediaTurnDraft: latestDraft.mediaTurnDraft,
        source: 'composer'
      })
    }
    const ok = controller.replaceComposerDraft({
      text: entry.text,
      mentions: [...entry.mentions],
      attachments: entry.attachments,
      imageEditBase: entry.imageEditBase,
      mediaTurnDraft: entry.mediaTurnDraft
    })
    if (!ok) {
      if (swapped) removeStashedDraft(source, taskId, swapped.id)
      insertStashedDraftAt(source, taskId, removed.index, removed.entry)
      toast.info(t('conversation.core.draftStash.notEditableDraftKept'))
      return
    }
    if (entries.length <= 1) setExpanded(false)
    toast.info(shouldSwap ? t('conversation.core.draftStash.restoredAndSwapped') : t('conversation.core.draftStash.restored'))
  }

  const enqueueEntry = async (entry: StashedDraftEntry): Promise<void> => {
    if (busyId || !canEnqueue) return
    if (!controller.ready || !controller.historyReady || controller.nextTurnQueue.saving || !controller.nextTurnQueue.ready || controller.restartPending) {
      toast.info(t('conversation.core.draftStash.queueNotReady'))
      return
    }
    setBusyId(entry.id)
    try {
      await controller.enqueueStashedDraft({
        text: entry.text,
        mentions: entry.mentions,
        attachments: entry.attachments,
        imageEditBase: entry.imageEditBase,
        mediaTurnDraft: entry.mediaTurnDraft
      })
      removeStashedDraft(source, taskId, entry.id)
      if (entries.length <= 2) setExpanded(false)
      toast.success(t('conversation.core.draftStash.enqueued'))
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t('conversation.core.draftStash.enqueueFailed'))
    } finally {
      setBusyId(null)
    }
  }

  const deleteEntry = (entry: StashedDraftEntry): void => {
    if (busyId) return
    const removed = removeStashedDraft(source, taskId, entry.id)
    if (!removed) return
    if (entries.length <= 2) setExpanded(false)
    toast.info(t('conversation.core.draftStash.deleted'), {
      durationMs: 5000,
      action: {
        label: t('conversation.core.draftStash.undo'),
        onClick: () => {
          insertStashedDraftAt(source, taskId, removed.index, removed.entry)
        }
      }
    })
  }

  const clearAll = async (): Promise<void> => {
    if (busyId || !entries.length) return
    const confirmed = await confirmDialog({
      title: t('conversation.core.draftStash.clearDialogTitle'),
      body: t('conversation.core.draftStash.clearDialogBody', { count: entries.length }),
      confirmText: t('conversation.core.draftStash.clearConfirm'),
      danger: true
    })
    if (!confirmed) return
    const removed = clearStashedDrafts(source, taskId)
    if (!removed.length) return
    setExpanded(false)
    toast.info(t('conversation.core.draftStash.clearedToast', { count: removed.length }), {
      durationMs: 5000,
      action: {
        label: t('conversation.core.draftStash.undo'),
        onClick: () => {
          for (let i = removed.length - 1; i >= 0; i -= 1) {
            insertStashedDraftAt(source, taskId, 0, removed[i]!)
          }
        }
      }
    })
  }

  const first = entries[0]!
  const isSingle = entries.length === 1
  const firstPreview = stashedDraftPreview(first)
  const rootClass = `work-draft-stash${inline ? ' work-draft-stash--inline' : ''}`

  if (isSingle) {
    return (
      <section className={rootClass} aria-label={t('conversation.core.draftStash.singleAria')}>
        <div className="work-draft-stash__header">
          <div className="work-draft-stash__summary">
            <span className="work-draft-stash__icon"><Icon name="archive" size={14} /></span>
            <strong>{t('conversation.core.draftStash.label')}</strong>
            <span className="work-draft-stash__preview" title={firstPreview}>{firstPreview}</span>
            {first.attachments.length > 0 ? <span className="work-draft-stash__badge">{t('conversation.core.draftStash.attachmentBadge', { count: first.attachments.length })}</span> : null}
            {first.fromQueueSnapshot ? <span className="work-draft-stash__badge" title={t('conversation.core.draftStash.fromQueueTitle')}>{t('conversation.core.draftStash.fromQueue')}</span> : null}
          </div>
          <div className="work-draft-stash__actions">
            <button
              type="button"
              className="btn btn--sm work-draft-stash__restore"
              disabled={Boolean(busyId)}
              onClick={() => restoreEntry(first)}
            >
              {hasComposerContent ? t('conversation.core.draftStash.swapRestore') : t('conversation.core.draftStash.restore')}
            </button>
            {canEnqueue ? (
              <button
                type="button"
                className="btn btn--sm work-draft-stash__enqueue"
                disabled={Boolean(busyId) || controller.nextTurnQueue.saving || !controller.ready}
                onClick={() => { void enqueueEntry(first) }}
              >
                {busyId === first.id ? t('conversation.core.draftStash.enqueueing') : t('conversation.core.draftStash.enqueue')}
              </button>
            ) : null}
            <IconButton icon="trash" label={t('conversation.core.draftStash.deleteAria')} disabled={Boolean(busyId)} onClick={() => deleteEntry(first)} />
          </div>
        </div>
      </section>
    )
  }

  return (
    <section className={rootClass} aria-label={t('conversation.core.draftStash.listAria')}>
      <div className="work-draft-stash__header">
        <button
          type="button"
          className="work-draft-stash__summary"
          aria-expanded={expanded}
          onClick={() => setExpanded(prev => !prev)}
        >
          <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} />
          <span className="work-draft-stash__icon"><Icon name="archive" size={14} /></span>
          <strong>{t('conversation.core.draftStash.countHeader', { count: entries.length })}</strong>
          <span className="work-draft-stash__preview" title={firstPreview}>{firstPreview}</span>
        </button>
        <div className="work-draft-stash__actions">
          <button
            type="button"
            className="btn btn--sm work-draft-stash__restore"
            disabled={Boolean(busyId)}
            onClick={() => setExpanded(prev => !prev)}
          >
            {expanded ? t('conversation.core.draftStash.collapse') : t('conversation.core.draftStash.viewAll')}
          </button>
        </div>
      </div>
      <MotionPresence show={expanded}>
        <div className="work-draft-stash__details" tabIndex={0} aria-label={t('conversation.core.draftStash.detailsAria')}>
          <ol className="work-draft-stash__list">
            {entries.map(entry => {
              const preview = stashedDraftPreview(entry)
              return (
                <li key={entry.id} className="work-draft-stash__item">
                  <div className="work-draft-stash__row">
                    <div className="work-draft-stash__body">
                      <p className="work-draft-stash__text" title={preview}>{preview}</p>
                      <div className="work-draft-stash__meta">
                        <span>{formatDraftTime(entry.createdAt)}</span>
                        {entry.attachments.length > 0 ? <span>· {t('conversation.core.draftStash.attachmentCount', { count: entry.attachments.length })}</span> : null}
                        {entry.fromQueueSnapshot ? <span className="work-draft-stash__source" title={t('conversation.core.draftStash.fromQueueTitle')}>{t('conversation.core.draftStash.fromQueue')}</span> : null}
                      </div>
                    </div>
                    <div className="work-draft-stash__actions">
                      <button
                        type="button"
                        className="btn btn--sm work-draft-stash__restore"
                        disabled={Boolean(busyId)}
                        onClick={() => restoreEntry(entry)}
                      >
                        {hasComposerContent ? t('conversation.core.draftStash.swap') : t('conversation.core.draftStash.restore')}
                      </button>
                      {canEnqueue ? (
                        <button
                          type="button"
                          className="btn btn--sm work-draft-stash__enqueue"
                          disabled={Boolean(busyId) || controller.nextTurnQueue.saving || !controller.ready}
                          onClick={() => { void enqueueEntry(entry) }}
                        >
                          {busyId === entry.id ? t('conversation.core.draftStash.enqueueing') : t('conversation.core.draftStash.enqueue')}
                        </button>
                      ) : null}
                      <IconButton icon="trash" label={t('conversation.core.draftStash.deleteAria')} disabled={Boolean(busyId)} onClick={() => deleteEntry(entry)} />
                    </div>
                  </div>
                </li>
              )
            })}
          </ol>
          <div className="work-draft-stash__footer">
            <span>{t('conversation.core.draftStash.swapHint')}</span>
            <button type="button" className="btn btn--xs" disabled={Boolean(busyId)} onClick={() => { void clearAll() }}>{t('conversation.core.draftStash.clearConfirm')}</button>
          </div>
        </div>
      </MotionPresence>
    </section>
  )
}
