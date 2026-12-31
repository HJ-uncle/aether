import { useState, useSyncExternalStore, type JSX } from 'react'
import { Icon } from '@renderer/ui/icons'
import { getMediaCapabilities, subscribeMediaCapabilities } from '@renderer/core/engine/model-settings-request'
import { resolveCatalogModel } from '@renderer/core/engine/model-selection'
import { chatImagePickerHint } from './model-picker-state'
import { useApp } from '@renderer/core/app-context'
import { useT } from '@renderer/core/i18n'
import {
  COMPOSER_MEDIA_DELEGATE_SLOTS, canDelegateMediaSlot, composerMediaSelectionOf,
  resolveExplicitMediaDelegate, resolveMediaDelegate, uniqueMediaConnections, type ComposerMediaDelegateSlot
} from '@renderer/core/engine/image-delegate'
import { restoreMediaTurnDelegates } from '@renderer/core/engine/media-turn-draft'
import { useModels } from '@renderer/core/engine/model-store'
import type { VideoMediaConfig } from '@shared/model-kind'
import { Select, type SelectOption } from '@renderer/ui/Select'
import { SettingsGroup, SettingsRow } from '../settings/SettingsGroup'
import type { SessionController } from '../sessions/session-presentation'
import { useSessionDraft } from '../sessions/state'
import { compactProviderName, displayName, ModelDetails, videoOperationSummary } from './ModelOptionDetails'

const slotLabelKeys: Record<ComposerMediaDelegateSlot, string> = {
  image: 'models.mediaDelegate.slot.image',
  video: 'models.mediaDelegate.slot.video',
  'audio-tts': 'models.mediaDelegate.slot.audioTts',
  'audio-music': 'models.mediaDelegate.slot.audioMusic'
}

export function SessionMediaDelegateSettings({ controller }: { controller: SessionController }): JSX.Element | null {
  const t = useT()
  const { settings } = useApp()
  const { models, loaded, loading, error } = useModels()
  const { mediaTurnDraft } = useSessionDraft(controller.draftSource, controller.activeTask?.id ?? null)
  const selections = restoreMediaTurnDelegates(controller.mediaDelegates, mediaTurnDraft)
  const features = useSyncExternalStore(subscribeMediaCapabilities, getMediaCapabilities)
  const running = controller.streaming || ['running', 'waiting'].includes(controller.activeTask?.status ?? '')
  const choice = (running ? controller.nextQueueModelId : controller.pickerModelId) || controller.defaultModelId
  const primary = resolveCatalogModel({ models, loaded }, choice).model
  const imageHint = !error ? chatImagePickerHint({ source: controller.draftSource, imageDelegates: settings.imageDelegates,
    selection: selections?.image }, { models, loaded }, primary, features) : undefined
  const connections = uniqueMediaConnections(models)
  const [openTouched, setOpenTouched] = useState<boolean | null>(null)
  let customCount = 0
  let hasUnavailable = false
  const rows = COMPOSER_MEDIA_DELEGATE_SLOTS.flatMap(slot => {
    const label = t(slotLabelKeys[slot])
    const candidates = connections.filter(model => canDelegateMediaSlot(model, slot))
    const selection = composerMediaSelectionOf(selections, slot)
    if (!candidates.length && selection.kind === 'default' && !(slot === 'image' && imageHint)) return []
    if (selection.kind !== 'default') customCount += 1
    const fallback = resolveMediaDelegate(slot, settings, controller.draftSource, models)
    const options: SelectOption[] = [{ value: 'default', label: t('models.mediaDelegate.followDefault'), description: displayName(fallback, t('models.mediaDelegate.noDefault')) }]
    if (selection.kind === 'explicit') {
      const lookup = resolveExplicitMediaDelegate(slot, selection.connectionId, { models, loaded })
      if (!lookup.model) {
        hasUnavailable = true
        const reason = lookup.reason === 'disabled' ? t('models.mediaDelegate.reason.disabled')
          : lookup.reason === 'credential' ? t('models.mediaDelegate.reason.credential')
            : lookup.reason === 'wrong-slot' ? t('models.mediaDelegate.reason.wrongSlot')
              : t('models.mediaDelegate.reason.unavailable')
        const name = displayName(lookup.matched, t('models.mediaDelegate.originalSelection'))
        options.push({ value: `connection:${selection.connectionId}`, label: t('models.mediaDelegate.unavailableLabel', { name, reason }), disabled: true, tone: 'danger' })
      }
    }
    for (const model of candidates) {
      const name = displayName(model, model.modelId)
      const description = slot === 'video'
        ? videoOperationSummary((model.mediaConfig as VideoMediaConfig | undefined)?.operation).short
        : compactProviderName(model)
      options.push({ value: `connection:${model.id}`, label: name, description, detail: <ModelDetails model={model} />, detailLabel: t('models.mediaDelegate.detailAria', { name }) })
    }
    options.push({ value: 'off', label: t('models.mediaDelegate.off') })
    return [<SettingsRow key={slot} label={label} description={slot === 'image' ? imageHint : undefined}>
      <Select className="sg__select-field" ariaLabel={t('models.mediaDelegate.selectAria', { label })} width={280}
        disabled={!controller.ready || loading || Boolean(error)}
        value={selection.kind === 'explicit' ? `connection:${selection.connectionId}` : selection.kind}
        options={options} onChange={value => {
          if (value === 'default' || value === 'off') controller.setMediaDelegate(slot, { kind: value })
          else {
            const model = candidates.find(candidate => `connection:${candidate.id}` === value)
            if (model) controller.setMediaDelegate(slot, { kind: 'explicit', connectionId: model.id })
          }
        }} />
    </SettingsRow>]
  })
  if (!rows.length) return null
  const open = openTouched ?? (customCount > 0 || hasUnavailable || Boolean(imageHint))
  const summary = customCount > 0
    ? t('models.mediaDelegate.summaryCustomized', { count: customCount })
    : t('models.mediaDelegate.summaryAllDefault')
  return (
    <div className="models-delegate-disclosure" data-open={open ? 'true' : 'false'}>
      <button
        type="button"
        className="models-delegate-disclosure__trigger"
        aria-expanded={open}
        onClick={() => setOpenTouched(!open)}
      >
        <span className="models-delegate-disclosure__left">
          <span className="models-delegate-disclosure__chevron" aria-hidden="true">
            <Icon name="chevron-right" size={13} />
          </span>
          <span>{t('models.mediaDelegate.groupTitle')}</span>
        </span>
        <span className="models-delegate-disclosure__summary">{summary}</span>
      </button>
      {open ? (
        <div className="models-delegate-disclosure__body">
          <SettingsGroup className="models-delegate-group" title={t('models.mediaDelegate.groupTitle')} ariaLabel={t('models.mediaDelegate.groupTitle')}
            footer={running ? t('conversation.imageDelegation.nextTurn') : t('models.mediaDelegate.groupFooter')}>
            {rows}
          </SettingsGroup>
        </div>
      ) : null}
    </div>
  )
}
