import { useCallback, useRef, useState, type JSX, type ReactNode } from 'react'
import { t, useT } from '@renderer/core/i18n'
import { sendSteer, type SendSteerResult } from '@renderer/core/engine/steer-queue'
import type { ChatAttachment } from '@renderer/core/engine/useChat'
import { Select } from '@renderer/ui/Select'

export type RootFollowupDeliveryMode = 'current' | 'next' | 'draft'

export function useRootFollowup(input: {
  sessionId: string | null
  rootRunId?: string
  source: number
  active: boolean
  ready: boolean
  defaultDelivery?: 'current' | 'next'
}): {
  busy: boolean
  error: string
  clearError: () => void
  submit: (message: string, attachments?: readonly ChatAttachment[], origin?: 'composer' | 'queue', retryId?: string) => Promise<SendSteerResult>
  delivery: RootFollowupDeliveryMode
  setDelivery: (value: RootFollowupDeliveryMode) => void
  immediate: boolean
  drafting: boolean
  attachmentsSupported: true
} {
  const scope = JSON.stringify([input.source, input.sessionId, input.rootRunId])
  const [choice, setChoice] = useState<{ scope: string; value: RootFollowupDeliveryMode }>()
  const [busy, setBusy] = useState(false)
  const [errorState, setErrorState] = useState<{ scope: string; message: string }>()
  const busyRef = useRef(false)

  const delivery: RootFollowupDeliveryMode = choice?.scope === scope ? choice.value : (input.defaultDelivery ?? 'current')
  const drafting = input.active && delivery === 'draft'
  const error = errorState?.scope === scope ? errorState.message : ''

  const setDelivery = useCallback((value: RootFollowupDeliveryMode) => {
    setErrorState(undefined)
    setChoice({ scope, value })
  }, [scope])

  const clearError = useCallback(() => {
    setErrorState(undefined)
  }, [])

  const submit = useCallback(async (
    message: string,
    attachments?: readonly ChatAttachment[],
    origin: 'composer' | 'queue' = 'composer',
    retryId?: string
  ): Promise<SendSteerResult> => {
    if (busyRef.current) return { outcome: 'failed', error: t('conversation.core.nextTurnQueue.followupBusy') }
    if (!input.sessionId || !input.active || !input.rootRunId) {
      const result: SendSteerResult = { outcome: 'failed', error: t('conversation.s2.followup.unavailable') }
      setErrorState({ scope, message: result.error })
      return result
    }
    busyRef.current = true
    setBusy(true)
    setErrorState(undefined)
    try {
      const result = await sendSteer({
        sessionId: input.sessionId,
        runId: input.rootRunId,
        origin, retryId,
        message,
        attachments: attachments?.length ? [...attachments] : undefined
      })
      if (result.outcome !== 'queued') {
        setErrorState({ scope, message: result.error })
      }
      return result
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }, [input.active, input.rootRunId, input.sessionId, scope])

  return {
    busy,
    error,
    clearError,
    submit,
    delivery,
    setDelivery,
    immediate: input.active && delivery === 'current',
    drafting,
    attachmentsSupported: true
  }
}

export function RootFollowupDelivery({ controller, disabled = false, queueOnly = false }: {
  controller: ReturnType<typeof useRootFollowup>; disabled?: boolean; queueOnly?: boolean
}): JSX.Element {
  const t = useT()
  const value: RootFollowupDeliveryMode = controller.delivery === 'draft'
    ? 'draft'
    : queueOnly ? 'next' : controller.delivery
  const triggerLabel = value === 'draft'
    ? t('conversation.s2.followup.modeDraft')
    : queueOnly || value === 'next' ? t('conversation.s2.followup.modeNext') : t('conversation.s2.followup.modeCurrent')
  const options: Array<{ value: RootFollowupDeliveryMode; label: string; description: string }> = queueOnly ? [
    { value: 'draft', label: t('conversation.s2.followup.modeDraft'), description: t('conversation.s2.followup.modeDraftDesc') },
    { value: 'next', label: t('conversation.s2.followup.modeNext'), description: t('conversation.s2.followup.modeNextImageDesc') }
  ] : [
    { value: 'draft', label: t('conversation.s2.followup.modeDraft'), description: t('conversation.s2.followup.modeDraftDesc') },
    { value: 'current', label: t('conversation.s2.followup.modeCurrent'), description: t('conversation.s2.followup.modeCurrentDesc') },
    { value: 'next', label: t('conversation.s2.followup.modeNext'), description: t('conversation.s2.followup.modeNextDesc') }
  ]
  return <Select className={`input-composer__delivery${value === 'draft' ? ' input-composer__delivery--draft' : ''}`} ariaLabel={t('conversation.s2.followup.deliveryAria')} title={t('conversation.s2.followup.deliveryTitle')}
    triggerLabel={triggerLabel}
    placement="up" align="end" width={264} panelClassName="input-composer__delivery-menu"
    value={value} disabled={disabled}
    onChange={next => controller.setDelivery(next === 'draft' ? 'draft' : next === 'next' ? 'next' : 'current')}
    options={options} />
}

export function RootFollowupFeedback({ controller, active, limitation, currentHint = '', fallbackHint, footerLeading, footerAction }: {
  controller: ReturnType<typeof useRootFollowup>
  active: boolean
  limitation: string
  currentHint?: string
  fallbackHint: string
  footerLeading?: ReactNode
  footerAction?: ReactNode
}): JSX.Element {
  const t = useT()
  const isDraftMode = controller.delivery === 'draft'
  const hint = controller.error || (isDraftMode
    ? fallbackHint
    : active && controller.delivery === 'current'
      ? limitation || currentHint || t('conversation.s2.followup.enterHint')
      : '') || fallbackHint
  return <div className="input-composer__followup" aria-label={t('conversation.s2.followup.statusAria')}>
    <div className="input-composer__followup-row">
      {footerLeading}
      <p className={`input-composer__followup-hint${controller.error ? ' input-composer__followup-hint--error' : isDraftMode ? ' input-composer__followup-hint--draft' : ''}`} role={controller.error ? 'alert' : 'status'}>
        {hint}
      </p>
      {footerAction ? <div className="input-composer__followup-actions">{footerAction}</div> : null}
    </div>
  </div>
}
