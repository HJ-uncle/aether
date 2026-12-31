import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useEffect,
  useSyncExternalStore,
  type JSX
} from 'react'
import {
  directMediaSlotOf,
  groupModelsByKind,
  isImageModel,
  modelKindOf
} from '@shared/model-kind'
import { getModelState, useModels } from '@renderer/core/engine/model-store'
import { getEngineSource, isEngineReady, subscribeEngineReadiness, subscribeEngineSource } from '@renderer/core/engine/source'
import { useI18n } from '@renderer/core/i18n'
import { compactProviderName, displayName, ModelDetails, providerName } from './ModelOptionDetails'
import { Select, type SelectAction, type SelectOption } from '@renderer/ui/Select'
import { ModelFormDialog } from './ModelFormDialog'
import './model-picker.css'
import { isSelectableModel, selectionValue } from '@renderer/core/engine/model-selection'
import { DIRECT_MEDIA_CAPABILITY } from '@shared/direct-media-contract'
import { getMediaCapabilities, probeMediaCapabilities, subscribeMediaCapabilities } from '@renderer/core/engine/model-settings-request'
import { chatImagePickerHint, modelPickerHint, modelPickerPresentation, modelPickerTrigger, type ImagePickerContext } from './model-picker-state'

export interface ModelPickerProps {
  /** Empty selects the mode controller's default; unavailable historical IDs remain visibly unavailable. */
  value: string
  disabled?: boolean
  /** Tooltip shown on the trigger when disabled (e.g. explaining how to change models for the next turn). */
  disabledReason?: string
  onChange: (modelId: string) => void
  onManage: () => void
  ariaLabel?: string
  /** Keep-alive views close their menu and dialog immediately when the mode changes. */
  active?: boolean
  /** Session/task ownership must also close dialogs and reject late selection callbacks. */
  scopeKey?: string
  /** Only a model confirmed by the request controller belongs here, never models[0]. */
  defaultModelId?: string
  continuing?: boolean
  imageContext?: ImagePickerContext
  thinkingPanel?: JSX.Element | null
}

export function ModelPicker({
  value,
  disabled = false,
  disabledReason,
  onChange,
  onManage,
  ariaLabel,
  active = true,
  scopeKey = '',
  defaultModelId,
  thinkingPanel,
  imageContext,
  continuing = false
}: ModelPickerProps): JSX.Element {
  const { locale, t } = useI18n()
  const resolvedAriaLabel = ariaLabel ?? t('models.picker.ariaLabel')
  const { models, loading, error, loaded, refresh } = useModels()
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [adding, setAdding] = useState(false)
  const ready = useSyncExternalStore(subscribeEngineReadiness, isEngineReady)
  const features = useSyncExternalStore(subscribeMediaCapabilities, getMediaCapabilities)
  const directMediaAvailable = features?.has(DIRECT_MEDIA_CAPABILITY)
  useEffect(() => {
    // A handoff invalidates an optional probe. The next source gets a fresh one.
    if (ready && active) void probeMediaCapabilities(source).catch(() => undefined)
  }, [source, active, ready])
  const scope = `${source}:${active}:${scopeKey}`
  const [scopeGeneration, setScopeGeneration] = useState(0)
  const liveScope = useRef(scopeGeneration)
  useLayoutEffect(() => {
    liveScope.current = scopeGeneration
    return () => {
      liveScope.current = -1
    }
  }, [scopeGeneration])
  const [previousScope, setPreviousScope] = useState(scope)
  if (scope !== previousScope) {
    setPreviousScope(scope)
    setScopeGeneration(scopeGeneration + 1)
    setAdding(false)
  }

  const { missingSelection, needsCredential, needsSelection, displayedModel, selectedValue, label, selectedDescription } =
    modelPickerPresentation(models, value, defaultModelId, loaded)
  const isImageMainModel = Boolean(displayedModel && isImageModel(displayedModel))
  const isDirectMediaMainModel = directMediaAvailable === true && Boolean(displayedModel && directMediaSlotOf(displayedModel))
  const { options, selectableCount, needsRepairCount, directMediaCandidateCount } = useMemo(() => {
    const selectable = models.filter(model => isSelectableModel(model) && (continuing
      ? modelKindOf(model) === 'chat' && model.isEnabled !== false &&
        (model.resolvedCapabilities?.toolCalling ?? model.capabilities?.toolCalling) !== false
      : modelKindOf(model) === 'chat' || modelKindOf(model) === 'image' ||
        directMediaAvailable === true && model.isEnabled !== false && directMediaSlotOf(model) !== null))
    const groups = groupModelsByKind(selectable)
    const primaryOptions: SelectOption[] = groups.flatMap(group => {
      const groupLabel = t(`models.kind.${group.kind}`)
      return group.models.map(model => {
        const optionValue = selectionValue(model, models)
        const optionLabel = displayName(model, model.modelId)
        const provider = providerName(model)
        const directSlot = directMediaSlotOf(model)
        const direct = directMediaAvailable === true && directSlot !== null
        const directDescription = directSlot === 'video' ? t('models.picker.direct.video') : directSlot === 'audioTts' ? t('models.picker.direct.audioTts') : directSlot === 'audioMusic' ? t('models.picker.direct.audioMusic') : ''
        return {
          group: direct ? t('models.picker.direct.group', { label: groupLabel }) : groupLabel,
          groupHint: direct ? t('models.picker.direct.groupHint') : undefined,
          value: optionValue,
          label: optionLabel,
          description: direct ? `${directDescription} · ${compactProviderName(model)}` : compactProviderName(model),
          accessibleLabel: `${groupLabel} ${optionLabel} ${directDescription} ${provider}`,
          detail: <ModelDetails model={model} direct={direct} />,
          detailLabel: t('models.picker.detailAria', { label: optionLabel })
        }
      })
    })

    const unavailableCount = models.filter(model => !isSelectableModel(model)).length
    return {
      options: primaryOptions,
      selectableCount: selectable.length,
      needsRepairCount: unavailableCount,
      directMediaCandidateCount: models.filter(model => isSelectableModel(model) && directMediaSlotOf(model) !== null).length
    }
    // locale keeps translated option groups/descriptions in sync after language switches.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [models, directMediaAvailable, continuing, locale])

  const handleOpen = useCallback(
    (open: boolean): void => {
      if (open && (!loaded || error) && !loading) void refresh()
      if (open && !getMediaCapabilities()) void probeMediaCapabilities(source).catch(() => undefined)
    },
    [loaded, loading, error, refresh, source]
  )
  const actions: SelectAction[] = [
    ...(error
      ? [
          {
            id: 'reload',
            label: t('models.picker.action.reload'),
            icon: 'restart' as const,
            onSelect: () => {
              void refresh()
            }
          }
        ]
      : []),
    { id: 'add', label: t('models.picker.action.add'), icon: 'plus', onSelect: () => setAdding(true) },
    { id: 'manage', label: t('models.picker.action.manage'), icon: 'settings', onSelect: onManage }
  ]
  const trigger = modelPickerTrigger(isImageMainModel || isDirectMediaMainModel ? displayedModel : undefined)
  const hint = modelPickerHint({ loading, loaded, error, missingSelection, modelCount: selectableCount, needsCredential, needsSelection, needsRepairCount, directMediaAvailable, directMediaCandidateCount })
  const imageHint = useMemo(() => !continuing && !error && !missingSelection && imageContext
    ? chatImagePickerHint(imageContext, { models, loaded }, displayedModel, features) : undefined,
    [continuing, error, missingSelection, imageContext, models, loaded, displayedModel, features, locale])

  return (
    <>
      <Select
        key={scope}
        className="model-picker"
        panelClassName="model-select-menu"
        presentation="picker"
        value={selectedValue}
        options={options}
        triggerLabel={error && !displayedModel ? t('models.picker.triggerNotReady') : label}
        triggerIcon={trigger.icon}
        compactTriggerLabel={trigger.compactLabel}
        title={disabled && disabledReason ? disabledReason : error && !displayedModel ? t('models.picker.titleLoadFailed') : selectedDescription}
        hoverPanel={thinkingPanel && displayedModel && modelKindOf(displayedModel) === 'chat'
          ? { label: t('models.picker.thinkingPanelLabel'), content: thinkingPanel, width: 276 } : undefined}
        ariaLabel={resolvedAriaLabel}
        placement="up"
        align="end"
        width={320}
        disabled={disabled || !active}
        onChange={onChange}
        onOpenChange={handleOpen}
        actions={actions}
        hint={[hint, imageHint].filter(Boolean).join(' ')}
      />
      {adding && active ? (
        <ModelFormDialog
          onClose={() => setAdding(false)}
          onSaved={(model) => {
            if (!active || liveScope.current !== scopeGeneration || source !== getEngineSource()) return
            const kind = modelKindOf(model)
            if (kind === 'chat' || kind === 'image' || directMediaAvailable === true && directMediaSlotOf(model) !== null) {
              onChange(selectionValue(model, getModelState().models))
            }
          }}
        />
      ) : null}
    </>
  )
}

