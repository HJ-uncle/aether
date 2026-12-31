import { ErrorText } from '@renderer/ui/ErrorText'
import { localizeSharedMessage } from '@renderer/core/errors/localized-error'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent, type ReactNode } from 'react'
import { DEFAULT_REASONING_EFFORT_TIERS, formatReasoningEffortLabel, parseReasoningEffortListInput } from '@shared/reasoning-effort'
import {
  PROVIDERS,
  detectCapabilities,
  testModel,
  type EngineModel,
  type MediaVoiceOption,
  type ModelCapabilities
} from '@renderer/core/engine/models'
import {
  initialModelForm,
  canDiscoverCatalog,
  catalogFormDefaults,
  findModelConflict,
  buildGatewayModelUpdate,
  buildMediaConfigFromForm,
  buildModelUpdate,
  draftModelCredentials,
  mediaResolutionDraftFromForm,
  newModelCredentials,
  newModelOverrides,
  reportedChatCapability,
  validateChatCapabilityForm,
  videoEndpointProblem,
  type ModelFormState
} from '@renderer/core/engine/model-form'
import { addModel, getModelState, refreshModels, saveModel, useModels } from '@renderer/core/engine/model-store'
import { MODEL_CONFLICT_MESSAGE, ModelAlreadyExistsError } from '@renderer/core/engine/model-save-error'
import {
  modelKindOf,
  VIDEO_ENDPOINT_BY_OPERATION,
  VIDEO_OPERATION_CONSTRAINTS,
  type AudioProtocol,
  type ModelKind,
  type VideoOperation
} from '@shared/model-kind'
import { imageHostProblem, imageProtocolOptions } from '@renderer/core/engine/image-model-routing'
import { MEDIA_ASPECT_RATIOS, mediaPixelPresets } from '@renderer/core/engine/media-resolution-contract'
import { imageHeaderLimit } from '@renderer/core/engine/model-request-headers'
import { assertEngineSource, getEngineSource } from '@renderer/core/engine/source'
import { useT } from '@renderer/core/i18n'
import { Dialog } from '@renderer/ui/Dialog'
import { Icon } from '@renderer/ui/icons'
import { useMotionDismiss } from '@renderer/ui/MotionPresence'
import { Select } from '@renderer/ui/Select'
import { Segmented, SettingsContent, SettingsGroup, Toggle } from '../settings/SettingsGroup'
import { ContextWindowInput } from './ContextWindowInput'
import { ModelCatalogRow } from './ModelCatalogRow'
import { imageQualityPresetValues, MediaPresetInput, mediaAspectPresets, mediaQualityPresets, mediaTextPresets } from './MediaPresetInput'
import { modelConnectionError, modelConnectionFeedback, type ModelConnectionFeedback } from './model-connection-feedback'
import './model-form.css'

function normalizeEndpoint(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

interface ModelFormDialogProps {
  /** 传入则为编辑模式，不传为新增 */
  model?: EngineModel
  /** 传入则为复制模式：预填来源配置，保存时新建记录并沿用已保存的密钥 */
  copyFrom?: EngineModel
  onClose: () => void
  onSaved?: (model: EngineModel) => void
}

export function ModelFormDialog({ model, copyFrom, onClose: dismiss, onSaved }: ModelFormDialogProps): JSX.Element {
  const t = useT()
  const { show, close: onClose } = useMotionDismiss(dismiss)
  const [existingToEdit, setExistingToEdit] = useState<EngineModel | undefined>()
  const editingModel = model ?? existingToEdit
  const isEdit = Boolean(editingModel)
  const isGatewayEdit = Boolean(editingModel?.provider.startsWith('gateway:'))
  const gatewayChat = Boolean(isGatewayEdit && editingModel && modelKindOf(editingModel) === 'chat')
  const gatewayMedia = Boolean(isGatewayEdit && editingModel && modelKindOf(editingModel) !== 'chat')
  const copySource = editingModel ? undefined : copyFrom
  const isCopy = Boolean(copySource)
  // 复制模式的密钥沿用来源记录，凭据校验与测试都应以来源为基准。
  const credentialModel = editingModel ?? copySource
  const reportedVision = reportedChatCapability(credentialModel, 'vision')
  const reportedThinking = reportedChatCapability(credentialModel, 'thinking')
  const reportedToolCalling = reportedChatCapability(credentialModel, 'toolCalling')
  const repairingCredential = editingModel?.credentialStatus === 'unavailable'
  const apiKeyInput = useRef<HTMLInputElement>(null)
  const { models, loading } = useModels()
  const conflictId = useId()
  const hostHintId = useId()
  const videoTaskHintId = useId()
  const providerSelectId = useId()
  const modelIdInput = useRef<HTMLInputElement>(null)
  const displayNameInput = useRef<HTMLInputElement>(null)
  const feedbackRef = useRef<HTMLDivElement>(null)
  // State alone cannot stop two Enter/click handlers before React commits.
  const saveInFlight = useRef(false)
  const testRevision = useRef(0)
  const detectionRevision = useRef(0)

  const [draft, setForm] = useState<ModelFormState>(() => {
    const initial = initialModelForm(model ?? copySource)
    if (!model && copySource) {
      // 复制是新建记录，模型 ID 必须与其他记录区分，否则会被身份冲突拦下。
      initial.modelId = copySource.modelId ? `${copySource.modelId}-copy` : ''
      const name = copySource.displayName?.trim() || copySource.modelId
      initial.displayName = name ? t('models.form.copySuffix', { name }) : ''
    }
    return initial
  })
  const [touched, setTouched] = useState<ReadonlySet<keyof ModelFormState>>(() => new Set())
  const catalog = canDiscoverCatalog(draft, editingModel)
  const form = useMemo(() => catalog ? catalogFormDefaults(draft, credentialModel, touched) : draft,
    [catalog, draft, credentialModel, touched])
  const [draftSource] = useState(getEngineSource)
  const nextHeaderId = useRef(form.requestHeaders.length)
  const kind = modelKindOf(form)
  const chatModel = kind === 'chat'
  const imageModel = kind === 'image'
  const videoModel = kind === 'video'
  const videoTaskProblem = videoModel ? videoEndpointProblem(form) : undefined
  const dimensionProblem = mediaResolutionDraftFromForm(form, editingModel)?.problem
  const aspectProblem = dimensionProblem?.field === 'aspectRatio' ? localizeSharedMessage(dimensionProblem.message) : undefined
  const resolutionProblem = dimensionProblem?.field === 'resolution' ? localizeSharedMessage(dimensionProblem.message) : undefined
  const audioModel = kind === 'audio'
  const responses = imageModel && form.imageHostModel !== null
  const images = imageModel && !responses
  const allowsHeaders = chatModel || images
  const usesHeaders = form.headersOnly || form.requestHeaders.length > 0 || Boolean(credentialModel?.extraHeaderNames?.length)
  const hostProblem = responses ? imageHostProblem(form.modelId.trim(), form.imageHostModel,
    models.filter(row => row.provider === form.provider && row.baseUrl.replace(/\/+$/, '') === form.baseUrl.trim().replace(/\/+$/, ''))) : null

  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<ModelConnectionFeedback | null>(null)
  const [probedVoices, setProbedVoices] = useState<MediaVoiceOption[]>([])
  const [error, setError] = useState<string | null>(null)
  const [serverConflict, setServerConflict] = useState<ModelAlreadyExistsError | null>(null)
  const [caps, setCaps] = useState<ModelCapabilities | null>(null)
  const [showApiKey, setShowApiKey] = useState(false)
  const [protocolOpenTouched, setProtocolOpenTouched] = useState<boolean | null>(null)
  const [capabilitiesOpenTouched, setCapabilitiesOpenTouched] = useState<boolean | null>(null)
  const [advancedOpenTouched, setAdvancedOpenTouched] = useState<boolean | null>(null)
  const duplicate = !isEdit ? findModelConflict(models, form) : undefined
  const hasConflict = !isEdit && Boolean(duplicate || serverConflict)
  useLayoutEffect(() => {
    // The first text box is optional; keyboard users should start with the required choice.
    if (show && repairingCredential) apiKeyInput.current?.focus()
    else if (show && isCopy) displayNameInput.current?.focus({ preventScroll: true })
    else if (show && !isEdit) document.getElementById(providerSelectId)?.focus({ preventScroll: true })
  }, [show, isEdit, isCopy, repairingCredential, providerSelectId])
  useEffect(() => {
    if (serverConflict && !saving) modelIdInput.current?.focus()
  }, [serverConflict, saving])
  useEffect(() => {
    if (existingToEdit && !repairingCredential) displayNameInput.current?.focus()
  }, [existingToEdit, repairingCredential])
  useEffect(() => {
    // Footer actions remain reachable while the feedback is below the fold.
    if (testResult || caps || error) feedbackRef.current?.scrollIntoView({ block: 'nearest' })
  }, [testResult, caps, error])

  const providerMeta = useMemo(
    () => PROVIDERS.find((item) => item.value === form.provider),
    [form.provider]
  )

  const resetTest = (): void => {
    // An earlier lookup must not report success for a model or credential that has just changed.
    ++testRevision.current
    setTestResult(null)
    setTesting(false)
  }

  const clearDetection = (): void => {
    ++detectionRevision.current
    setCaps(null)
  }

  const DEFAULT_MODEL_IDS_BY_KIND = new Set([
    'fal-ai/veo3.1/image-to-video',
    'fal-ai/veo3.1',
    'fal-ai/veo3.1/first-last-frame-to-video',
    'eleven_multilingual_v2',
    'whisper-1',
    'minimax/music-3'
  ])

  const patch = (next: Partial<ModelFormState>): void => {
    if (saveInFlight.current) return
    for (const key of ['vision', 'thinking', 'toolCalling', 'contextWindow'] as const) {
      if (next[key] !== undefined && !touched.has(key)) setTouched(prev => new Set(prev).add(key))
    }
    if (next.modelKind !== undefined || next.audioProtocol !== undefined || next.baseUrl !== undefined || next.apiKey !== undefined) {
      setProbedVoices([])
    }
    setForm(prev => {
      const draft = { ...prev, ...next }
      const nextKind = modelKindOf(draft)
      if (nextKind !== 'chat' && (nextKind !== 'image' || draft.imageHostModel !== null)) draft.headersOnly = false
      if (next.videoOperation && next.videoOperation !== prev.videoOperation && nextKind === 'video') {
        if (!isEdit) {
          const prevIsDefault = !prev.modelId.trim() || DEFAULT_MODEL_IDS_BY_KIND.has(prev.modelId.trim())
          if (prevIsDefault) {
            draft.modelId = VIDEO_ENDPOINT_BY_OPERATION[next.videoOperation]
          }
        }
      }
      if (!isEdit && next.audioProtocol && next.audioProtocol !== prev.audioProtocol && nextKind === 'audio') {
        const prevIsDefault = !prev.modelId.trim() || DEFAULT_MODEL_IDS_BY_KIND.has(prev.modelId.trim())
        if (prevIsDefault) {
          draft.modelId = next.audioProtocol === 'fal-queue'
            ? 'minimax/music-3'
            : next.audioProtocol === 'openai-audio-transcription'
              ? 'whisper-1'
              : 'eleven_multilingual_v2'
        }
      }
      if (!isEdit && next.modelKind && nextKind !== modelKindOf(prev)) {
        const currentMeta = PROVIDERS.find(item => item.value === draft.provider)
        const allowedForKind = currentMeta && (!currentMeta.kinds || currentMeta.kinds.includes(nextKind))
        const suggestedUrl = currentMeta?.baseUrl ?? ''
        const modelIdIsDefault = !draft.modelId.trim() || DEFAULT_MODEL_IDS_BY_KIND.has(draft.modelId.trim())
        const untouchedDefault = (!draft.baseUrl || draft.baseUrl === suggestedUrl) && modelIdIsDefault
        if (!allowedForKind || (nextKind === 'audio' && untouchedDefault && draft.provider === 'openai')) {
          const defaultProvider = nextKind === 'video' ? 'fal' : nextKind === 'audio' ? 'elevenlabs' : 'openai'
          const nextMeta = PROVIDERS.find(item => item.value === defaultProvider)
          return {
            ...draft,
            provider: defaultProvider,
            baseUrl: !draft.baseUrl || draft.baseUrl === suggestedUrl ? (nextMeta?.baseUrl ?? '') : draft.baseUrl,
            ...(nextKind === 'video' && modelIdIsDefault ? { modelId: 'fal-ai/veo3.1/image-to-video' } : {}),
            ...(nextKind === 'audio' && modelIdIsDefault ? { modelId: 'eleven_multilingual_v2', audioProtocol: 'elevenlabs-tts' as AudioProtocol } : {}),
            ...((nextKind === 'chat' || nextKind === 'image') && DEFAULT_MODEL_IDS_BY_KIND.has(draft.modelId.trim()) ? { modelId: '' } : {})
          }
        }
        if (nextKind === 'audio') {
          const nextAudioProtocol: AudioProtocol =
            draft.provider === 'fal'
              ? 'fal-queue'
              : draft.provider === 'openai'
                ? 'openai-audio-transcription'
                : 'elevenlabs-tts'
          return {
            ...draft,
            audioProtocol: nextAudioProtocol,
            ...(modelIdIsDefault
              ? {
                modelId: nextAudioProtocol === 'fal-queue'
                  ? 'minimax/music-3'
                  : nextAudioProtocol === 'openai-audio-transcription'
                    ? 'whisper-1'
                    : 'eleven_multilingual_v2'
              }
              : {})
          }
        }
        if ((nextKind === 'chat' || nextKind === 'image') && DEFAULT_MODEL_IDS_BY_KIND.has(draft.modelId.trim())) {
          return { ...draft, modelId: '' }
        }
      }
      return draft
    })
    resetTest()
    setError(null)
    if (next.modelId !== undefined || next.provider !== undefined) setServerConflict(null)
    if (next.modelId !== undefined || next.baseUrl !== undefined || next.apiFormat !== undefined || next.modelKind !== undefined) clearDetection()
  }

  /** 切换 Provider 时同步推荐 baseUrl（仅当当前值仍是上一个 Provider 的默认值） */
  const changeProvider = (value: string): void => {
    if (saveInFlight.current) return
    setProbedVoices([])
    const previousDefault = providerMeta?.baseUrl ?? ''
    const nextDefault = PROVIDERS.find((item) => item.value === value)?.baseUrl ?? ''
    setForm((prev) => {
      const nextAudioProtocol = (
        value === 'fal'
          ? 'fal-queue'
          : value === 'openai'
            ? 'openai-audio-transcription'
            : 'elevenlabs-tts'
      ) as AudioProtocol
      const modelIdIsDefault = !prev.modelId.trim() || DEFAULT_MODEL_IDS_BY_KIND.has(prev.modelId.trim())
      return {
        ...prev,
        provider: value,
        baseUrl: !prev.baseUrl || prev.baseUrl === previousDefault ? nextDefault : prev.baseUrl,
        ...(modelKindOf(prev) === 'audio'
          ? {
            audioProtocol: nextAudioProtocol,
            ...(modelIdIsDefault
              ? {
                modelId: nextAudioProtocol === 'fal-queue'
                  ? 'minimax/music-3'
                  : nextAudioProtocol === 'openai-audio-transcription'
                    ? 'whisper-1'
                    : 'eleven_multilingual_v2'
              }
              : {})
          }
          : {})
      }
    })
    resetTest()
    setError(null)
    setServerConflict(null)
    clearDetection()
  }

  const editExisting = (): void => {
    if (!duplicate || saveInFlight.current) return
    // This explicit action opens the saved record with an empty key field.
    // Never merge the failed create draft into the existing credentials.
    setExistingToEdit(duplicate)
    setTouched(new Set())
    const draft = initialModelForm(duplicate)
    nextHeaderId.current = draft.requestHeaders.length
    setForm(draft)
    setServerConflict(null)
    setError(null)
    resetTest()
    clearDetection()
  }

  const refreshConflicts = async (): Promise<void> => {
    if (saveInFlight.current) return
    await refreshModels()
    const state = getModelState()
    if (!state.error) setServerConflict(null)
    else setError(t('models.form.error.refreshFailed'))
  }

  // 表单校验：与服务端规则保持一致，提前拦截避免无谓请求
  const needsProvider = !isEdit && !form.provider
  const identityHint = needsProvider ? t('models.form.validation.chooseProvider') : !form.modelId.trim() ? t('models.form.validation.enterModelId') : null
  const validation = useMemo((): string | null => {
    if (identityHint) return identityHint
    if (hostProblem) return hostProblem
    if (isGatewayEdit) {
      if (form.displayName.trim().length > 128 || /[\u0000-\u001f\u007f]/.test(form.displayName)) {
        return t('models.form.validation.displayNameLength')
      }
      try {
        if (gatewayChat) validateChatCapabilityForm(form)
        else buildMediaConfigFromForm(form, editingModel)
      } catch (error) {
        return error instanceof Error ? error.message : t(gatewayChat ? 'models.form.validation.invalidCapabilities' : 'models.form.validation.invalidMediaDefaults')
      }
      return null
    }
    if (!form.baseUrl.trim()) return t('models.form.validation.enterBaseUrl')
    try {
      const url = new URL(form.baseUrl.trim())
      if (url.protocol !== 'https:' && url.protocol !== 'http:')
        return t('models.form.validation.httpProtocol')
    } catch {
      return t('models.form.validation.invalidBaseUrl')
    }
    try {
      draftModelCredentials(form, credentialModel)
      if (copySource && !form.apiKey.trim() && !form.headersOnly && normalizeEndpoint(form.baseUrl) !== normalizeEndpoint(copySource.baseUrl)) {
        return t('models.form.validation.copyBaseUrlChanged')
      }
      if (chatModel) validateChatCapabilityForm(form)
      else buildMediaConfigFromForm(form, editingModel)
    } catch (error) {
      return error instanceof Error ? error.message : t('models.form.validation.invalidConnection')
    }
    return null
  }, [form, credentialModel, editingModel, copySource, identityHint, chatModel, isGatewayEdit, gatewayChat, hostProblem, t])

  const runTest = async (): Promise<void> => {
    if (validation) {
      setError(validation)
      return
    }

    const revision = ++testRevision.current
    setError(null)
    setTesting(true)
    setTestResult(null)
    try {
      if (usesHeaders) assertEngineSource(draftSource)
      const mediaConfig = chatModel ? undefined : buildMediaConfigFromForm(form, editingModel)
      const result = await testModel(credentialModel && (usesHeaders || !form.apiKey.trim()) ? credentialModel : 'new', {
        provider: form.provider,
        modelId: form.modelId.trim(),
        modelKind: kind,
        ...(imageModel && (responses || credentialModel?.imageHostModel) ? { imageHostModel: form.imageHostModel } : {}),
        ...(mediaConfig ? { mediaConfig } : {}),
        ...draftModelCredentials(form, credentialModel),
        baseUrl: form.baseUrl.trim(),
        apiFormat: form.apiFormat
      })
      if (revision === testRevision.current && draftSource === getEngineSource()) {
        if (result.voices) setProbedVoices(result.voices)
        setTestResult(modelConnectionFeedback(result, kind))
      }
    } catch (cause) {
      if (revision === testRevision.current && draftSource === getEngineSource()) setTestResult(modelConnectionError(cause))
    } finally {
      if (revision === testRevision.current) setTesting(false)
    }
  }

  const runDetect = async (): Promise<void> => {
    if (identityHint) {
      setError(identityHint)
      return
    }
    const revision = ++detectionRevision.current
    try {
      assertEngineSource(draftSource)
      const inferred = await detectCapabilities({
        provider: form.provider,
        modelId: form.modelId.trim(),
        baseUrl: form.baseUrl.trim(),
        apiFormat: form.apiFormat
      })
      if (revision !== detectionRevision.current || draftSource !== getEngineSource()) return
      setCaps(inferred)
      setError(null)
    } catch (err) {
      if (revision === detectionRevision.current && draftSource === getEngineSource()) {
        setError(err instanceof Error ? err.message : String(err))
      }
    }
  }

  /**
   * 文本输入框回车即提交（对齐 PromptDialog）。
   * 中文输入法组合期间的回车属于确认候选词，不能当作提交。
   */
  const submitOnEnter = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter') {
      event.preventDefault()
      void save()
    }
  }

  const save = async (): Promise<void> => {
    if (saveInFlight.current) return
    if (needsProvider) {
      document.getElementById(providerSelectId)?.focus()
      return
    }
    if (hasConflict) {
      modelIdInput.current?.focus()
      return
    }
    if (validation) {
      setError(validation)
      return
    }
    saveInFlight.current = true
    setSaving(true)
    setError(null)
    try {
      if (usesHeaders) assertEngineSource(draftSource)
      if (isGatewayEdit) {
        const gatewayPatch = buildGatewayModelUpdate(editingModel!, form)
        if (Object.keys(gatewayPatch).length) {
          const updated = await saveModel(editingModel!, gatewayPatch)
          onSaved?.(updated)
        } else onSaved?.(editingModel!)
      } else if (isEdit) {
        const updated = await saveModel(editingModel!, buildModelUpdate(editingModel!, form))
        onSaved?.(updated)
      } else {
        const mediaConfig = chatModel ? undefined : buildMediaConfigFromForm(form)
        const created = await addModel({
          provider: form.provider,
          modelId: form.modelId.trim(),
          ...newModelCredentials(form, credentialModel),
          ...(copySource ? { copyFromId: copySource.id } : {}),
          baseUrl: form.baseUrl.trim(),
          ...(responses ? { imageHostModel: form.imageHostModel } : {}),
          ...(mediaConfig ? { mediaConfig } : {}),
          ...(form.modelKind || !chatModel ? { modelKind: form.modelKind ?? kind } : {}),
          apiFormat: form.apiFormat,
          displayName: form.displayName.trim() || undefined,
          ...(catalog ? { discoverCapabilities: true } : {}),
          capabilityOverrides: newModelOverrides(form)
        })
        onSaved?.(created)
      }
      onClose()
    } catch (err) {
      if (!isEdit && err instanceof ModelAlreadyExistsError) {
        setServerConflict(err)
        modelIdInput.current?.focus()
        // A different window may have created the record after our cached list.
        // Refresh only for recovery; this never retries or converts POST into PUT.
        void refreshModels()
      } else {
        setError(isGatewayEdit && err instanceof Error && /不支持的网关模型更新|MODEL_GATEWAY_UNSUPPORTED|只有 chat 模型可以设置|not found/i.test(err.message)
          ? t('models.form.error.gatewayEditUnsupported')
          : err instanceof Error ? err.message : String(err))
      }
    } finally {
      saveInFlight.current = false
      setSaving(false)
    }
  }

  const catalogRow = catalog ? (
    <ModelCatalogRow model={editingModel} form={form} draftSource={draftSource} saving={saving} />
  ) : undefined

  const apiFormatShortLabel =
    form.apiFormat === 'openai'
      ? 'OpenAI'
      : form.apiFormat === 'openai-responses'
        ? 'Responses'
        : form.apiFormat === 'google'
          ? 'Gemini'
          : form.apiFormat === 'anthropic'
            ? 'Anthropic'
            : t('models.form.apiFormat.autoShort')

  const authSummaryLabel = form.headersOnly
    ? t('models.form.auth.headersOnlyShort')
    : imageModel && form.apiFormat === 'anthropic'
      ? 'x-api-key'
      : 'API Key'

  const headerSuffix = form.requestHeaders.length ? t('models.form.headerCountSuffix', { count: form.requestHeaders.length }) : ''
  const protocolSummary = chatModel
    ? `${apiFormatShortLabel} · ${authSummaryLabel}${headerSuffix}`
    : imageModel
      ? `${responses ? t('models.form.imageRoute.responsesShort') : 'Images API'} · ${authSummaryLabel}${headerSuffix}`
      : videoModel
        ? t('models.form.video.falQueue')
        : authSummaryLabel

  const defaultContextWindowText = isEdit || isCopy ? '' : '256'
  const defaultEffortsText = DEFAULT_REASONING_EFFORT_TIERS.join(', ')
  const customChatParamCount = [
    form.contextWindow.trim() !== defaultContextWindowText ? form.contextWindow.trim() : '',
    form.maxOutputTokens.trim(),
    form.defaultTemperature.trim(),
    form.defaultReasoningEffort.trim(),
    form.supportedReasoningEfforts.trim() !== defaultEffortsText ? form.supportedReasoningEfforts.trim() : '',
    form.ultraReasoningEffort.trim(),
    form.chatExtraParams.trim()
  ].filter(Boolean).length

  const mediaDefaultsItems = imageModel
    ? [
      form.imageAspectRatio.trim(),
      form.imageSize.trim(),
      form.imageQuality.trim(),
      form.imageSeed.trim() ? 'seed' : '',
      form.mediaExtraParams.trim() ? 'JSON' : ''
    ].filter(Boolean)
    : videoModel
      ? [
        form.videoDuration.trim(),
        form.videoAspectRatio.trim(),
        form.videoResolution.trim(),
        form.videoGenerateAudio !== null ? (form.videoGenerateAudio ? t('models.form.triState.on') : t('models.form.triState.off')) : '',
        form.videoSeed.trim() ? 'seed' : '',
        form.mediaExtraParams.trim() ? 'JSON' : ''
      ].filter(Boolean)
      : audioModel
        ? form.audioProtocol === 'fal-queue'
          ? [
            form.audioDuration.trim(),
            form.audioOutputFormat.trim(),
            form.audioSeed.trim() ? 'seed' : '',
            form.mediaExtraParams.trim() ? 'JSON' : ''
          ].filter(Boolean)
          : form.audioProtocol === 'elevenlabs-tts'
            ? [
              form.audioOutputFormat.trim(),
              form.audioLanguageCode.trim(),
              form.audioSpeed.trim() ? `${form.audioSpeed.trim()}×` : '',
              form.mediaExtraParams.trim() ? 'JSON' : ''
            ].filter(Boolean)
            : [
              form.audioLanguageCode.trim(),
              form.audioResponseFormat.trim(),
              form.audioTimestamps !== null ? (form.audioTimestamps ? t('models.form.triState.on') : t('models.form.triState.off')) : '',
              form.mediaExtraParams.trim() ? 'JSON' : ''
            ].filter(Boolean)
        : []

  const mediaDefaultsSummary = mediaDefaultsItems.length === 0
    ? t('models.form.advancedAllDefault')
    : mediaDefaultsItems.length <= 3
      ? mediaDefaultsItems.join(' · ')
      : t('models.form.advancedCustomCount', { count: mediaDefaultsItems.length })

  const protocolOpen = protocolOpenTouched ?? (
    Boolean(hostProblem || videoTaskProblem) ||
    form.apiFormat !== 'auto' ||
    form.headersOnly ||
    form.requestHeaders.length > 0 ||
    Boolean(credentialModel?.extraHeaderNames?.length)
  )

  const capabilitiesOpen = capabilitiesOpenTouched ?? Boolean(caps)

  const advancedOpen = advancedOpenTouched ?? Boolean(aspectProblem || resolutionProblem)

  const coreFooterCaption = isCopy
    ? t(copySource?.extraHeaderNames?.length ? 'models.form.footer.copyWithHeaders' : 'models.form.footer.copy', {
      name: copySource?.displayName?.trim() || copySource?.modelId || ''
    })
    : repairingCredential
      ? t('models.form.footer.repairCredential')
      : imageModel
        ? t(responses ? 'models.form.footer.imageResponses' : 'models.form.footer.imageImages')
        : videoModel
          ? t('models.form.footer.video')
          : audioModel
            ? form.audioProtocol === 'fal-queue'
              ? t('models.form.footer.audioFal')
              : form.audioProtocol === 'elevenlabs-tts'
                ? t('models.form.footer.audioElevenLabs')
                : t('models.form.footer.audioTranscription')
            : [providerMeta?.hint ?? (needsProvider ? t('models.form.footer.customGatewayHint') : ''), t('models.form.footer.httpSupport')].filter(Boolean).join(' · ')

  const detectButton = !isGatewayEdit && chatModel ? (
    <button
      type="button"
      className="mf-link-btn"
      disabled={saving || Boolean(identityHint)}
      title={identityHint ?? t('models.form.detect.title')}
      onClick={() => void runDetect()}
    >
      {t('models.form.detect.label')}
    </button>
  ) : undefined

  const renderApiKeyRow = !form.headersOnly ? (
    <ModelFormRow
      label="API Key"
      htmlFor={undefined}
    >
      <div className="mf-input-wrap">
        <input
          className="field__input mf-input--mono"
          type={showApiKey ? 'text' : 'password'}
          autoComplete="off"
          aria-label="API Key"
          ref={apiKeyInput}
          disabled={saving}
          value={form.apiKey}
          placeholder={
            repairingCredential
              ? t('models.form.apiKey.placeholderNew')
              : isEdit
                ? t('models.form.apiKey.placeholderEdit', { key: editingModel?.apiKey || t('models.form.keyUnset') })
                : isCopy
                  ? t('models.form.apiKey.placeholderCopy', { key: copySource?.apiKey || t('models.form.keyUnset') })
                  : t('models.form.apiKey.placeholder')
          }
          onChange={(event) => patch({ apiKey: event.target.value })}
          onKeyDown={submitOnEnter}
        />
        <button
          type="button"
          className="mf-input-eye"
          disabled={saving}
          aria-label={t(showApiKey ? 'models.form.apiKey.hide' : 'models.form.apiKey.show')}
          title={t(showApiKey ? 'models.form.apiKey.hide' : 'models.form.apiKey.show')}
          onClick={() => setShowApiKey(prev => !prev)}
        >
          <Icon name="eye-outline" size={14} />
        </button>
      </div>
    </ModelFormRow>
  ) : null

  return (
    <Dialog
      open={show}
      width={560}
      className={`modal--model-form${isGatewayEdit && !gatewayChat ? ' modal--model-form-compact' : ''}`}
      title={t(isEdit ? 'models.form.title.edit' : isCopy ? 'models.form.title.copy' : 'models.form.title.add')}
      footer={
        <>
          <div className="model-form__secondary-actions">
            {!isGatewayEdit ? (
              <>
                <button
                  type="button"
                  className="btn"
                  disabled={testing || saving || Boolean(validation)}
                  title={
                    validation ??
                    t(chatModel
                      ? 'models.form.test.titleChat'
                      : videoModel
                        ? 'models.form.test.titleVideo'
                        : audioModel
                          ? 'models.form.test.titleAudio'
                          : 'models.form.test.titleImage')
                  }
                  onClick={() => void runTest()}
                >
                  {t(testing ? 'models.form.test.testing' : 'models.form.test.label')}
                </button>
                {testResult && !(testResult.kind === 'error' && testResult.message.length > 28) ? (
                  <span
                    role={testResult.kind === 'error' ? 'alert' : 'status'}
                    className={`mf-test-status mf-test-status--${testResult.kind}`}
                    title={testResult.message}
                  >
                    <span className="mf-test-status__dot" aria-hidden="true" />
                    <span className="mf-test-status__text">
                      {testResult.kind === 'error' ? <ErrorText message={testResult.message} /> : testResult.message}
                    </span>
                  </span>
                ) : testResult ? (
                  <span className="mf-test-status mf-test-status--error" title={testResult.message}>
                    <span className="mf-test-status__dot" aria-hidden="true" />
                    <span className="mf-test-status__text">{t('models.form.test.failedShort')}</span>
                  </span>
                ) : null}
              </>
            ) : null}
          </div>
          <div className="model-form__primary-actions">
            <button type="button" className="btn" onClick={onClose}>
              {t('models.form.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={saving || hasConflict || Boolean(validation)}
              title={hasConflict ? MODEL_CONFLICT_MESSAGE : validation ?? undefined}
              onClick={() => void save()}
            >
              {t(saving ? 'models.form.saving' : 'models.form.save')}
            </button>
          </div>
        </>
      }
      onClose={onClose}
    >
      {isGatewayEdit ? (
        <ModelFormGroup
          title={t('models.form.gateway.basicInfo')}
          footer={t('models.form.gateway.basicFooter', {
            name: editingModel?.displayName?.trim() || editingModel?.modelId || '',
            provider: editingModel?.provider.replace(/^gateway:/, '') || ''
          })}
        >
          <ModelFormRow label={t('models.form.displayName.label')}>
            <input
              ref={displayNameInput}
              className="field__input"
              value={form.displayName}
              aria-label={t('models.form.displayName.label')}
              disabled={saving}
              placeholder={t('models.form.displayName.placeholder')}
              onChange={(event) => patch({ displayName: event.target.value })}
              onKeyDown={submitOnEnter}
            />
          </ModelFormRow>
        </ModelFormGroup>
      ) : null}

      {gatewayChat ? (
        <ChatCapabilitiesSection
          form={form}
          catalogRow={catalogRow}
          saving={saving}
          reportedVision={reportedVision}
          reportedThinking={reportedThinking}
          reportedToolCalling={reportedToolCalling}
          capabilitiesOpen={capabilitiesOpen}
          onToggleCapabilities={() => setCapabilitiesOpenTouched(!capabilitiesOpen)}
          advancedOpen={advancedOpen}
          advancedSummary={customChatParamCount ? t('models.form.advancedCustomCount', { count: customChatParamCount }) : t('models.form.advancedAllDefault')}
          onToggleAdvanced={() => setAdvancedOpenTouched(!advancedOpen)}
          onPatch={patch}
          onSubmit={submitOnEnter}
        />
      ) : null}

      {gatewayMedia && imageModel ? (
        <ModelFormGroup title={t('models.form.gateway.imageRouteTitle')}>
          <ModelFormRow label={t('models.form.imageRoute.label')}>
            <Select
              className="sg__select-field"
              panelClassName="model-form__popover"
              ariaLabel={t('models.form.imageRoute.label')}
              disabled={saving}
              value={responses ? 'responses' : 'images'}
              options={imageProtocolOptions}
              onChange={value => patch({ imageHostModel: value === 'responses' ? form.imageHostModel ?? editingModel?.imageHostModel ?? '' : null })}
            />
          </ModelFormRow>
          {responses ? (
            <ModelFormRow label={t('models.form.hostModel.label')}>
              <input
                className="field__input mf-input--mono"
                aria-label={t('models.form.hostModel.aria')}
                aria-describedby={hostHintId}
                aria-invalid={Boolean(hostProblem && form.imageHostModel) || undefined}
                required
                value={form.imageHostModel ?? ''}
                disabled={saving}
                placeholder={t('models.form.hostModel.placeholderShort')}
                onChange={event => patch({ imageHostModel: event.target.value })}
                onKeyDown={submitOnEnter}
              />
            </ModelFormRow>
          ) : null}
        </ModelFormGroup>
      ) : null}
      {gatewayMedia && imageModel && responses ? (
        <p id={hostHintId} className="mf-footer">{hostProblem || t('models.form.gateway.hostHint')}</p>
      ) : null}

      {gatewayChat && error ? <div role="alert" className="notice notice--error"><ErrorText message={error} /></div> : null}

      {!isGatewayEdit ? <>
        {/* Top full-width Model Kind Segmented Control */}
        <div className="mf-kind-bar">
          <Segmented<ModelKind>
            ariaLabel={t('models.form.kind.aria')}
            disabled={isEdit || saving}
            value={kind}
            options={[
              { value: 'chat', label: t('models.form.kind.chat') },
              { value: 'image', label: t('models.form.kind.image') },
              { value: 'video', label: t('models.form.kind.video') },
              { value: 'audio', label: t('models.form.kind.audio') }
            ]}
            onChange={modelKind => patch({ modelKind })}
          />
        </div>

        {/* Group 1: Core Connection Info (zero-scroll first screen) */}
        <ModelFormGroup footer={coreFooterCaption}>
          <ModelFormRow label={t('models.form.provider.label')}>
            <Select
              className="sg__select-field"
              panelClassName="model-form__popover"
              id={providerSelectId}
              ariaLabel={t('models.form.provider.label')}
              triggerLabel={form.provider ? undefined : t(isEdit ? 'models.form.keyUnset' : 'models.form.provider.choose')}
              value={form.provider}
              disabled={isEdit || saving}
              options={PROVIDERS
                .filter(item => !item.kinds || item.kinds.includes(kind) || (isEdit && item.value === form.provider))
                .map((item) => ({ value: item.value, label: item.label }))}
              onChange={changeProvider}
            />
          </ModelFormRow>

          <ModelFormRow label={t(videoModel || (audioModel && form.audioProtocol === 'fal-queue') ? 'models.form.modelId.endpointLabel' : 'models.form.modelId.label')}>
            <input
              ref={modelIdInput}
              className="field__input mf-input--mono"
              value={form.modelId}
              placeholder={
                videoModel
                  ? t('models.form.modelId.placeholderVideo')
                  : audioModel
                    ? form.audioProtocol === 'fal-queue'
                      ? t('models.form.modelId.placeholderMusic')
                      : form.audioProtocol === 'openai-audio-transcription'
                        ? t('models.form.modelId.placeholderWhisper')
                        : t('models.form.modelId.placeholderTts')
                    : t('models.form.modelId.placeholder')
              }
              aria-label={t('models.form.modelId.label')}
              aria-invalid={hasConflict || undefined}
              aria-describedby={hasConflict ? conflictId : undefined}
              disabled={isEdit || saving}
              onChange={(event) => patch({ modelId: event.target.value })}
              onKeyDown={submitOnEnter}
            />
          </ModelFormRow>

          <ModelFormRow label={t('models.form.displayName.label')}>
            <input
              ref={displayNameInput}
              className="field__input"
              value={form.displayName}
              aria-label={t('models.form.displayName.label')}
              disabled={saving}
              placeholder={t('models.form.displayName.placeholder')}
              onChange={(event) => patch({ displayName: event.target.value })}
              onKeyDown={submitOnEnter}
            />
          </ModelFormRow>

          {imageModel ? (
            <ModelFormRow label={t('models.form.imageRoute.label')}>
              <Select
                className="sg__select-field"
                panelClassName="model-form__popover"
                ariaLabel={t('models.form.imageRoute.label')}
                disabled={saving}
                value={responses ? 'responses' : 'images'}
                options={imageProtocolOptions}
                onChange={value => patch({ imageHostModel: value === 'responses' ? form.imageHostModel ?? editingModel?.imageHostModel ?? '' : null })}
              />
            </ModelFormRow>
          ) : null}

          {imageModel && responses ? (
            <ModelFormRow label={t('models.form.hostModel.label')}>
              <input
                className="field__input mf-input--mono"
                aria-label={t('models.form.hostModel.aria')}
                aria-describedby={hostHintId}
                aria-invalid={Boolean(hostProblem && form.imageHostModel) || undefined}
                required
                value={form.imageHostModel ?? ''}
                disabled={saving}
                placeholder={t('models.form.hostModel.placeholder')}
                onChange={event => patch({ imageHostModel: event.target.value })}
                onKeyDown={submitOnEnter}
              />
            </ModelFormRow>
          ) : null}

          {videoModel ? (
            <ModelFormRow label={t('models.form.protocolTask.label')}>
              <Select
                className="sg__select-field"
                panelClassName="model-form__popover"
                ariaLabel={t('models.form.video.taskAria')}
                ariaDescribedBy={videoTaskHintId}
                ariaInvalid={Boolean(videoTaskProblem) || undefined}
                disabled={saving}
                value={form.videoOperation}
                options={[
                  { value: 'image-to-video', label: t('models.form.video.op.imageToVideo') },
                  { value: 'text-to-video', label: t('models.form.video.op.textToVideo') },
                  { value: 'first-last-frame-to-video', label: t('models.form.video.op.firstLastFrame') }
                ]}
                onChange={(value) => {
                  if (value === 'image-to-video' || value === 'text-to-video' || value === 'first-last-frame-to-video') {
                    patch({ videoOperation: value as VideoOperation })
                  }
                }}
              />
            </ModelFormRow>
          ) : null}

          {audioModel ? (
            <ModelFormRow label={t('models.form.protocolTask.label')}>
              <Select
                className="sg__select-field"
                panelClassName="model-form__popover"
                ariaLabel={t('models.form.audio.protocolAria')}
                disabled={saving}
                value={form.audioProtocol}
                options={[
                  { value: 'elevenlabs-tts', label: t('models.form.audio.protocol.elevenlabs') },
                  { value: 'openai-audio-transcription', label: t('models.form.audio.protocol.transcription') },
                  { value: 'fal-queue', label: t('models.form.audio.protocol.music') }
                ]}
                onChange={(value) => {
                  if (value === 'elevenlabs-tts' || value === 'openai-audio-transcription' || value === 'fal-queue') {
                    patch({ audioProtocol: value as AudioProtocol })
                  }
                }}
              />
            </ModelFormRow>
          ) : null}

          <ModelFormRow label={t('models.form.baseUrl.label')}>
            <input
              className="field__input mf-input--mono"
              value={form.baseUrl}
              aria-label={t('models.form.baseUrl.label')}
              disabled={saving}
              placeholder={t('models.form.baseUrl.placeholder')}
              onChange={(event) => patch({ baseUrl: event.target.value })}
              onKeyDown={submitOnEnter}
            />
          </ModelFormRow>

          {renderApiKeyRow}

          {hasConflict ? (
            <div className="mf-row mf-row--stack">
              <div id={conflictId} role="alert" className="notice notice--error">
                <div>{MODEL_CONFLICT_MESSAGE}</div>
                <span className="chip-row">
                  {duplicate ? (
                    <button type="button" className="btn btn--sm" onClick={editExisting}>
                      {t('models.form.conflict.editExisting')}
                    </button>
                  ) : null}
                  <button type="button" className="btn btn--sm" disabled={loading || saving} onClick={() => void refreshConflicts()}>
                    {t(loading ? 'models.form.conflict.refreshing' : 'models.form.conflict.refresh')}
                  </button>
                </span>
              </div>
            </div>
          ) : null}
        </ModelFormGroup>
        {imageModel && responses && hostProblem ? (
          <p id={hostHintId} className="mf-footer" role="alert">{hostProblem}</p>
        ) : null}
        {videoModel && videoTaskProblem ? (
          <p id={videoTaskHintId} className="mf-footer" role="alert">{videoTaskProblem}</p>
        ) : null}

        {/* Group 2: Quick Capabilities (Chat) */}
        {chatModel ? (
          <ChatCapabilitiesSection
            form={form}
            catalogRow={catalogRow}
            saving={saving}
            headerAction={detectButton}
            reportedVision={editingModel ? reportedVision : undefined}
            reportedThinking={editingModel ? reportedThinking : undefined}
            reportedToolCalling={editingModel ? reportedToolCalling : undefined}
            capabilitiesOpen={capabilitiesOpen}
            onToggleCapabilities={() => setCapabilitiesOpenTouched(!capabilitiesOpen)}
            advancedOpen={advancedOpen}
            advancedSummary={customChatParamCount ? t('models.form.advancedCustomCount', { count: customChatParamCount }) : t('models.form.advancedAllDefault')}
            onToggleAdvanced={() => setAdvancedOpenTouched(!advancedOpen)}
            onPatch={patch}
            onSubmit={submitOnEnter}
            renderProtocolDisclosure={
              <ModelFormDisclosure
                title={t('models.form.protocol.title')}
                summary={protocolSummary}
                open={protocolOpen}
                onToggle={() => setProtocolOpenTouched(!protocolOpen)}
              >
                <ModelFormRow label={t('models.form.apiFormat.label')}>
                  <Select
                    className="sg__select-field"
                    panelClassName="model-form__popover"
                    ariaLabel={t('models.form.apiFormat.label')}
                    value={form.apiFormat}
                    disabled={saving}
                    options={[
                      { value: 'auto', label: t('models.form.apiFormat.autoShort') },
                      { value: 'openai', label: 'OpenAI', description: t('models.form.apiFormat.openaiDesc') },
                      { value: 'openai-responses', label: 'OpenAI Responses', description: t('models.form.apiFormat.responsesDesc') },
                      { value: 'google', label: 'Google / Gemini', description: t('models.form.apiFormat.googleDesc') },
                      { value: 'anthropic', label: 'Anthropic', description: t('models.form.apiFormat.anthropicDesc') }
                    ]}
                    onChange={(value) => {
                      if (value === 'auto' || value === 'openai' || value === 'openai-responses' || value === 'google' || value === 'anthropic') patch({ apiFormat: value })
                    }}
                  />
                </ModelFormRow>
                <ModelFormRow label={t('models.form.auth.label')}>
                  <Select
                    className="sg__select-field"
                    panelClassName="model-form__popover"
                    ariaLabel={t('models.form.auth.label')}
                    value={form.headersOnly ? 'headers' : 'api-key'}
                    disabled={saving}
                    options={[
                      { value: 'api-key', label: 'API Key' },
                      { value: 'headers', label: t('models.form.auth.headersOnly') }
                    ]}
                    onChange={(value) => {
                      if (value === 'headers') patch({ headersOnly: true, apiKey: '' })
                      else if (value === 'api-key') patch({ headersOnly: false })
                    }}
                  />
                </ModelFormRow>
                {(allowsHeaders || form.requestHeaders.length > 0) ? (
                  <div className="mf-row mf-row--stack">
                    <div className="model-form__headers" role="group" aria-label={t('models.form.headers.label')}>
                      <div className="mf-headers-head">
                        <span className="mf-row__label">{t('models.form.headers.label')}</span>
                        {allowsHeaders ? (
                          <button
                            type="button"
                            className="btn btn--sm"
                            disabled={saving || form.requestHeaders.length >= imageHeaderLimit}
                            onClick={() => patch({ requestHeaders: [...form.requestHeaders, { id: nextHeaderId.current++, name: '', value: '' }] })}
                          >
                            {t('models.form.headers.add')}
                          </button>
                        ) : null}
                      </div>
                      {form.requestHeaders.map((row, index) => (
                        <div key={row.id} className="model-form__header">
                          <input
                            className="field__input"
                            aria-label={t('models.form.headers.nameAria', { index: index + 1 })}
                            placeholder={t('models.form.headers.namePlaceholder')}
                            value={row.name}
                            readOnly={row.saved}
                            disabled={saving}
                            autoComplete="off"
                            spellCheck={false}
                            onChange={event => patch({ requestHeaders: form.requestHeaders.map(item => item.id === row.id ? { ...item, name: event.target.value } : item) })}
                            onKeyDown={submitOnEnter}
                          />
                          <input
                            className="field__input"
                            aria-label={t('models.form.headers.valueAria', { index: index + 1 })}
                            type="password"
                            autoComplete="off"
                            placeholder={t(row.saved ? 'models.form.headers.valueSavedPlaceholder' : 'models.form.headers.valuePlaceholder')}
                            value={row.value}
                            disabled={saving}
                            onChange={event => patch({ requestHeaders: form.requestHeaders.map(item => item.id === row.id ? { ...item, value: event.target.value } : item) })}
                            onKeyDown={submitOnEnter}
                          />
                          <button
                            type="button"
                            className="btn btn--sm"
                            aria-label={t('models.form.headers.removeAria', { index: index + 1 })}
                            disabled={saving}
                            onClick={() => patch({ requestHeaders: form.requestHeaders.filter(item => item.id !== row.id) })}
                          >
                            {t('models.form.headers.remove')}
                          </button>
                        </div>
                      ))}
                      <div className="mf-row__desc">
                        {t(form.headersOnly && isEdit && editingModel?.apiKey
                          ? 'models.form.headers.clearApiKeyDesc'
                          : 'models.form.headers.chatDesc')}
                      </div>
                    </div>
                  </div>
                ) : null}
              </ModelFormDisclosure>
            }
          />
        ) : null}
      </> : null}

      {!gatewayChat ? <>
        {imageModel ? (
          <>
            <ModelFormDisclosure
              title={t('models.form.mediaDefaults.title')}
              summary={mediaDefaultsSummary}
              open={advancedOpen}
              onToggle={() => setAdvancedOpenTouched(!advancedOpen)}
            >
              <ModelFormRow label={t('models.form.image.aspectLabel')} top>
                <MediaPresetInput
                  ariaLabel={t('models.form.image.aspectAria')}
                  value={form.imageAspectRatio}
                  placeholder={t('models.form.image.aspectPlaceholder')}
                  disabled={saving}
                  presets={mediaAspectPresets(['auto', ...MEDIA_ASPECT_RATIOS])}
                  problem={aspectProblem}
                  onChange={(imageAspectRatio) => patch({ imageAspectRatio })}
                  onSubmit={submitOnEnter}
                />
              </ModelFormRow>
              <ModelFormRow label={t('models.form.image.sizeLabel')} top>
                <MediaPresetInput
                  ariaLabel={t('models.form.image.sizeAria')}
                  value={form.imageSize}
                  placeholder={t('models.form.image.sizePlaceholder')}
                  disabled={saving}
                  presets={[...mediaTextPresets(['auto']), ...mediaPixelPresets(form.imageAspectRatio)]}
                  problem={resolutionProblem}
                  onChange={(imageSize) => patch({ imageSize })}
                  onSubmit={submitOnEnter}
                />
              </ModelFormRow>
              <ModelFormRow label={t('models.form.image.qualityLabel')} top>
                <MediaPresetInput
                  ariaLabel={t('models.form.image.qualityAria')}
                  value={form.imageQuality}
                  placeholder={t('models.form.image.qualityPlaceholder')}
                  disabled={saving}
                  presets={mediaQualityPresets(imageQualityPresetValues(form.modelId))}
                  onChange={(imageQuality) => patch({ imageQuality })}
                  onSubmit={submitOnEnter}
                />
              </ModelFormRow>
              <ModelFormRow label={t('models.form.mediaExtra.seedLabel')}>
                <input
                  className="field__input mf-input--mono"
                  aria-label={t('models.form.image.seedAria')}
                  disabled={saving}
                  value={form.imageSeed}
                  placeholder={t('models.form.mediaExtra.seedPlaceholder')}
                  onChange={(event) => patch({ imageSeed: event.target.value })}
                  onKeyDown={submitOnEnter}
                />
              </ModelFormRow>
              <ExtraParamsRow
                value={form.mediaExtraParams}
                disabled={saving}
                placeholder={t('models.form.image.extraPlaceholder')}
                onChange={(mediaExtraParams) => patch({ mediaExtraParams })}
              />
            </ModelFormDisclosure>

            {!isGatewayEdit ? (
              <ModelFormDisclosure
                title={t('models.form.image.authTitle')}
                summary={protocolSummary}
                open={protocolOpen}
                onToggle={() => setProtocolOpenTouched(!protocolOpen)}
              >
              <ModelFormRow label={t('models.form.image.authMethodLabel')}>
                <Select
                  className="sg__select-field"
                  panelClassName="model-form__popover"
                  ariaLabel={t('models.form.image.authMethodLabel')}
                  value={form.headersOnly ? 'headers' : form.apiFormat === 'anthropic' ? 'anthropic' : 'openai'}
                  disabled={saving}
                  options={[
                    { value: 'openai', label: 'Bearer' },
                    { value: 'anthropic', label: 'x-api-key' },
                    ...(images ? [{ value: 'headers', label: t('models.form.auth.headersOnly') }] : [])
                  ]}
                  onChange={value => {
                    if (value === 'headers') patch({ headersOnly: true, apiKey: '' })
                    else if (value === 'openai' || value === 'anthropic') patch({ apiFormat: value, headersOnly: false })
                  }}
                />
              </ModelFormRow>
              {(allowsHeaders || form.requestHeaders.length > 0) ? (
                <div className="mf-row mf-row--stack">
                  <div className="model-form__headers" role="group" aria-label={t('models.form.headers.label')}>
                    <div className="mf-headers-head">
                      <span className="mf-row__label">{t('models.form.headers.label')}</span>
                      {allowsHeaders ? (
                        <button
                          type="button"
                          className="btn btn--sm"
                          disabled={saving || form.requestHeaders.length >= imageHeaderLimit}
                          onClick={() => patch({ requestHeaders: [...form.requestHeaders, { id: nextHeaderId.current++, name: '', value: '' }] })}
                        >
                          {t('models.form.headers.add')}
                        </button>
                      ) : null}
                    </div>
                    {form.requestHeaders.map((row, index) => (
                      <div key={row.id} className="model-form__header">
                        <input
                          className="field__input"
                          aria-label={t('models.form.headers.nameAria', { index: index + 1 })}
                          placeholder={t('models.form.headers.namePlaceholder')}
                          value={row.name}
                          readOnly={row.saved}
                          disabled={saving}
                          autoComplete="off"
                          spellCheck={false}
                          onChange={event => patch({ requestHeaders: form.requestHeaders.map(item => item.id === row.id ? { ...item, name: event.target.value } : item) })}
                          onKeyDown={submitOnEnter}
                        />
                        <input
                          className="field__input"
                          aria-label={t('models.form.headers.valueAria', { index: index + 1 })}
                          type="password"
                          autoComplete="off"
                          placeholder={t(row.saved ? 'models.form.headers.valueSavedPlaceholder' : 'models.form.headers.valuePlaceholder')}
                          value={row.value}
                          disabled={saving}
                          onChange={event => patch({ requestHeaders: form.requestHeaders.map(item => item.id === row.id ? { ...item, value: event.target.value } : item) })}
                          onKeyDown={submitOnEnter}
                        />
                        <button
                          type="button"
                          className="btn btn--sm"
                          aria-label={t('models.form.headers.removeAria', { index: index + 1 })}
                          disabled={saving}
                          onClick={() => patch({ requestHeaders: form.requestHeaders.filter(item => item.id !== row.id) })}
                        >
                          {t('models.form.headers.remove')}
                        </button>
                      </div>
                    ))}
                    <div className="mf-row__desc">
                      {t(form.headersOnly && isEdit && editingModel?.apiKey
                        ? 'models.form.headers.clearApiKeyDescShort'
                        : 'models.form.headers.imageDesc')}
                    </div>
                  </div>
                </div>
              ) : null}
              </ModelFormDisclosure>
            ) : null}
          </>
        ) : null}

        {videoModel ? (() => {
          const constraints = VIDEO_OPERATION_CONSTRAINTS[form.videoOperation]
          return (
            <ModelFormDisclosure
              title={t('models.form.mediaDefaults.title')}
              summary={mediaDefaultsSummary}
              open={advancedOpen}
              onToggle={() => setAdvancedOpenTouched(!advancedOpen)}
            >
              <ModelFormRow label={t('models.form.video.durationLabel')} top>
                <MediaPresetInput
                  ariaLabel={t('models.form.video.durationAria')}
                  value={form.videoDuration}
                  placeholder={t('models.form.video.durationPlaceholder')}
                  disabled={saving}
                  presets={mediaTextPresets([...constraints.durations, '5s', '10s'])}
                  onChange={(videoDuration) => patch({ videoDuration })}
                  onSubmit={submitOnEnter}
                />
              </ModelFormRow>
              <ModelFormRow label={t('models.form.video.aspectLabel')} top>
                <MediaPresetInput
                  ariaLabel={t('models.form.video.aspectAria')}
                  value={form.videoAspectRatio}
                  placeholder={t('models.form.video.aspectPlaceholder')}
                  disabled={saving}
                  presets={mediaAspectPresets([...constraints.aspectRatios, ...MEDIA_ASPECT_RATIOS])}
                  problem={aspectProblem}
                  onChange={(videoAspectRatio) => patch({ videoAspectRatio })}
                  onSubmit={submitOnEnter}
                />
              </ModelFormRow>
              <ModelFormRow label={t('models.form.video.resolutionLabel')} top>
                <MediaPresetInput
                  ariaLabel={t('models.form.video.resolutionAria')}
                  value={form.videoResolution}
                  placeholder={t('models.form.video.resolutionPlaceholder')}
                  disabled={saving}
                  presets={[
                    ...mediaTextPresets(['480p', ...constraints.resolutions]),
                    ...mediaPixelPresets(form.videoAspectRatio)
                  ]}
                  problem={resolutionProblem}
                  onChange={(videoResolution) => patch({ videoResolution })}
                  onSubmit={submitOnEnter}
                />
              </ModelFormRow>
              <ModelFormRow label={t('models.form.video.audioLabel')}>
                <Segmented<'default' | 'off' | 'on'>
                  ariaLabel={t('models.form.video.audioLabel')}
                  disabled={saving}
                  value={form.videoGenerateAudio === null ? 'default' : form.videoGenerateAudio ? 'on' : 'off'}
                  options={[
                    { value: 'default', label: t('models.form.triState.default') },
                    { value: 'off', label: t('models.form.triState.off') },
                    { value: 'on', label: t('models.form.triState.on') }
                  ]}
                  onChange={(v) => patch({ videoGenerateAudio: v === 'default' ? null : v === 'on' })}
                />
              </ModelFormRow>
              <ModelFormRow label={t('models.form.mediaExtra.seedLabel')}>
                <input
                  className="field__input mf-input--mono"
                  aria-label={t('models.form.video.seedAria')}
                  disabled={saving}
                  value={form.videoSeed}
                  placeholder={t('models.form.mediaExtra.seedPlaceholder')}
                  onChange={(event) => patch({ videoSeed: event.target.value })}
                  onKeyDown={submitOnEnter}
                />
              </ModelFormRow>
              <ExtraParamsRow
                value={form.mediaExtraParams}
                disabled={saving}
                placeholder={t('models.form.video.extraPlaceholder')}
                onChange={(mediaExtraParams) => patch({ mediaExtraParams })}
              />
            </ModelFormDisclosure>
          )
        })() : null}

        {audioModel ? (
          <>
            {form.audioProtocol === 'elevenlabs-tts' ? (
              <ModelFormGroup
                footer={
                  probedVoices.length
                    ? t('models.form.audio.footerVoicesLoaded', { count: probedVoices.length })
                    : t('models.form.audio.footerVoicesHint')
                }
              >
                <ModelFormRow label={t('models.form.audio.voiceIdLabel')} top>
                  <MediaPresetInput
                    ariaLabel={t('models.form.audio.voiceIdLabel')}
                    disabled={saving}
                    value={form.audioVoiceId}
                    placeholder={t(probedVoices.length ? 'models.form.audio.voiceIdPlaceholderLoaded' : 'models.form.audio.voiceIdPlaceholder')}
                    presets={probedVoices.map(v => ({ value: v.voiceId, label: v.category ? `${v.name} (${v.category})` : v.name }))}
                    onChange={(audioVoiceId) => patch({ audioVoiceId })}
                    onSubmit={submitOnEnter}
                  />
                </ModelFormRow>
              </ModelFormGroup>
            ) : null}

            <ModelFormDisclosure
              title={t('models.form.mediaDefaults.title')}
              summary={mediaDefaultsSummary}
              open={advancedOpen}
              onToggle={() => setAdvancedOpenTouched(!advancedOpen)}
            >
              {form.audioProtocol === 'fal-queue' ? (
                <>
                  <ModelFormRow label={t('models.form.video.durationLabel')} top>
                    <MediaPresetInput
                      ariaLabel={t('models.form.audio.musicDurationAria')}
                      value={form.audioDuration}
                      placeholder={t('models.form.audio.musicDurationPlaceholder')}
                      disabled={saving}
                      presets={mediaTextPresets(['10s', '30s', '60s'])}
                      onChange={(audioDuration) => patch({ audioDuration })}
                      onSubmit={submitOnEnter}
                    />
                  </ModelFormRow>
                  <ModelFormRow label={t('models.form.audio.outputFormatLabel')} top>
                    <MediaPresetInput
                      ariaLabel={t('models.form.audio.musicFormatAria')}
                      value={form.audioOutputFormat}
                      placeholder={t('models.form.audio.musicFormatPlaceholder')}
                      disabled={saving}
                      presets={[
                        { value: 'mp3', label: 'mp3' },
                        { value: 'wav', label: 'wav' },
                        { value: 'flac', label: 'flac' }
                      ]}
                      onChange={(audioOutputFormat) => patch({ audioOutputFormat })}
                      onSubmit={submitOnEnter}
                    />
                  </ModelFormRow>
                  <ModelFormRow label={t('models.form.mediaExtra.seedLabel')}>
                    <input
                      className="field__input mf-input--mono"
                      aria-label={t('models.form.audio.musicSeedAria')}
                      disabled={saving}
                      value={form.audioSeed}
                      placeholder={t('models.form.mediaExtra.seedPlaceholder')}
                      onChange={(event) => patch({ audioSeed: event.target.value })}
                      onKeyDown={submitOnEnter}
                    />
                  </ModelFormRow>
                </>
              ) : form.audioProtocol === 'elevenlabs-tts' ? (
                <>
                  <ModelFormRow label={t('models.form.audio.outputFormatLabel')} top>
                    <MediaPresetInput
                      ariaLabel={t('models.form.audio.ttsFormatAria')}
                      value={form.audioOutputFormat}
                      placeholder={t('models.form.audio.ttsFormatPlaceholder')}
                      disabled={saving}
                      presets={[
                        { value: 'mp3_44100_128', label: 'mp3_44100_128' },
                        { value: 'wav_44100', label: 'wav_44100' },
                        { value: 'pcm_44100', label: 'pcm_44100' },
                        { value: 'opus_48000_64', label: 'opus_48000_64' }
                      ]}
                      onChange={(audioOutputFormat) => patch({ audioOutputFormat })}
                      onSubmit={submitOnEnter}
                    />
                  </ModelFormRow>
                  <ModelFormRow label={t('models.form.audio.languageLabel')}>
                    <input
                      className="field__input"
                      aria-label={t('models.form.audio.languageLabel')}
                      disabled={saving}
                      value={form.audioLanguageCode}
                      placeholder={t('models.form.audio.languagePlaceholder')}
                      onChange={(event) => patch({ audioLanguageCode: event.target.value })}
                      onKeyDown={submitOnEnter}
                    />
                  </ModelFormRow>
                  <ModelFormRow label={t('models.form.audio.speedLabel')}>
                    <input
                      className="field__input"
                      aria-label={t('models.form.audio.speedLabel')}
                      disabled={saving}
                      value={form.audioSpeed}
                      placeholder={t('models.form.audio.speedPlaceholder')}
                      onChange={(event) => patch({ audioSpeed: event.target.value })}
                      onKeyDown={submitOnEnter}
                    />
                  </ModelFormRow>
                </>
              ) : (
                <>
                  <ModelFormRow label={t('models.form.audio.languageLabel')}>
                    <input
                      className="field__input"
                      aria-label={t('models.form.audio.languageLabel')}
                      disabled={saving}
                      value={form.audioLanguageCode}
                      placeholder={t('models.form.audio.languagePlaceholder')}
                      onChange={(event) => patch({ audioLanguageCode: event.target.value })}
                      onKeyDown={submitOnEnter}
                    />
                  </ModelFormRow>
                  <ModelFormRow label={t('models.form.audio.responseFormatLabel')} top>
                    <MediaPresetInput
                      ariaLabel={t('models.form.audio.responseFormatAria')}
                      value={form.audioResponseFormat}
                      placeholder={t('models.form.audio.responseFormatPlaceholder')}
                      disabled={saving}
                      presets={[
                        { value: 'verbose_json', label: 'verbose_json' },
                        { value: 'json', label: 'json' },
                        { value: 'text', label: 'text' },
                        { value: 'srt', label: 'srt' },
                        { value: 'vtt', label: 'vtt' }
                      ]}
                      onChange={(audioResponseFormat) => patch({ audioResponseFormat })}
                      onSubmit={submitOnEnter}
                    />
                  </ModelFormRow>
                  <ModelFormRow label={t('models.form.audio.timestampsLabel')}>
                    <Segmented<'default' | 'on' | 'off'>
                      ariaLabel={t('models.form.audio.timestampsLabel')}
                      disabled={saving}
                      value={form.audioTimestamps === null ? 'default' : form.audioTimestamps ? 'on' : 'off'}
                      options={[
                        { value: 'default', label: t('models.form.triState.default') },
                        { value: 'on', label: t('models.form.triState.on') },
                        { value: 'off', label: t('models.form.triState.off') }
                      ]}
                      onChange={(v) => patch({ audioTimestamps: v === 'default' ? null : v === 'on' })}
                    />
                  </ModelFormRow>
                </>
              )}
              <ExtraParamsRow
                value={form.mediaExtraParams}
                disabled={saving}
                placeholder={t(
                  form.audioProtocol === 'fal-queue'
                    ? 'models.form.audio.extraPlaceholderMusic'
                    : form.audioProtocol === 'elevenlabs-tts'
                      ? 'models.form.audio.extraPlaceholderTts'
                      : 'models.form.audio.extraPlaceholderTranscription'
                )}
                onChange={(mediaExtraParams) => patch({ mediaExtraParams })}
              />
            </ModelFormDisclosure>
          </>
        ) : null}

        {(testResult && testResult.kind === 'error' && testResult.message.length > 28) || caps || error ? (
          <div ref={feedbackRef} className="model-form__feedback">
            {testResult && testResult.kind === 'error' && testResult.message.length > 28 ? (
              <div role="alert" className="notice notice--error">
                <ErrorText message={testResult.message} />
              </div>
            ) : null}

            {caps ? (
              <SettingsGroup title={t('models.form.caps.title')} footer={t('models.form.caps.footer')}>
                <SettingsContent>
                  <span className="chip-row">
                    {Object.entries(caps)
                      .filter(([, enabled]) => enabled)
                      .map(([key]) => (
                        <span key={key} className="chip chip--static">
                          {key}
                        </span>
                      ))}
                    {Object.values(caps).every((value) => !value) ? (
                      <small className="field__hint">{t('models.form.caps.none')}</small>
                    ) : null}
                  </span>
                  <span className="chip-row">
                    {caps.vision ? (
                      <button
                        type="button"
                        className="chip"
                        disabled={saving}
                        title={t('models.form.caps.applyVisionTitle')}
                        onClick={() => patch({ vision: true })}
                      >
                        {t('models.form.caps.applyVision')}
                      </button>
                    ) : null}
                    {caps.thinking ? (
                      <button
                        type="button"
                        className="chip"
                        disabled={saving}
                        title={t('models.form.caps.applyThinkingTitle')}
                        onClick={() => patch({ thinking: true })}
                      >
                        {t('models.form.caps.applyThinking')}
                      </button>
                    ) : null}
                  </span>
                </SettingsContent>
              </SettingsGroup>
            ) : null}

            {error ? <div role="alert" className="notice notice--error"><ErrorText message={error} /></div> : null}
          </div>
        ) : null}
      </> : null}
    </Dialog>
  )
}

function ModelFormGroup({
  title,
  action,
  footer,
  children
}: {
  title?: string
  action?: ReactNode
  footer?: string
  children: ReactNode
}): JSX.Element {
  return (
    <section className="mf-group">
      {title || action ? (
        <div className="mf-group__header">
          {title ? <h3 className="mf-group__title">{title}</h3> : <span />}
          {action}
        </div>
      ) : null}
      <div className="mf-card">{children}</div>
      {footer ? <p className="mf-footer">{footer}</p> : null}
    </section>
  )
}

function ModelFormRow({
  label,
  description,
  htmlFor,
  switchLayout = false,
  top = false,
  children
}: {
  label: ReactNode
  description?: ReactNode
  htmlFor?: string
  switchLayout?: boolean
  top?: boolean
  children: ReactNode
}): JSX.Element {
  const className = `mf-row${switchLayout ? ' mf-row--switch' : ''}${top ? ' mf-row--top' : ''}`
  if (switchLayout) {
    return (
      <div className={className}>
        <div className="mf-row__meta">
          <span className="mf-row__label">{label}</span>
          {description ? <span className="mf-row__desc">{description}</span> : null}
        </div>
        <div className="mf-row__control">{children}</div>
      </div>
    )
  }
  return (
    <div className={className}>
      {htmlFor ? (
        <label className="mf-row__label" htmlFor={htmlFor}>{label}</label>
      ) : (
        <span className="mf-row__label">{label}</span>
      )}
      <div className="mf-row__control">{children}</div>
    </div>
  )
}

function ModelFormDisclosure({
  title,
  summary,
  open,
  onToggle,
  children
}: {
  title: string
  summary?: string
  open: boolean
  onToggle: () => void
  children: ReactNode
}): JSX.Element {
  return (
    <div className="mf-disclosure" data-open={open ? 'true' : 'false'}>
      <button
        type="button"
        className="mf-disclosure__trigger"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className="mf-disclosure__left">
          <span className="mf-disclosure__chevron" aria-hidden="true">
            <Icon name="chevron-right" size={13} />
          </span>
          <span>{title}</span>
        </span>
        {summary ? <span className="mf-disclosure__summary">{summary}</span> : null}
      </button>
      {open ? <div className="mf-disclosure__panel">{children}</div> : null}
    </div>
  )
}

interface ChatCapabilitiesSectionProps {
  form: ModelFormState
  catalogRow?: JSX.Element
  saving: boolean
  headerAction?: ReactNode
  reportedVision?: boolean
  reportedThinking?: boolean
  reportedToolCalling?: boolean
  capabilitiesOpen: boolean
  onToggleCapabilities: () => void
  advancedOpen: boolean
  advancedSummary: string
  onToggleAdvanced: () => void
  renderProtocolDisclosure?: ReactNode
  onPatch: (next: Partial<ModelFormState>) => void
  onSubmit: (event: KeyboardEvent<HTMLInputElement>) => void
}

function ChatCapabilitiesSection({
  form,
  catalogRow,
  saving,
  headerAction,
  reportedVision,
  reportedThinking,
  reportedToolCalling,
  capabilitiesOpen,
  onToggleCapabilities,
  advancedOpen,
  advancedSummary,
  onToggleAdvanced,
  renderProtocolDisclosure,
  onPatch,
  onSubmit
}: ChatCapabilitiesSectionProps): JSX.Element {
  const t = useT()
  const effectiveVision = form.vision === null ? reportedVision !== false : form.vision !== false
  const effectiveThinking = form.thinking === null ? reportedThinking !== false : form.thinking !== false
  const effectiveToolCalling = form.toolCalling === null ? reportedToolCalling !== false : form.toolCalling !== false
  const capTags = [
    effectiveVision ? t('models.form.chat.capSummary.vision') : '',
    effectiveThinking ? t('models.form.chat.capSummary.thinking') : '',
    effectiveToolCalling ? t('models.form.chat.capSummary.tools') : ''
  ].filter(Boolean)
  const hasCatalogOverride = Boolean(catalogRow && (form.vision !== null || form.thinking !== null || form.toolCalling !== null))
  const capabilitiesSummary = [
    capTags.length ? capTags.join(' · ') : t('models.form.chat.capSummary.basic'),
    hasCatalogOverride ? t('models.form.chat.capSummary.overridden') : ''
  ].filter(Boolean).join(' · ')

  const renderCapabilityControl = (
    key: 'vision' | 'thinking' | 'toolCalling',
    groupLabel: string,
    switchLabel: string
  ): JSX.Element => {
    if (catalogRow) {
      return (
        <div role="group" aria-label={groupLabel}>
          <Segmented
            disabled={saving}
            options={[
              { value: 'auto', label: t('models.form.chat.capAuto') },
              { value: 'on', label: t('models.form.triState.on') },
              { value: 'off', label: t('models.form.triState.off') }
            ]}
            value={form[key] === null ? 'auto' : form[key] === false ? 'off' : 'on'}
            onChange={(value) => onPatch({ [key]: value === 'auto' ? null : value === 'on' })}
          />
        </div>
      )
    }
    return (
      <Toggle
        label={switchLabel}
        checked={form[key] !== false}
        disabled={saving}
        onChange={(checked) => onPatch({ [key]: checked })}
      />
    )
  }

  const visionHint = catalogRow
    ? t('models.form.chat.visionHintCatalog')
    : reportedVision === false
      ? t('models.form.chat.visionHintUnsupported')
      : t('models.form.chat.visionHintDefault')
  const thinkingHint = catalogRow
    ? t('models.form.chat.thinkingHintCatalog')
    : reportedThinking === false
      ? t('models.form.chat.thinkingHintUnsupported')
      : t('models.form.chat.thinkingHintDefault')
  const toolCallingHint = catalogRow
    ? t('models.form.chat.toolHintCatalog')
    : reportedToolCalling === undefined
      ? t('models.form.chat.toolHintDefault')
      : reportedToolCalling
        ? t('models.form.chat.toolHintSupported')
        : t('models.form.chat.toolHintUnsupported')

  return (
    <>
      <ModelFormDisclosure
        title={t('models.form.chat.groupTitle')}
        summary={capabilitiesSummary}
        open={capabilitiesOpen}
        onToggle={onToggleCapabilities}
      >
        {headerAction ? (
          <div className="mf-row">
            <span className="mf-row__desc">{t('models.form.detect.title')}</span>
            <div className="mf-row__control">{headerAction}</div>
          </div>
        ) : null}
        {catalogRow}
        <ModelFormRow label={t('models.form.chat.visionLabel')} description={visionHint} switchLayout>
          {renderCapabilityControl('vision', t('models.form.chat.visionGroupAria'), t('models.form.chat.visionLabel'))}
        </ModelFormRow>
        <ModelFormRow label={t('models.form.chat.thinkingLabel')} description={thinkingHint} switchLayout>
          {renderCapabilityControl('thinking', t('models.form.chat.thinkingGroupAria'), t('models.form.chat.thinkingLabel'))}
        </ModelFormRow>
        <ModelFormRow label={t('models.form.chat.toolLabel')} description={toolCallingHint} switchLayout>
          {renderCapabilityControl('toolCalling', t('models.form.chat.toolGroupAria'), t('models.form.chat.toolLabel'))}
        </ModelFormRow>
      </ModelFormDisclosure>

      {renderProtocolDisclosure}

      <ModelFormDisclosure
        title={t('models.form.chat.advancedTitle')}
        summary={advancedSummary}
        open={advancedOpen}
        onToggle={onToggleAdvanced}
      >
        <ModelFormRow label={t('models.form.chat.contextWindowLabel')}>
          <ContextWindowInput
            value={form.contextWindow}
            disabled={saving}
            onChange={(contextWindow) => onPatch({ contextWindow })}
            onSubmit={onSubmit}
          />
        </ModelFormRow>
        <ModelFormRow label={t('models.form.chat.maxOutputLabel')} top>
          <PresetTextInput
            ariaLabel={t('models.form.chat.maxOutputLabel')}
            value={form.maxOutputTokens}
            placeholder={t(catalogRow ? 'models.form.chat.maxOutputPlaceholderCatalog' : 'models.form.chat.maxOutputPlaceholder')}
            disabled={saving}
            presets={[
              { value: '4096', label: '4096' },
              { value: '8192', label: '8192' },
              { value: '16384', label: '16384' },
              { value: '32768', label: '32768' },
              { value: '64000', label: '64000' },
              { value: '128000', label: '128000' }
            ]}
            onChange={(maxOutputTokens) => onPatch({ maxOutputTokens })}
            onSubmit={onSubmit}
          />
        </ModelFormRow>
        <ModelFormRow label={t('models.form.chat.temperatureLabel')} top>
          <PresetTextInput
            ariaLabel={t('models.form.chat.temperatureLabel')}
            value={form.defaultTemperature}
            placeholder={t('models.form.chat.temperaturePlaceholder')}
            disabled={saving}
            presets={[
              { value: '0', label: '0' },
              { value: '0.3', label: '0.3' },
              { value: '0.7', label: '0.7' },
              { value: '1', label: '1' }
            ]}
            onChange={(defaultTemperature) => onPatch({ defaultTemperature })}
            onSubmit={onSubmit}
          />
        </ModelFormRow>
        <ModelFormRow label={t('models.form.chat.defaultEffortLabel')} top>
          <PresetTextInput
            ariaLabel={t('models.form.chat.defaultEffortLabel')}
            value={form.defaultReasoningEffort}
            placeholder={t('models.form.chat.defaultEffortPlaceholder')}
            disabled={saving}
            presets={[
              { value: 'low', label: 'Low' },
              { value: 'high', label: 'High' },
              { value: 'max', label: 'Max' },
              ...parseReasoningEffortListInput(form.supportedReasoningEfforts).efforts.map((effort) => ({
                value: effort,
                label: formatReasoningEffortLabel(effort)
              }))
            ]}
            onChange={(defaultReasoningEffort) => onPatch({ defaultReasoningEffort })}
            onSubmit={onSubmit}
          />
        </ModelFormRow>
        <ModelFormRow label={t('models.form.chat.supportedEffortsLabel')}>
          <input
            className="field__input mf-input--mono"
            aria-label={t('models.form.chat.supportedEffortsLabel')}
            disabled={saving}
            value={form.supportedReasoningEfforts}
            placeholder={t('models.form.chat.supportedEffortsPlaceholder')}
            spellCheck={false}
            onChange={(event) => onPatch({ supportedReasoningEfforts: event.target.value })}
            onKeyDown={onSubmit}
          />
        </ModelFormRow>
        <ModelFormRow label={t('models.form.chat.ultraEffortLabel')} top>
          <PresetTextInput
            ariaLabel={t('models.form.chat.ultraEffortAria')}
            value={form.ultraReasoningEffort}
            placeholder={t('models.form.chat.ultraEffortPlaceholder')}
            disabled={saving}
            presets={[
              { value: 'xhigh', label: 'xhigh' },
              { value: 'max', label: 'max' },
              ...parseReasoningEffortListInput(form.supportedReasoningEfforts).efforts
                .filter((effort) => effort !== 'ultra' && effort !== 'xhigh' && effort !== 'max')
                .map((effort) => ({ value: effort, label: effort }))
            ]}
            onChange={(ultraReasoningEffort) => onPatch({ ultraReasoningEffort })}
            onSubmit={onSubmit}
          />
        </ModelFormRow>
        <ModelFormRow label={t('models.form.chat.extraParamsLabel')} top>
          <textarea
            className="field__input media-extra-params-input"
            aria-label={t('models.form.chat.extraParamsAria')}
            rows={3}
            disabled={saving}
            value={form.chatExtraParams}
            placeholder={t('models.form.chat.extraParamsPlaceholder')}
            spellCheck={false}
            onChange={(event) => onPatch({ chatExtraParams: event.target.value })}
          />
        </ModelFormRow>
      </ModelFormDisclosure>
    </>
  )
}

interface PresetTextInputProps {
  ariaLabel: string
  value: string
  placeholder: string
  disabled?: boolean
  presets: readonly { value: string; label: string }[]
  onChange: (value: string) => void
  onSubmit?: (event: KeyboardEvent<HTMLInputElement>) => void
}

function PresetTextInput({
  ariaLabel,
  value,
  placeholder,
  disabled,
  presets,
  onChange,
  onSubmit
}: PresetTextInputProps): JSX.Element {
  const t = useT()
  const uniquePresets = useMemo(() => {
    const seen = new Set<string>()
    return presets.filter(item => {
      if (seen.has(item.value)) return false
      seen.add(item.value)
      return true
    })
  }, [presets])

  return (
    <div className="media-preset-field">
      <input
        className="field__input"
        aria-label={ariaLabel}
        disabled={disabled}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onSubmit}
      />
      <div className="chip-row media-preset-field__chips">
        {uniquePresets.map((preset) => {
          const active = value.trim() === preset.value
          return (
            <button
              key={preset.value}
              type="button"
              className={`chip${active ? ' chip--active' : ''}`}
              disabled={disabled}
              aria-pressed={active}
              onClick={() => onChange(active ? '' : preset.value)}
            >
              {preset.label}
            </button>
          )
        })}
        {value.trim() ? (
          <button
            type="button"
            className="chip"
            disabled={disabled}
            onClick={() => onChange('')}
          >
            {t('models.form.clear')}
          </button>
        ) : null}
      </div>
    </div>
  )
}

interface ExtraParamsRowProps {
  value: string
  disabled?: boolean
  placeholder: string
  onChange: (value: string) => void
}

function ExtraParamsRow({ value, disabled, placeholder, onChange }: ExtraParamsRowProps): JSX.Element {
  const t = useT()
  return (
    <ModelFormRow label={t('models.form.mediaExtra.jsonLabel')} top>
      <textarea
        className="field__input media-extra-params-input"
        aria-label={t('models.form.mediaExtra.jsonAria')}
        rows={3}
        disabled={disabled}
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
      />
    </ModelFormRow>
  )
}
