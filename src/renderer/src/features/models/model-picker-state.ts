import { PROVIDERS, type EngineModel } from '@renderer/core/engine/models'
import { t } from '@renderer/core/i18n'

import { isLegacyCatalogCredentialError, resolveCatalogModel, selectionValue } from '@renderer/core/engine/model-selection'

import { audioModelRole, type MediaModelConfig, type ModelKind } from '@shared/model-kind'

export interface ModelPickerPresentation {
  current?: EngineModel
  defaultModel?: EngineModel
  displayedModel?: EngineModel
  missingSelection: boolean
  needsCredential: boolean
  needsSelection: boolean
  selectedValue: string
  label: string
  selectedDescription: string
}

export function modelPickerPresentation(models: EngineModel[], value: string, defaultModelId = '', loaded = true): ModelPickerPresentation {
  const catalog = { models, loaded }
  const currentChoice = resolveCatalogModel(catalog, value), defaultChoice = resolveCatalogModel(catalog, defaultModelId.trim())
  const { model: current, unavailable: missingSelection, needsCredential } = currentChoice, defaultModel = defaultChoice.model
  const needsSelection = (value ? currentChoice : defaultChoice).needsSelection
  const displayedModel = current ?? (!value ? defaultModel : undefined)
  const selectedValue = displayedModel ? selectionValue(displayedModel, models) : ''
  const label = displayedModel?.displayName?.trim() || displayedModel?.modelId || (needsSelection ? t('models.picker.label.needsSelection') : needsCredential ? t('models.picker.label.needsCredential') : missingSelection ? t('models.picker.label.missingSelection') : t('models.picker.label.choose'))
  const provider = displayedModel
    ? PROVIDERS.find(item => item.value === displayedModel.provider)?.label || displayedModel.provider.trim() || t('models.picker.unknownProvider')
    : ''
  const selectedDescription = displayedModel
    ? `${label} · ${provider}`
    : needsSelection ? t('models.picker.desc.needsSelection') : needsCredential ? t('models.picker.desc.needsCredential') : missingSelection
      ? t('models.picker.desc.missingSelection')
      : label
  return { current, defaultModel, displayedModel, missingSelection, needsCredential, needsSelection, selectedValue, label, selectedDescription }
}

export function modelPickerHint(options: { loading: boolean; loaded: boolean; error: string | null; missingSelection: boolean; modelCount: number; needsCredential?: boolean; needsSelection?: boolean; needsRepairCount?: number; directMediaAvailable?: boolean; directMediaCandidateCount?: number }): string | undefined {
  if (options.loading && !options.loaded) return t('models.picker.hint.loading')
  if (options.error && isLegacyCatalogCredentialError(options.error)) return t('models.picker.hint.legacyCredential')
  if (options.error) return options.modelCount ? t('models.picker.hint.refreshFailed') : t('models.picker.hint.loadFailed')
  if (options.needsCredential || (!options.modelCount && options.needsRepairCount)) return t('models.picker.hint.needsRepair')
  if (options.needsSelection) return t('models.picker.hint.needsSelection')
  if (options.missingSelection) return t('models.picker.hint.missingSelection')
  if (options.directMediaAvailable === false && options.directMediaCandidateCount) return t('models.picker.hint.directMediaLegacy')
  if (!options.modelCount) return t('models.picker.hint.empty')
  return undefined
}

export function modelPickerTrigger(model: { modelKind?: ModelKind; modelId: string; provider?: string; mediaConfig?: MediaModelConfig | null } | undefined): { icon?: 'image' | 'video' | 'volume-high' | 'music'; compactLabel: string } {
  if (model?.modelKind === 'image') return { icon: 'image', compactLabel: t('models.picker.trigger.image') }
  if (model?.modelKind === 'video') return { icon: 'video', compactLabel: t('models.picker.trigger.video') }
  if (model?.modelKind === 'audio' && audioModelRole(model) === 'music') return { icon: 'music', compactLabel: t('models.picker.trigger.music') }
  if (model?.modelKind === 'audio') return { icon: 'volume-high', compactLabel: t('models.picker.trigger.tts') }
  return { compactLabel: t('models.picker.trigger.model') }
}
