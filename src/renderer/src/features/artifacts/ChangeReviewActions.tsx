import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { ErrorText } from '@renderer/ui/ErrorText'
import type { EngineFileChange, EngineRequestInput } from '@shared/ipc'
import { useApp } from '@renderer/core/app-context'
import { toast } from '@renderer/core/toast'
import { useT } from '@renderer/core/i18n'
import { requestOrThrow } from '@renderer/core/engine/client'
import { changeIdsOf, keepChanges } from '@renderer/core/engine/change-actions'
import { revertChanges } from '@renderer/core/engine/change-revert'
import { assertEngineSource, getEngineSource, getExpectedEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import { requestSessionPreviews } from '@renderer/core/workbench/preview-request'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { Icon } from '@renderer/ui/icons'
import { DismissButton } from '@renderer/ui/InlineNotice'
import { Spinner } from '@renderer/ui/ui-primitives'
import { ActionMenu } from '@renderer/ui/ActionMenu'
import { sessionChangeReviewIdentity, sessionChangeReviewTargets, type SessionChangeReviewAction, type SessionChangeReviewMode } from './change-review'
import './change-review.css'

export interface ChangeReviewActionsProps {
  sessionId: string
  workspacePath?: string | null
  changes: EngineFileChange[]
  streaming: boolean
  disabled?: boolean
  refreshing?: boolean
  onChanged: () => void
  mode?: SessionChangeReviewMode
  presentation?: 'buttons' | 'menu'
  compact?: boolean
  iconOnly?: boolean
  /** A surrounding toolbar may already explain why all its actions are unavailable. */
  showBlockedHint?: boolean
  revertActionLabel?: string
}

// Row actions and the batch toolbar operate on the same files. A session lock
// prevents two mounted controls from submitting competing keep/revert requests.
const locks = new Map<string, symbol>()
const listeners = new Set<() => void>()
const subscribeLocks = (notify: () => void): (() => void) => { listeners.add(notify); return () => { listeners.delete(notify) } }
const notifyLocks = (): void => { for (const listener of listeners) listener() }

export function ChangeReviewActions(props: ChangeReviewActionsProps): JSX.Element {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  return <ScopedSessionChangeReviewActions key={`${source}:${props.sessionId}`} {...props} source={source} />
}

function ScopedSessionChangeReviewActions({ sessionId, workspacePath, changes, streaming, disabled = false, refreshing = false, onChanged, mode = 'batch', presentation = 'buttons', compact = false, iconOnly = false, showBlockedHint = true, revertActionLabel, source }: ChangeReviewActionsProps & { source: number }): JSX.Element | null {
  const t = useT()
  const { ready } = useApp()
  const scope = `${source}:${sessionId}`
  const locked = useSyncExternalStore(subscribeLocks, () => locks.has(scope))
  const [working, setWorking] = useState<SessionChangeReviewAction | null>(null)
  const [error, setError] = useState('')
  const current = useRef({ sessionId, workspacePath, streaming, disabled, refreshing, ready, changes, onChanged })
  current.current = { sessionId, workspacePath, streaming, disabled, refreshing, ready, changes, onChanged }
  const mounted = useRef(false)
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const keepTargets = useMemo(() => sessionChangeReviewTargets(sessionId, changes, 'keep', mode), [sessionId, changes, mode])
  const revertTargets = useMemo(() => sessionChangeReviewTargets(sessionId, changes, 'revert', mode), [sessionId, changes, mode])
  const pendingCount = changeIdsOf(keepTargets).length
  const canAct = ready && !streaming && !disabled && !refreshing && !locked
  const refreshingOnly = refreshing && ready && !streaming && !disabled && !locked
  const blockedReason = !ready ? t('artifacts.review.blockedNotReady')
    : streaming ? t('artifacts.review.blockedStreaming')
      : locked ? t('artifacts.review.blockedLocked')
        : disabled ? t('artifacts.review.blockedDisabled')
          : refreshing ? t('artifacts.review.blockedRefreshing') : undefined
  const isCurrent = (): boolean => mounted.current && current.current.sessionId === sessionId && source === getEngineSource()
  const act = async (action: SessionChangeReviewAction): Promise<void> => {
    if (!isCurrent() || !current.current.ready || current.current.streaming || current.current.disabled || current.current.refreshing || locks.has(scope)) return
    const targets = sessionChangeReviewTargets(sessionId, current.current.changes, action, mode)
    const ids = changeIdsOf(targets)
    if (!ids.length) return
    const targetPaths = targets.map(change => change.path)
    const targetWorkspace = current.current.workspacePath
    const completed = current.current.onChanged
    const identity = sessionChangeReviewIdentity(targets)
    const token = Symbol(scope)
    locks.set(scope, token); notifyLocks()
    setWorking(action); setError('')
    let attempted = false
    const assertCurrent = (): void => {
      assertEngineSource(source)
      if (!isCurrent()) throw new Error(t('artifacts.review.taskChanged'))
      if (!current.current.ready) throw new Error(t('artifacts.review.blockedNotReady'))
      if (current.current.streaming) throw new Error(t('artifacts.review.blockedStreaming'))
      if (current.current.disabled) throw new Error(t('artifacts.review.blockedDisabled'))
      if (current.current.refreshing) throw new Error(t('artifacts.review.blockedRefreshing'))
      const latest = sessionChangeReviewTargets(sessionId, current.current.changes, action, mode)
      if (sessionChangeReviewIdentity(latest) !== identity) throw new Error(t('artifacts.review.listUpdated'))
    }
    try {
      const paths = [...new Set(targets.map(change => change.displayPath || change.path))]
      const describedPaths = paths.slice(0, 12).join('\n') + (paths.length > 12 ? t('artifacts.review.moreFilesSuffix', { count: paths.length - 12 }) : '')
      const pathDetails = mode === 'turn' ? '' : `${describedPaths}\n\n`
      const explicit = targets.some(change => change.requiresExplicitRevert)
      const confirmed = await confirmDialog({
        title: mode === 'turn' ? t('artifacts.review.revertTurnTitle') : action === 'keep' ? mode === 'single' ? t('artifacts.review.keepSingleTitle') : t('artifacts.review.keepPendingTitle') : mode === 'single' ? t('artifacts.review.revertSingleTitle') : t('artifacts.review.revertPendingTitle'),
        body: `${mode === 'turn' ? t('artifacts.review.confirmTurnPrefix') : ''}${action === 'keep' ? t('artifacts.review.confirmKeepQuestion', { fileCount: paths.length, changeCount: ids.length }) : t('artifacts.review.confirmRevertQuestion', { fileCount: paths.length, changeCount: ids.length })}\n\n${pathDetails}${action === 'keep'
          ? t('artifacts.review.confirmKeepDetail')
          : mode === 'turn' ? t('artifacts.review.confirmRevertTurnDetail') : t('artifacts.review.confirmRevertDetail')}${action === 'revert' && explicit ? t('artifacts.review.confirmExplicitRevertWarning') : ''}`,
        confirmText: mode === 'turn' ? t('artifacts.review.confirmRevertTurn') : action === 'keep' ? t('artifacts.review.keepShort') : t('artifacts.review.revertShort'),
        danger: action === 'revert'
      })
      if (!confirmed) return
      assertCurrent()
      const expectedEngine = getExpectedEngine()
      const request = async <T,>(input: EngineRequestInput): Promise<T> => {
        assertCurrent()
        attempted = true
        const response = await requestOrThrow<T>({ ...input, expectedEngine })
        // The receipt belongs to the original session even if its panel has
        // closed. Keep partial-conflict reports available when the user returns.
        // Changing the engine still invalidates the response and its cache.
        assertEngineSource(source)
        return response
      }
      if (action === 'keep') {
        await keepChanges(request, sessionId, targets)
        if (isCurrent()) toast.success(t('artifacts.review.keptToast', { count: ids.length }))
      } else {
        await revertChanges(request, { sessionId, ids, scope: mode === 'batch' ? 'pending' : 'all' })
      }
    } catch (reason) {
      if (isCurrent()) setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (locks.get(scope) === token) { locks.delete(scope); notifyLocks() }
      // A response may arrive after this row or task unmounts. Its writes still
      // belong to the captured targets, never the file currently being viewed.
      // Even incomplete acknowledgements may have changed those disk files.
      if (attempted && source === getEngineSource()) requestSessionPreviews(source, sessionId, targetPaths, targetWorkspace)
      if (isCurrent()) {
        setWorking(null)
        if (attempted) completed()
      }
    }
  }
  if (!keepTargets.length && !revertTargets.length && !error) return null
  const keepLabel = mode === 'single' ? t('artifacts.review.keepThis') : t('artifacts.review.keepPendingTitle')
  const revertLabel = revertActionLabel ?? (mode === 'turn' ? t('artifacts.review.revertTurnTitle') : mode === 'single' ? t('artifacts.review.revertThis') : t('artifacts.review.revertPendingTitle'))
  return <div className={`work-change-review work-change-review--${mode}`}>
    <div className={`work-change-review__actions${refreshingOnly ? ' is-refreshing' : ''}`} role="group" aria-label={mode === 'turn' ? t('artifacts.review.turnActionsAria') : mode === 'single' ? t('artifacts.review.singleActionsAria') : t('artifacts.review.pendingActionsAria')} aria-busy={working !== null || refreshing} aria-description={blockedReason} title={blockedReason}>
      {mode === 'batch' && pendingCount > 0 ? <span className="work-change-review__count" title={t('artifacts.review.pendingCountFull', { count: pendingCount })} aria-label={t('artifacts.review.pendingCountFull', { count: pendingCount })}>{compact ? t('artifacts.review.pendingCountCompact', { count: pendingCount }) : t('artifacts.review.pendingCountFull', { count: pendingCount })}</span> : null}
      {presentation === 'menu' ? (keepTargets.length || revertTargets.length ? <ActionMenu label={t('artifacts.review.batchMenuAria')} disabled={!canAct} className="work-change-review__menu"
        panelClassName="work-change-review__menu-panel"
        icon={<><span>{t('artifacts.review.batchActions')}</span><Icon name="chevron" size={13} /></>}
        items={[
          ...(keepTargets.length ? [{ id: 'keep', label: keepLabel, icon: 'check' as const, onSelect: () => void act('keep') }] : []),
          ...(revertTargets.length ? [{ id: 'revert', label: revertLabel, icon: 'undo' as const, danger: true, onSelect: () => void act('revert') }] : [])
        ]} /> : null) : <>
      {keepTargets.length ? <button type="button" className={iconOnly ? 'work-change-review__icon work-change-review__icon--keep' : undefined} aria-label={keepLabel} title={blockedReason ?? keepLabel} disabled={!canAct} onClick={() => void act('keep')}>
        {working === 'keep' ? <Spinner size={iconOnly ? 15 : 13} /> : <Icon name="check" size={iconOnly ? 15 : 13} />}{iconOnly ? null : compact ? t('artifacts.review.keepShort') : keepLabel}
      </button> : null}
      {revertTargets.length ? <button type="button" className={iconOnly ? 'work-change-review__icon work-change-review__icon--revert' : undefined} aria-label={revertLabel} title={blockedReason ?? revertLabel} disabled={!canAct} onClick={() => void act('revert')}>
        {working === 'revert' ? <Spinner size={iconOnly ? 15 : 13} /> : <Icon name="undo" size={iconOnly ? 15 : 13} />}{iconOnly ? null : mode === 'turn' && working === 'revert' ? t('artifacts.review.working') : compact ? t('artifacts.review.revertShort') : revertLabel}
      </button> : null}
      </>}
      {showBlockedHint && mode !== 'turn' && streaming && (keepTargets.length || revertTargets.length) ? <span className="work-change-review__hint">{t('artifacts.review.streamingHint')}</span> : null}
    </div>
    {error ? <div className="work-change-review__error" role="alert"><ErrorText message={error} fallback={t('artifacts.review.errorFallback')} /><DismissButton onDismiss={() => setError('')} /></div> : null}
  </div>
}
