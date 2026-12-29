import { memo, useMemo, type CSSProperties, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { Icon } from '@renderer/ui/icons'
import { useMotionPresence, useMotionValue } from '@renderer/ui/MotionPresence'
import { useHoverDetail } from '@renderer/ui/useHoverDetail'
import { formatRecommendationDetail, type NextStepRecommendation } from './next-step-recommendations'
import type { NextStepRecommendationSnapshot } from './next-step-store'
import './next-step-recommendations.css'

export const NextStepRecommendationRow = memo(function NextStepRecommendationRow({
  item,
  index,
  disabled,
  hoverSideAnchor = '.next-step-recommendations',
  onSend,
  onEdit
}: {
  item: NextStepRecommendation
  index: number
  disabled: boolean
  hoverSideAnchor?: string
  onSend: (item: NextStepRecommendation) => void
  onEdit: (item: NextStepRecommendation) => void
}): JSX.Element {
  const t = useT()
  const paragraphs = useMemo(() => formatRecommendationDetail(item.userMessage), [item.userMessage])
  const { triggerProps, tooltip } = useHoverDetail<HTMLDivElement>({
    enabled: true,
    placement: 'side',
    preferredSide: 'above',
    sideAnchor: hoverSideAnchor,
    openDelay: 260,
    gap: 12,
    panelClassName: 'next-step-preview-panel',
    label: t('conversation.core.nextStep.previewHeading'),
    content: (
      <div className="next-step-preview">
        <div className="next-step-preview__heading">{t('conversation.core.nextStep.previewHeading')}</div>
        <div className="next-step-preview__body">
          {paragraphs.map((paragraph, paragraphIndex) => (
            <p key={paragraphIndex} className="next-step-preview__paragraph">{paragraph}</p>
          ))}
        </div>
      </div>
    )
  })

  return (
    <>
      <div
        {...triggerProps}
        className="next-step-row"
        role="listitem"
        data-next-step-item={item.id}
        style={{ '--next-step-index': index } as CSSProperties}
      >
        <span className="next-step-row__title">{item.label}</span>
        <div className="next-step-row__trail">
          <span className="next-step-row__chevron" aria-hidden="true">
            <Icon name="chevron-right" size={14} />
          </span>
          <div className="next-step-row__actions" role="group" aria-label={t('conversation.core.nextStep.actionsAria')}>
            <button
              type="button"
              className="next-step-row__action next-step-row__action--edit"
              disabled={disabled}
              title={t('conversation.core.nextStep.editTitle')}
              aria-label={t('conversation.core.nextStep.editAria', { label: item.label })}
              data-next-step-edit={item.id}
              onClick={() => onEdit(item)}
            >
              <Icon name="pencil" size={14} />
            </button>
            <button
              type="button"
              className="next-step-row__action next-step-row__action--send"
              disabled={disabled}
              title={t('conversation.core.nextStep.sendTitle')}
              aria-label={t('conversation.core.nextStep.sendAria', { label: item.label })}
              data-next-step-send={item.id}
              onClick={() => onSend(item)}
            >
              <Icon name="send-outline" size={14} />
            </button>
          </div>
        </div>
      </div>
      {tooltip}
    </>
  )
})

export const NextStepRecommendations = memo(function NextStepRecommendations({
  snapshot,
  disabled = false,
  onSend,
  onEdit,
  onRetry,
  onGenerateManual
}: {
  snapshot: NextStepRecommendationSnapshot
  disabled?: boolean
  onSend: (item: NextStepRecommendation) => void
  onEdit: (item: NextStepRecommendation) => void
  onRetry: () => void
  onGenerateManual?: () => void
}): JSX.Element | null {
  const t = useT()
  const activeVisible =
    (snapshot.phase === 'pending' && snapshot.loadingVisible) ||
    snapshot.phase === 'error' ||
    snapshot.phase === 'empty' ||
    (snapshot.phase === 'ready' && snapshot.items.length > 0)
  const presence = useMotionPresence(activeVisible)
  const displaySnapshot = useMotionValue(activeVisible ? snapshot : null)

  if (!presence.present || !displaySnapshot) return null

  const isLoading = displaySnapshot.phase === 'pending' && displaySnapshot.loadingVisible
  const isError = displaySnapshot.phase === 'error'
  const isEmpty = displaySnapshot.phase === 'empty'
  const isReady = displaySnapshot.phase === 'ready' && displaySnapshot.items.length > 0

  return (
    <section
      {...presence.motionProps}
      className="next-step-recommendations"
      aria-label={t('conversation.core.nextStep.sectionAria')}
      data-next-step-recommendations={activeVisible && isReady ? 'true' : undefined}
      data-next-step-phase={displaySnapshot.phase}
    >
      <div className="next-step-recommendations__shell">
        <div className="next-step-recommendations__body">
          <div className="next-step-recommendations__header">
            {isError || isEmpty ? (
              <div
                className={`next-step-status${isError ? ' next-step-status--error' : ''}`}
                role="status"
                data-next-step-empty={activeVisible ? 'true' : undefined}
                data-next-step-phase={displaySnapshot.phase}
              >
                <span className="next-step-status__text">{displaySnapshot.notice}</span>
                {isError ? <button
                  type="button"
                  className="next-step-status__retry"
                  disabled={disabled || !activeVisible}
                  title={t('conversation.core.nextStep.regenerateTitle')}
                  aria-label={t('conversation.core.nextStep.regenerateTitle')}
                  data-next-step-retry="true"
                  onClick={onRetry}
                >
                  <span>{t('conversation.core.nextStep.retry')}</span>
                </button> : isEmpty && onGenerateManual ? <button
                  type="button"
                  className="next-step-status__suggest"
                  disabled={disabled || !activeVisible}
                  title={t('conversation.core.nextStep.generateAiSuggestions')}
                  aria-label={t('conversation.core.nextStep.generateAiSuggestions')}
                  data-next-step-suggest="true"
                  onClick={onGenerateManual}
                >
                  <Icon name="sparkles" size={13} />
                </button> : null}
              </div>
            ) : (
              <div
                className="next-step-recommendations__label"
                role={isLoading ? 'status' : undefined}
                aria-live={isLoading ? 'polite' : undefined}
                aria-hidden={isReady ? true : undefined}
                data-next-step-loading={activeVisible && isLoading ? 'true' : undefined}
              >
                <Icon name="sparkles" size={12} />
                {isLoading ? (
                  <span key="loading" className="next-step-status__shimmer">{t('conversation.core.nextStep.loading')}</span>
                ) : (
                  <span key="ready" className="next-step-recommendations__label-text">{t('conversation.core.nextStep.readyHeading')}</span>
                )}
              </div>
            )}
          </div>

          <div className="next-step-recommendations__collapse" data-open={isReady ? 'true' : 'false'}>
            <div className="next-step-recommendations__collapse-inner">
              {isReady ? (
                <div className="next-step-recommendations__list" role="list">
                  {displaySnapshot.items.map((item, index) => (
                    <NextStepRecommendationRow
                      key={item.id}
                      item={item}
                      index={index}
                      disabled={disabled || !activeVisible}
                      onSend={onSend}
                      onEdit={onEdit}
                    />
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </section>
  )
})
