import type { JSX } from 'react'
import { audioModelRole, isAudioModel, isImageModel, isVideoModel, type AudioMediaConfig, type VideoMediaConfig, type VideoOperation } from '@shared/model-kind'
import { formatReasoningEffortLabel, isDisableReasoningEffort } from '@shared/reasoning-effort'
import { PROVIDERS, type EngineModel } from '@renderer/core/engine/models'
import { formatInteger, t, useT } from '@renderer/core/i18n'
import './model-picker.css'

export function displayName(model: EngineModel | undefined, fallback: string): string {
  return model?.displayName?.trim() || model?.modelId || fallback
}

export function providerName(model: EngineModel): string {
  return PROVIDERS.find(provider => provider.value === model.provider)?.label || model.provider.trim() || t('models.option.unknownProvider')
}

export function compactProviderName(model: EngineModel): string {
  const provider = providerName(model)
  return provider.startsWith('gateway:') ? provider.slice('gateway:'.length) : provider
}

export function videoOperationSummary(operation: VideoOperation | undefined): { short: string; detail: string } {
  if (operation === 'text-to-video') return { short: t('models.option.video.textToVideo.short'), detail: t('models.option.video.textToVideo.detail') }
  if (operation === 'first-last-frame-to-video') return { short: t('models.option.video.firstLastFrame.short'), detail: t('models.option.video.firstLastFrame.detail') }
  return { short: t('models.option.video.imageToVideo.short'), detail: t('models.option.video.imageToVideo.detail') }
}

const CAPABILITY_KEYS = ['thinking', 'vision', 'video', 'audio'] as const

function positiveNumber(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

export function ModelDetails({ model, direct = false }: { model: EngineModel; direct?: boolean }): JSX.Element {
  const translate = useT()
  // Expose only named, non-sensitive fields. Capability absence is unknown,
  // never evidence of support, and a generic window fallback is not model data.
  if (isImageModel(model)) return <div className="model-picker-detail">
    <div className="model-picker-detail__header"><strong>{displayName(model, model.modelId)}</strong><span>{providerName(model)}</span></div>
    <dl className="model-picker-detail__facts">
      <div><dt>{translate('models.option.fact.purpose')}</dt><dd>{translate('models.option.fact.imagePurpose')}</dd></div><div><dt>{translate('models.option.fact.imageModelId')}</dt><dd>{model.modelId}</dd></div>
      <div><dt>{translate('models.option.fact.imageRoute')}</dt><dd>{model.imageHostModel ? translate('models.option.fact.imageRouteResponses') : translate('models.option.fact.imageRouteImages')}</dd></div>
      {model.imageHostModel && <div><dt>{translate('models.option.fact.hostModel')}</dt><dd>{model.imageHostModel}</dd></div>}
    </dl>
  </div>
  if (isVideoModel(model)) {
    const cfg = model.mediaConfig as VideoMediaConfig | null | undefined
    const op = videoOperationSummary(cfg?.operation ?? (direct ? 'text-to-video' : undefined))
    return <div className="model-picker-detail">
      <div className="model-picker-detail__header"><strong>{displayName(model, model.modelId)}</strong><span>{providerName(model)}</span></div>
      <dl className="model-picker-detail__facts">
        <div><dt>{translate('models.option.fact.purpose')}</dt><dd>{op.detail}</dd></div>
        <div><dt>{translate('models.option.fact.videoModelId')}</dt><dd>{model.modelId}</dd></div>
        {cfg?.aspectRatio ? <div><dt>{translate('models.option.fact.aspectRatio')}</dt><dd>{cfg.aspectRatio}</dd></div> : null}
        {cfg?.resolution ? <div><dt>{translate('models.option.fact.resolution')}</dt><dd>{cfg.resolution}</dd></div> : null}
        {cfg?.duration ? <div><dt>{translate('models.option.fact.duration')}</dt><dd>{cfg.duration}</dd></div> : null}
        <div><dt>{translate('models.option.fact.scope')}</dt><dd>{direct ? translate('models.option.fact.scopeDirect') : translate('models.option.fact.scopeVideoSession')}</dd></div>
      </dl>
    </div>
  }
  if (isAudioModel(model)) {
    const cfg = model.mediaConfig as AudioMediaConfig | null | undefined
    const role = audioModelRole(model)
    const purpose = role === 'music' ? translate('models.option.fact.audioPurposeMusic') : role === 'transcription' ? translate('models.option.fact.audioPurposeTranscription') : translate('models.option.fact.audioPurposeTts')
    return <div className="model-picker-detail">
      <div className="model-picker-detail__header"><strong>{displayName(model, model.modelId)}</strong><span>{providerName(model)}</span></div>
      <dl className="model-picker-detail__facts">
        <div><dt>{translate('models.option.fact.purpose')}</dt><dd>{purpose}</dd></div>
        <div><dt>{translate('models.option.fact.audioModelId')}</dt><dd>{model.modelId}</dd></div>
        {role === 'tts' && cfg?.voiceId ? <div><dt>{translate('models.option.fact.defaultVoice')}</dt><dd>{cfg.voiceId}</dd></div> : null}
        {cfg?.duration ? <div><dt>{translate('models.option.fact.duration')}</dt><dd>{cfg.duration}</dd></div> : null}
        {cfg?.outputFormat ? <div><dt>{translate('models.option.fact.outputFormat')}</dt><dd>{cfg.outputFormat}</dd></div> : null}
        <div><dt>{translate('models.option.fact.scope')}</dt><dd>{direct ? translate('models.option.fact.scopeDirect') : role === 'music' ? translate('models.option.fact.scopeMusicSession') : translate('models.option.fact.scopeTtsSession')}</dd></div>
      </dl>
    </div>
  }
  const capabilities = { ...model.capabilities, ...model.resolvedCapabilities }
  const declaredCapabilities = CAPABILITY_KEYS.filter((key) => typeof capabilities[key] === 'boolean')
  const configuredWindow = positiveNumber(capabilities.contextWindow)
  const effectiveWindow = positiveNumber(model.effectiveContextWindow)
  const maxOutput = positiveNumber(capabilities.maxOutputTokens)
  const facts: Array<[string, string]> = []
  const tokens = (value: number): string => translate('models.option.fact.tokenCount', { value: formatInteger(value) })
  if (effectiveWindow) facts.push([configuredWindow === effectiveWindow ? translate('models.option.fact.contextWindow') : translate('models.option.fact.effectiveContextWindow'), tokens(effectiveWindow)])
  if (configuredWindow && configuredWindow !== effectiveWindow) facts.push([effectiveWindow ? translate('models.option.fact.modelContextWindow') : translate('models.option.fact.contextWindow'), tokens(configuredWindow)])
  if (maxOutput) facts.push([translate('models.option.fact.maxOutput'), tokens(maxOutput)])
  if (typeof capabilities.defaultTemperature === 'number' && Number.isFinite(capabilities.defaultTemperature)) {
    facts.push([translate('models.option.fact.defaultTemperature'), String(capabilities.defaultTemperature)])
  }
  if (capabilities.defaultReasoningEffort) {
    facts.push([
      translate('models.option.fact.defaultReasoningEffort'),
      isDisableReasoningEffort(capabilities.defaultReasoningEffort)
        ? translate('models.option.fact.off')
        : formatReasoningEffortLabel(capabilities.defaultReasoningEffort)
    ])
  }
  if (capabilities.supportedReasoningEfforts?.length) {
    facts.push([translate('models.option.fact.supportedReasoningEfforts'), capabilities.supportedReasoningEfforts.join(' / ')])
  }
  if (model.apiFormat) {
    const apiFormatLabels = {
      auto: translate('models.option.apiFormat.auto'),
      openai: translate('models.option.apiFormat.openai'),
      anthropic: translate('models.option.apiFormat.anthropic'),
      'openai-responses': translate('models.option.apiFormat.openaiResponses'),
      google: translate('models.option.apiFormat.google')
    }
    facts.push([translate('models.option.fact.apiFormat'), apiFormatLabels[model.apiFormat]])
  }
  if (model.version?.trim()) facts.push([translate('models.option.fact.version'), model.version.trim()])
  return <div className="model-picker-detail">
    <div className="model-picker-detail__header">
      <strong>{displayName(model, model.modelId)}</strong>
      <span>{providerName(model)}</span>
    </div>
    {facts.length ? <dl className="model-picker-detail__facts">
      {facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl> : null}
    {declaredCapabilities.length ? <div className="model-picker-detail__capabilities">
      <span className="model-picker-detail__heading">{translate('models.option.capabilitiesHeading')}</span>
      <dl className="model-picker-detail__facts">
        {declaredCapabilities.map((key) => <div key={key}>
          <dt>{translate(`models.option.cap.${key}`)}</dt><dd className={capabilities[key] === true ? undefined : 'is-unavailable'}>
            {capabilities[key] === true ? translate('models.option.supported') : translate('models.option.unsupported')}
          </dd>
        </div>)}
      </dl>
    </div> : null}
  </div>
}

