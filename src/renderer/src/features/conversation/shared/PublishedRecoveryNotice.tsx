import type { JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import type { PublishedRecoveryProgress } from '@renderer/core/engine/published-recovery-control'

export function PublishedRecoveryNotice({ state, onCancel, onLoadBody, onRetry }: {
  state: PublishedRecoveryProgress | null
  onCancel: () => void
  onLoadBody: () => void
  onRetry: () => void
}): JSX.Element | null {
  const t = useT()
  if (!state || state.phase === 'complete') return null
  const stopped = state.phase === 'cancelled' || state.phase === 'failed'
  const retained = state.phase === 'retained'
  const body = state.phase === 'body'
  const label = retained ? t('conversation.s2.recovery.retained') : stopped ? state.phase === 'cancelled' ? t('conversation.s2.recovery.paused') : t('conversation.s2.recovery.syncFailed') :
    state.phase === 'body-ready' ? t('conversation.s2.recovery.previewReady') : body ? t('conversation.s2.recovery.loadingBody') : t('conversation.s2.recovery.restoring')
  const value = body ? state.loadedBodyParts : state.loadedReferences
  const total = body ? state.totalBodyParts : state.totalReferences
  return <section className="published-recovery-notice" aria-label={t('conversation.s2.recovery.sectionAria')} aria-busy={!stopped && !retained && state.phase !== 'body-ready'}>
    <div className="published-recovery-notice__label" role="status">
      <span>{stopped && state.message ? state.message : label}</span><span>{value} / {total}</span>
    </div>
    {!retained ? <progress max={Math.max(1, total)} value={value} aria-label={body ? t('conversation.s2.recovery.bodyProgressAria') : t('conversation.s2.recovery.recordsProgressAria')} /> : null}
    <div className="published-recovery-notice__actions">
      {stopped || retained ? <button type="button" className="btn btn--sm" onClick={onRetry}>{t('conversation.s2.recovery.resync')}</button> : <>
        {state.phase === 'body-ready' ? <button type="button" className="btn btn--sm" onClick={onLoadBody}>{t('conversation.s2.recovery.openFullContent')}</button> : null}
        <button type="button" className="btn btn--sm" onClick={onCancel}>{t('conversation.s2.recovery.stopLoading')}</button>
      </>}
      <span>{retained ? t('conversation.s2.recovery.retainedFooter') : t('conversation.s2.recovery.backgroundRunning')}</span>
    </div>
  </section>
}
