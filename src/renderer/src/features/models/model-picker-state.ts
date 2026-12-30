import { PROVIDERS, type EngineModel } from '@renderer/core/engine/models'
import { t } from '@renderer/core/i18n'

import { isLegacyCatalogCredentialError, resolveCatalogModel, selectionValue } from '@renderer/core/engine/model-selection'

import { audioModelRole, isImageModel, modelKindOf, type MediaModelConfig, type ModelKind } from '@shared/model-kind'
import { chatImageCandidate, chatImageRoute, imageDelegateRef, imageDelegationHint, type ComposerMediaSlotSelection } from '@renderer/core/engine/image-delegate'
import type { MediaCapabilities } from '@renderer/core/engine/model-settings-request'
import type { AppSettings } from '@shared/ipc'

export interface ImagePickerContext {
  source: string
  imageDelegates: AppSettings['imageDelegates']
  selection?: ComposerMediaSlotSelection
}

/** Show the same selection the next chat request will actually send, never an upstream-name guess. */
export function chatImagePickerHint(
  context: ImagePickerContext, catalog: { models: readonly EngineModel[]; loaded: boolean },
  primary: EngineModel | undefined, features: MediaCapabilities | undefined
): string | undefined {
  if (!catalog.loaded || primary && modelKindOf(primary) !== 'chat') return undefined
  const selection = context.selection ?? { kind: 'default' }
  const preferred = imageDelegateRef(context, context.source)
  if (selection.kind === 'default' && !preferred && !catalog.models.some(isImageModel)) return undefined
  const candidate = chatImageCandidate(selection, context, context.source, catalog,
    primary?.resolvedCapabilities?.toolCalling ?? primary?.capabilities?.toolCalling)
  if (!candidate) return undefined
  const { imageDelegation } = chatImageRoute(candidate, features)
  if (!imageDelegation) return t('conversation.imageDelegation.checking')
  if (imageDelegation.state !== 'ready' || !('model' in candidate)) return imageDelegationHint(imageDelegation)
  const { model } = candidate
  const name = model.displayName?.trim() || model.modelId
  if (selection.kind === 'explicit') return t('conversation.imageDelegation.explicit', { name })
  return preferred && preferred !== model.id ? t('conversation.imageDelegation.fallback', { name })
    : t('conversation.imageDelegation.default', { name })
}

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
