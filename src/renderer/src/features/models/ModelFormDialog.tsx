import { ErrorText } from '@renderer/ui/ErrorText'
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
import { Dialog } from '@renderer/ui/Dialog'
import { Icon } from '@renderer/ui/icons'
import { useMotionDismiss } from '@renderer/ui/MotionPresence'
import { Select } from '@renderer/ui/Select'
import { Segmented, SettingsContent, SettingsGroup, Toggle } from '../settings/SettingsGroup'
import { ContextWindowInput } from './ContextWindowInput'
import { ModelCatalogRow } from './ModelCatalogRow'
import { MediaPresetInput, mediaAspectPresets, mediaQualityPresets, mediaTextPresets } from './MediaPresetInput'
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
      initial.displayName = name ? `${name} 副本` : ''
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
  const aspectProblem = dimensionProblem?.field === 'aspectRatio' ? dimensionProblem.message : undefined
  const resolutionProblem = dimensionProblem?.field === 'resolution' ? dimensionProblem.message : undefined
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
    else setError('模型列表刷新失败，请稍后重试。')
  }

  // 表单校验：与服务端规则保持一致，提前拦截避免无谓请求
  const needsProvider = !isEdit && !form.provider
  const identityHint = needsProvider ? '请先选择供应商' : !form.modelId.trim() ? '请填写模型 ID' : null
  const validation = useMemo((): string | null => {
    if (identityHint) return identityHint
    if (hostProblem) return hostProblem
    if (isGatewayEdit) {
      if (form.displayName.trim().length > 128 || /[\u0000-\u001f\u007f]/.test(form.displayName)) {
        return '显示名称须为 0–128 个字符，不能包含控制字符。'
      }
      try {
        if (gatewayChat) validateChatCapabilityForm(form)
        else buildMediaConfigFromForm(form, editingModel)
      } catch (error) {
        return error instanceof Error ? error.message : gatewayChat ? '能力与参数配置无效' : '默认参数配置无效'
      }
      return null
    }
    if (!form.baseUrl.trim()) return '请填写接口地址'
    try {
      const url = new URL(form.baseUrl.trim())
      if (url.protocol !== 'https:' && url.protocol !== 'http:')
        return '接口地址必须是 http(s) 链接'
    } catch {
      return '接口地址格式不正确'
    }
    try {
      draftModelCredentials(form, credentialModel)
      if (copySource && !form.apiKey.trim() && !form.headersOnly && normalizeEndpoint(form.baseUrl) !== normalizeEndpoint(copySource.baseUrl)) {
        return '复制模型时修改了接口地址，请重新填写 API Key。'
      }
      if (chatModel) validateChatCapabilityForm(form)
      else buildMediaConfigFromForm(form, editingModel)
    } catch (error) {
      return error instanceof Error ? error.message : '连接配置无效'
    }
    return null
  }, [form, credentialModel, editingModel, copySource, identityHint, chatModel, isGatewayEdit, gatewayChat, hostProblem])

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
          ? '当前引擎不支持编辑此网关模型的参数配置。请更新配套引擎后重试。'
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
            : '自动识别'

  const authSummaryLabel = form.headersOnly
    ? '仅请求头'
    : imageModel && form.apiFormat === 'anthropic'
      ? 'x-api-key'
      : 'API Key'

  const protocolSummary = chatModel
    ? `${apiFormatShortLabel} · ${authSummaryLabel}${form.requestHeaders.length ? ` · +${form.requestHeaders.length} 头` : ''}`
    : imageModel
      ? `${responses ? 'Responses 工具' : 'Images API'} · ${authSummaryLabel}${form.requestHeaders.length ? ` · +${form.requestHeaders.length} 头` : ''}`
      : videoModel
        ? 'fal 队列'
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

  const customMediaExtraCount = [
    imageModel ? form.imageSeed : videoModel ? form.videoSeed : audioModel ? form.audioSeed : '',
    form.mediaExtraParams
  ].filter(v => v.trim()).length

  const protocolOpen = protocolOpenTouched ?? (
    imageModel ||
    Boolean(hostProblem || videoTaskProblem) ||
    form.apiFormat !== 'auto' ||
    form.headersOnly ||
    form.requestHeaders.length > 0 ||
    Boolean(credentialModel?.extraHeaderNames?.length)
  )

  const advancedOpen = advancedOpenTouched ?? (
    catalog ||
    isGatewayEdit ||
    Boolean(aspectProblem || resolutionProblem) ||
    (chatModel ? customChatParamCount > 0 : customMediaExtraCount > 0)
  )

  const coreFooterCaption = isCopy
    ? `复制自「${copySource?.displayName?.trim() || copySource?.modelId}」。保存时会新建一条记录，并沿用原模型已保存的密钥${copySource?.extraHeaderNames?.length ? '和自定义请求头' : ''}；留空 API Key 表示沿用。`
    : repairingCredential
      ? '原密钥无法使用。填写新的 API Key 后保存，即可继续使用这个模型。'
      : imageModel
        ? `填写支持 ${responses ? '/responses 出图工具' : '/images/generations'} 的 API 前缀；自建网关可选「自定义」。`
        : videoModel
          ? '填写 fal 队列服务前缀（如 https://queue.fal.run）；在画布视频节点中按选定帧生成视频片段。'
          : audioModel
            ? form.audioProtocol === 'fal-queue'
              ? '填写 fal 队列服务前缀，例如 https://queue.fal.run 或兼容的本机网关地址。'
              : form.audioProtocol === 'elevenlabs-tts'
                ? '填写 ElevenLabs API 前缀，例如 https://api.elevenlabs.io/v1。'
                : '填写支持 /audio/transcriptions 的 API 前缀，例如 https://api.openai.com/v1。'
            : [providerMeta?.hint ?? (needsProvider ? '自建网关可选「自定义」' : ''), '支持公网、内网和本机的 http(s) 模型接口。'].filter(Boolean).join(' · ')

  const detectButton = !isGatewayEdit && chatModel ? (
    <button
      type="button"
      className="mf-link-btn"
      disabled={saving || Boolean(identityHint)}
      title={identityHint ?? '根据模型资料推断，不调用供应商'}
      onClick={() => void runDetect()}
    >
      检测能力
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
              ? '输入新的 API Key'
              : isEdit
                ? `留空不修改（当前 ${editingModel?.apiKey || '未设置'}）`
                : isCopy
                  ? `留空沿用（当前 ${copySource?.apiKey || '未设置'}）`
                  : '输入 API Key'
          }
          onChange={(event) => patch({ apiKey: event.target.value })}
          onKeyDown={submitOnEnter}
        />
        <button
          type="button"
          className="mf-input-eye"
          disabled={saving}
          aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}
          title={showApiKey ? '隐藏 API Key' : '显示 API Key'}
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
      title={isEdit ? '编辑模型' : isCopy ? '复制模型' : '添加模型'}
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
                    (chatModel
                      ? '会向供应商发送一条测试消息，可能产生费用'
                      : videoModel
                        ? '仅做只读端点探测，不发起付费视频生成'
                        : audioModel
                          ? '仅查询只读音色列表或模型信息，不发起付费音频生成'
                          : '只查询模型信息，不生成图片')
                  }
                  onClick={() => void runTest()}
                >
                  {testing ? '测试中…' : '测试连接'}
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
                    <span className="mf-test-status__text">连接未通过</span>
                  </span>
                ) : null}
              </>
            ) : null}
          </div>
          <div className="model-form__primary-actions">
            <button type="button" className="btn" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={saving || hasConflict || Boolean(validation)}
              title={hasConflict ? MODEL_CONFLICT_MESSAGE : validation ?? undefined}
              onClick={() => void save()}
            >
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </>
      }
      onClose={onClose}
    >
      {isGatewayEdit ? (
        <ModelFormGroup
          title="基本信息"
          footer={`${editingModel?.displayName?.trim() || editingModel?.modelId} · ${editingModel?.provider.replace(/^gateway:/, '')}（仅编辑此模型自身的参数，不改变所属网关的地址和凭据）`}
        >
          <ModelFormRow label="显示名称">
            <input
              ref={displayNameInput}
              className="field__input"
              value={form.displayName}
              aria-label="显示名称"
              disabled={saving}
              placeholder="可选，留空则显示模型 ID"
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
          advancedOpen={advancedOpen}
          advancedSummary={customChatParamCount ? `已自定义 ${customChatParamCount} 项` : '全部默认'}
          onToggleAdvanced={() => setAdvancedOpenTouched(!advancedOpen)}
          onPatch={patch}
          onSubmit={submitOnEnter}
        />
      ) : null}

      {gatewayMedia && imageModel ? (
        <ModelFormGroup title="出图路由">
          <ModelFormRow label="出图方式">
            <Select
              className="sg__select-field"
              panelClassName="model-form__popover"
              ariaLabel="出图方式"
              disabled={saving}
              value={responses ? 'responses' : 'images'}
              options={imageProtocolOptions}
              onChange={value => patch({ imageHostModel: value === 'responses' ? form.imageHostModel ?? editingModel?.imageHostModel ?? '' : null })}
            />
          </ModelFormRow>
          {responses ? (
            <ModelFormRow label="调用模型">
              <input
                className="field__input mf-input--mono"
                aria-label="调用模型 ID"
                aria-describedby={hostHintId}
                aria-invalid={Boolean(hostProblem && form.imageHostModel) || undefined}
                required
                value={form.imageHostModel ?? ''}
                disabled={saving}
                placeholder="对话模型 ID"
                onChange={event => patch({ imageHostModel: event.target.value })}
                onKeyDown={submitOnEnter}
              />
            </ModelFormRow>
          ) : null}
        </ModelFormGroup>
      ) : null}
      {gatewayMedia && imageModel && responses ? (
        <p id={hostHintId} className="mf-footer">{hostProblem || '此网关中支持 image_generation 工具的对话模型。'}</p>
      ) : null}

      {gatewayChat && error ? <div role="alert" className="notice notice--error"><ErrorText message={error} /></div> : null}

      {!isGatewayEdit ? <>
        {/* Top full-width Model Kind Segmented Control */}
        <div className="mf-kind-bar">
          <Segmented<ModelKind>
            ariaLabel="模型类型"
            disabled={isEdit || saving}
            value={kind}
            options={[
              { value: 'chat', label: '对话' },
              { value: 'image', label: '图像' },
              { value: 'video', label: '视频' },
              { value: 'audio', label: '音频' }
            ]}
            onChange={modelKind => patch({ modelKind })}
          />
        </div>

        {/* Group 1: Core Connection Info (zero-scroll first screen) */}
        <ModelFormGroup footer={coreFooterCaption}>
          <ModelFormRow label="供应商">
            <Select
              className="sg__select-field"
              panelClassName="model-form__popover"
              id={providerSelectId}
              ariaLabel="供应商"
              triggerLabel={form.provider ? undefined : isEdit ? '未设置' : '选择供应商'}
              value={form.provider}
              disabled={isEdit || saving}
              options={PROVIDERS
                .filter(item => !item.kinds || item.kinds.includes(kind) || (isEdit && item.value === form.provider))
                .map((item) => ({ value: item.value, label: item.label }))}
              onChange={changeProvider}
            />
          </ModelFormRow>

          <ModelFormRow label={videoModel || (audioModel && form.audioProtocol === 'fal-queue') ? '端点 / 模型 ID' : '模型 ID'}>
            <input
              ref={modelIdInput}
              className="field__input mf-input--mono"
              value={form.modelId}
              placeholder={
                videoModel
                  ? '例如 fal-ai/veo3.1/image-to-video'
                  : audioModel
                    ? form.audioProtocol === 'fal-queue'
                      ? '例如 minimax/music-3'
                      : form.audioProtocol === 'openai-audio-transcription'
                        ? '例如 whisper-1'
                        : '例如 eleven_multilingual_v2'
                    : '供应商提供的模型 ID'
              }
              aria-label="模型 ID"
              aria-invalid={hasConflict || undefined}
              aria-describedby={hasConflict ? conflictId : undefined}
              disabled={isEdit || saving}
              onChange={(event) => patch({ modelId: event.target.value })}
              onKeyDown={submitOnEnter}
            />
          </ModelFormRow>

          <ModelFormRow label="显示名称">
            <input
              ref={displayNameInput}
              className="field__input"
              value={form.displayName}
              aria-label="显示名称"
              disabled={saving}
              placeholder="可选，留空则显示模型 ID"
              onChange={(event) => patch({ displayName: event.target.value })}
              onKeyDown={submitOnEnter}
            />
          </ModelFormRow>

          {imageModel ? (
            <ModelFormRow label="出图方式">
              <Select
                className="sg__select-field"
                panelClassName="model-form__popover"
                ariaLabel="出图方式"
                disabled={saving}
                value={responses ? 'responses' : 'images'}
                options={imageProtocolOptions}
                onChange={value => patch({ imageHostModel: value === 'responses' ? form.imageHostModel ?? editingModel?.imageHostModel ?? '' : null })}
              />
            </ModelFormRow>
          ) : null}

          {imageModel && responses ? (
            <ModelFormRow label="调用模型">
              <input
                className="field__input mf-input--mono"
                aria-label="调用模型 ID"
                aria-describedby={hostHintId}
                aria-invalid={Boolean(hostProblem && form.imageHostModel) || undefined}
                required
                value={form.imageHostModel ?? ''}
                disabled={saving}
                placeholder="支持 image_generation 工具的对话模型 ID"
                onChange={event => patch({ imageHostModel: event.target.value })}
                onKeyDown={submitOnEnter}
              />
            </ModelFormRow>
          ) : null}

          {videoModel ? (
            <ModelFormRow label="协议与任务">
              <Select
                className="sg__select-field"
                panelClassName="model-form__popover"
                ariaLabel="视频任务"
                ariaDescribedBy={videoTaskHintId}
                ariaInvalid={Boolean(videoTaskProblem) || undefined}
                disabled={saving}
                value={form.videoOperation}
                options={[
                  { value: 'image-to-video', label: 'fal 队列 · 图生视频' },
                  { value: 'text-to-video', label: 'fal 队列 · 文生视频' },
                  { value: 'first-last-frame-to-video', label: 'fal 队列 · 首尾帧生视频' }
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
            <ModelFormRow label="协议与任务">
              <Select
                className="sg__select-field"
                panelClassName="model-form__popover"
                ariaLabel="音频协议"
                disabled={saving}
                value={form.audioProtocol}
                options={[
                  { value: 'elevenlabs-tts', label: 'ElevenLabs · 语音合成（Speech）' },
                  { value: 'openai-audio-transcription', label: 'OpenAI · 音频转写（Transcriptions）' },
                  { value: 'fal-queue', label: 'fal 队列 · 音乐生成（Text-to-Music）' }
                ]}
                onChange={(value) => {
                  if (value === 'elevenlabs-tts' || value === 'openai-audio-transcription' || value === 'fal-queue') {
                    patch({ audioProtocol: value as AudioProtocol })
                  }
                }}
              />
            </ModelFormRow>
          ) : null}

          <ModelFormRow label="接口地址">
            <input
              className="field__input mf-input--mono"
              value={form.baseUrl}
              aria-label="接口地址"
              disabled={saving}
              placeholder="输入完整的 http(s) 接口地址"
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
                      编辑已有模型
                    </button>
                  ) : null}
                  <button type="button" className="btn btn--sm" disabled={loading || saving} onClick={() => void refreshConflicts()}>
                    {loading ? '刷新中…' : '刷新模型列表'}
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
            advancedOpen={advancedOpen}
            advancedSummary={customChatParamCount ? `已自定义 ${customChatParamCount} 项` : '全部默认'}
            onToggleAdvanced={() => setAdvancedOpenTouched(!advancedOpen)}
            onPatch={patch}
            onSubmit={submitOnEnter}
            renderProtocolDisclosure={
              <ModelFormDisclosure
                title="协议、鉴权与请求头"
                summary={protocolSummary}
                open={protocolOpen}
                onToggle={() => setProtocolOpenTouched(!protocolOpen)}
              >
                <ModelFormRow label="API 格式">
                  <Select
                    className="sg__select-field"
                    panelClassName="model-form__popover"
                    ariaLabel="API 格式"
                    value={form.apiFormat}
                    disabled={saving}
                    options={[
                      { value: 'auto', label: '自动识别' },
                      { value: 'openai', label: 'OpenAI', description: 'Chat Completions 格式' },
                      { value: 'openai-responses', label: 'OpenAI Responses', description: 'Responses 格式（推荐用于推理模型）' },
                      { value: 'google', label: 'Google / Gemini', description: 'Gemini 原生格式（generateContent）' },
                      { value: 'anthropic', label: 'Anthropic', description: 'Messages 格式' }
                    ]}
                    onChange={(value) => {
                      if (value === 'auto' || value === 'openai' || value === 'openai-responses' || value === 'google' || value === 'anthropic') patch({ apiFormat: value })
                    }}
                  />
                </ModelFormRow>
                <ModelFormRow label="鉴权方式">
                  <Select
                    className="sg__select-field"
                    panelClassName="model-form__popover"
                    ariaLabel="鉴权方式"
                    value={form.headersOnly ? 'headers' : 'api-key'}
                    disabled={saving}
                    options={[
                      { value: 'api-key', label: 'API Key' },
                      { value: 'headers', label: '仅自定义请求头' }
                    ]}
                    onChange={(value) => {
                      if (value === 'headers') patch({ headersOnly: true, apiKey: '' })
                      else if (value === 'api-key') patch({ headersOnly: false })
                    }}
                  />
                </ModelFormRow>
                {(allowsHeaders || form.requestHeaders.length > 0) ? (
                  <div className="mf-row mf-row--stack">
                    <div className="model-form__headers" role="group" aria-label="自定义请求头">
                      <div className="mf-headers-head">
                        <span className="mf-row__label">自定义请求头</span>
                        {allowsHeaders ? (
                          <button
                            type="button"
                            className="btn btn--sm"
                            disabled={saving || form.requestHeaders.length >= imageHeaderLimit}
                            onClick={() => patch({ requestHeaders: [...form.requestHeaders, { id: nextHeaderId.current++, name: '', value: '' }] })}
                          >
                            添加请求头
                          </button>
                        ) : null}
                      </div>
                      {form.requestHeaders.map((row, index) => (
                        <div key={row.id} className="model-form__header">
                          <input
                            className="field__input"
                            aria-label={`请求头名称 ${index + 1}`}
                            placeholder="请求头名称"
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
                            aria-label={`请求头值 ${index + 1}`}
                            type="password"
                            autoComplete="off"
                            placeholder={row.saved ? '留空保留原值' : '请求头值'}
                            value={row.value}
                            disabled={saving}
                            onChange={event => patch({ requestHeaders: form.requestHeaders.map(item => item.id === row.id ? { ...item, value: event.target.value } : item) })}
                            onKeyDown={submitOnEnter}
                          />
                          <button
                            type="button"
                            className="btn btn--sm"
                            aria-label={`移除请求头 ${index + 1}`}
                            disabled={saving}
                            onClick={() => patch({ requestHeaders: form.requestHeaders.filter(item => item.id !== row.id) })}
                          >
                            移除
                          </button>
                        </div>
                      ))}
                      <div className="mf-row__desc">
                        {form.headersOnly && isEdit && editingModel?.apiKey
                          ? '保存后将清除原有 API Key，仅发送配置的自定义请求头。'
                          : '随请求一并发送给上游接口。已保存的值不会显示，留空将保留原值。'}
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
            <ModelFormGroup title="图像默认参数" footer="预设随画幅变化；留空项由供应商或模型默认决定。">
              <ModelFormRow label="默认画幅" top>
                <MediaPresetInput
                  ariaLabel="图像默认画幅"
                  value={form.imageAspectRatio}
                  placeholder="例如 16:9 / 1:1 / 21:9"
                  disabled={saving}
                  presets={mediaAspectPresets(['auto', ...MEDIA_ASPECT_RATIOS])}
                  problem={aspectProblem}
                  onChange={(imageAspectRatio) => patch({ imageAspectRatio })}
                  onSubmit={submitOnEnter}
                />
              </ModelFormRow>
              <ModelFormRow label="像素尺寸" top>
                <MediaPresetInput
                  ariaLabel="图像像素尺寸"
                  value={form.imageSize}
                  placeholder="输入宽×高或选择预设"
                  disabled={saving}
                  presets={[...mediaTextPresets(['auto']), ...mediaPixelPresets(form.imageAspectRatio)]}
                  problem={resolutionProblem}
                  onChange={(imageSize) => patch({ imageSize })}
                  onSubmit={submitOnEnter}
                />
              </ModelFormRow>
              <ModelFormRow label="默认画质" top>
                <MediaPresetInput
                  ariaLabel="图像默认画质"
                  value={form.imageQuality}
                  placeholder="例如 high / medium / standard"
                  disabled={saving}
                  presets={mediaQualityPresets(['low', 'medium', 'high', 'hd', 'standard'])}
                  onChange={(imageQuality) => patch({ imageQuality })}
                  onSubmit={submitOnEnter}
                />
              </ModelFormRow>
            </ModelFormGroup>

            <ModelFormDisclosure
              title="密钥发送方式与请求头"
              summary={protocolSummary}
              open={protocolOpen}
              onToggle={() => setProtocolOpenTouched(!protocolOpen)}
            >
              <ModelFormRow label="密钥发送方式">
                <Select
                  className="sg__select-field"
                  panelClassName="model-form__popover"
                  ariaLabel="密钥发送方式"
                  value={form.headersOnly ? 'headers' : form.apiFormat === 'anthropic' ? 'anthropic' : 'openai'}
                  disabled={saving}
                  options={[
                    { value: 'openai', label: 'Bearer' },
                    { value: 'anthropic', label: 'x-api-key' },
                    ...(images ? [{ value: 'headers', label: '仅自定义请求头' }] : [])
                  ]}
                  onChange={value => {
                    if (value === 'headers') patch({ headersOnly: true, apiKey: '' })
                    else if (value === 'openai' || value === 'anthropic') patch({ apiFormat: value, headersOnly: false })
                  }}
                />
              </ModelFormRow>
              {(allowsHeaders || form.requestHeaders.length > 0) ? (
                <div className="mf-row mf-row--stack">
                  <div className="model-form__headers" role="group" aria-label="自定义请求头">
                    <div className="mf-headers-head">
                      <span className="mf-row__label">自定义请求头</span>
                      {allowsHeaders ? (
                        <button
                          type="button"
                          className="btn btn--sm"
                          disabled={saving || form.requestHeaders.length >= imageHeaderLimit}
                          onClick={() => patch({ requestHeaders: [...form.requestHeaders, { id: nextHeaderId.current++, name: '', value: '' }] })}
                        >
                          添加请求头
                        </button>
                      ) : null}
                    </div>
                    {form.requestHeaders.map((row, index) => (
                      <div key={row.id} className="model-form__header">
                        <input
                          className="field__input"
                          aria-label={`请求头名称 ${index + 1}`}
                          placeholder="请求头名称"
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
                          aria-label={`请求头值 ${index + 1}`}
                          type="password"
                          autoComplete="off"
                          placeholder={row.saved ? '留空保留原值' : '请求头值'}
                          value={row.value}
                          disabled={saving}
                          onChange={event => patch({ requestHeaders: form.requestHeaders.map(item => item.id === row.id ? { ...item, value: event.target.value } : item) })}
                          onKeyDown={submitOnEnter}
                        />
                        <button
                          type="button"
                          className="btn btn--sm"
                          aria-label={`移除请求头 ${index + 1}`}
                          disabled={saving}
                          onClick={() => patch({ requestHeaders: form.requestHeaders.filter(item => item.id !== row.id) })}
                        >
                          移除
                        </button>
                      </div>
                    ))}
                    <div className="mf-row__desc">
                      {form.headersOnly && isEdit && editingModel?.apiKey
                        ? '保存后将清除原有 API Key，只发送配置的自定义请求头。'
                        : '作为自定义 HTTP 请求头随请求一并发送给上游接口。已保存的值不会显示，留空将保留原值。'}
                    </div>
                  </div>
                </div>
              ) : null}
            </ModelFormDisclosure>

            <ModelFormDisclosure
              title="扩展参数与随机种子"
              summary={customMediaExtraCount ? `已自定义 ${customMediaExtraCount} 项` : '全部默认'}
              open={advancedOpen}
              onToggle={() => setAdvancedOpenTouched(!advancedOpen)}
            >
              <ModelFormRow label="随机种子">
                <input
                  className="field__input mf-input--mono"
                  aria-label="图像随机种子"
                  disabled={saving}
                  value={form.imageSeed}
                  placeholder="可选，例如 42"
                  onChange={(event) => patch({ imageSeed: event.target.value })}
                  onKeyDown={submitOnEnter}
                />
              </ModelFormRow>
              <ExtraParamsRow
                value={form.mediaExtraParams}
                disabled={saving}
                placeholder='例如 {"style": "vivid", "guidance_scale": 7.5}'
                onChange={(mediaExtraParams) => patch({ mediaExtraParams })}
              />
            </ModelFormDisclosure>
          </>
        ) : null}

        {videoModel ? (() => {
          const constraints = VIDEO_OPERATION_CONSTRAINTS[form.videoOperation]
          return (
            <>
              <ModelFormGroup title="视频默认参数" footer="预设端点须与视频任务对应；参数在执行时可按画布节点覆盖。">
                <ModelFormRow label="默认时长" top>
                  <MediaPresetInput
                    ariaLabel="视频默认时长"
                    value={form.videoDuration}
                    placeholder="例如 4s / 5s / 6s / 8s / 10s"
                    disabled={saving}
                    presets={mediaTextPresets([...constraints.durations, '5s', '10s'])}
                    onChange={(videoDuration) => patch({ videoDuration })}
                    onSubmit={submitOnEnter}
                  />
                </ModelFormRow>
                <ModelFormRow label="默认画幅" top>
                  <MediaPresetInput
                    ariaLabel="视频默认画幅"
                    value={form.videoAspectRatio}
                    placeholder="例如 16:9 / 9:16 / auto / 21:9"
                    disabled={saving}
                    presets={mediaAspectPresets([...constraints.aspectRatios, ...MEDIA_ASPECT_RATIOS])}
                    problem={aspectProblem}
                    onChange={(videoAspectRatio) => patch({ videoAspectRatio })}
                    onSubmit={submitOnEnter}
                  />
                </ModelFormRow>
                <ModelFormRow label="默认清晰度" top>
                  <MediaPresetInput
                    ariaLabel="视频默认清晰度"
                    value={form.videoResolution}
                    placeholder="例如 720p，或选择匹配画幅的尺寸"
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
                <ModelFormRow label="视频原声">
                  <Segmented<'default' | 'off' | 'on'>
                    ariaLabel="视频原声"
                    disabled={saving}
                    value={form.videoGenerateAudio === null ? 'default' : form.videoGenerateAudio ? 'on' : 'off'}
                    options={[
                      { value: 'default', label: '不指定' },
                      { value: 'off', label: '关闭' },
                      { value: 'on', label: '开启' }
                    ]}
                    onChange={(v) => patch({ videoGenerateAudio: v === 'default' ? null : v === 'on' })}
                  />
                </ModelFormRow>
              </ModelFormGroup>
              <ModelFormDisclosure
                title="扩展参数与随机种子"
                summary={customMediaExtraCount ? `已自定义 ${customMediaExtraCount} 项` : '全部默认'}
                open={advancedOpen}
                onToggle={() => setAdvancedOpenTouched(!advancedOpen)}
              >
                <ModelFormRow label="随机种子">
                  <input
                    className="field__input mf-input--mono"
                    aria-label="视频随机种子"
                    disabled={saving}
                    value={form.videoSeed}
                    placeholder="可选，例如 42"
                    onChange={(event) => patch({ videoSeed: event.target.value })}
                    onKeyDown={submitOnEnter}
                  />
                </ModelFormRow>
                <ExtraParamsRow
                  value={form.mediaExtraParams}
                  disabled={saving}
                  placeholder='例如 {"cfg_scale": 0.7, "negative_prompt": "blurry"}'
                  onChange={(mediaExtraParams) => patch({ mediaExtraParams })}
                />
              </ModelFormDisclosure>
            </>
          )
        })() : null}

        {audioModel ? (
          <>
            <ModelFormGroup
              title="音频默认参数"
              footer={
                form.audioProtocol === 'elevenlabs-tts'
                  ? probedVoices.length
                    ? `已从账号拉取 ${probedVoices.length} 个音色，可直接选用或手动填写 voice_id。`
                    : '点击「测试连接」可免费拉取当前账号可用音色列表，或直接填写 voice_id。'
                  : '留空项由供应商接口默认决定，调用时可按需覆盖。'
              }
            >
              {form.audioProtocol === 'fal-queue' ? (
                <>
                  <ModelFormRow label="默认时长" top>
                    <MediaPresetInput
                      ariaLabel="音乐默认时长"
                      value={form.audioDuration}
                      placeholder="留空不指定，例如 10s / 30s / 60s"
                      disabled={saving}
                      presets={mediaTextPresets(['10s', '30s', '60s'])}
                      onChange={(audioDuration) => patch({ audioDuration })}
                      onSubmit={submitOnEnter}
                    />
                  </ModelFormRow>
                  <ModelFormRow label="输出格式" top>
                    <MediaPresetInput
                      ariaLabel="音乐输出格式"
                      value={form.audioOutputFormat}
                      placeholder="留空不指定，例如 mp3 / wav / flac"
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
                </>
              ) : form.audioProtocol === 'elevenlabs-tts' ? (
                <>
                  <ModelFormRow label="默认音色 ID" top>
                    <MediaPresetInput
                      ariaLabel="默认音色 ID"
                      disabled={saving}
                      value={form.audioVoiceId}
                      placeholder={probedVoices.length ? '输入音色 ID 或选择音色' : '例如 21m00Tcm4TlvDq8ikWAM'}
                      presets={probedVoices.map(v => ({ value: v.voiceId, label: v.category ? `${v.name} (${v.category})` : v.name }))}
                      onChange={(audioVoiceId) => patch({ audioVoiceId })}
                      onSubmit={submitOnEnter}
                    />
                  </ModelFormRow>
                  <ModelFormRow label="输出格式" top>
                    <MediaPresetInput
                      ariaLabel="音频输出格式"
                      value={form.audioOutputFormat}
                      placeholder="例如 mp3_44100_128 / wav_44100"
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
                  <ModelFormRow label="默认语言代码">
                    <input
                      className="field__input"
                      aria-label="默认语言代码"
                      disabled={saving}
                      value={form.audioLanguageCode}
                      placeholder="可选，例如 zh / en"
                      onChange={(event) => patch({ audioLanguageCode: event.target.value })}
                      onKeyDown={submitOnEnter}
                    />
                  </ModelFormRow>
                  <ModelFormRow label="默认语速">
                    <input
                      className="field__input"
                      aria-label="默认语速"
                      disabled={saving}
                      value={form.audioSpeed}
                      placeholder="可选，范围 0.1–4.0"
                      onChange={(event) => patch({ audioSpeed: event.target.value })}
                      onKeyDown={submitOnEnter}
                    />
                  </ModelFormRow>
                </>
              ) : (
                <>
                  <ModelFormRow label="默认语言代码">
                    <input
                      className="field__input"
                      aria-label="默认语言代码"
                      disabled={saving}
                      value={form.audioLanguageCode}
                      placeholder="可选，例如 zh / en"
                      onChange={(event) => patch({ audioLanguageCode: event.target.value })}
                      onKeyDown={submitOnEnter}
                    />
                  </ModelFormRow>
                  <ModelFormRow label="返回格式" top>
                    <MediaPresetInput
                      ariaLabel="转写返回格式"
                      value={form.audioResponseFormat}
                      placeholder="例如 verbose_json / json / text / srt"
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
                  <ModelFormRow label="分段时间戳">
                    <Segmented<'default' | 'on' | 'off'>
                      ariaLabel="分段时间戳"
                      disabled={saving}
                      value={form.audioTimestamps === null ? 'default' : form.audioTimestamps ? 'on' : 'off'}
                      options={[
                        { value: 'default', label: '不指定' },
                        { value: 'on', label: '开启' },
                        { value: 'off', label: '关闭' }
                      ]}
                      onChange={(v) => patch({ audioTimestamps: v === 'default' ? null : v === 'on' })}
                    />
                  </ModelFormRow>
                </>
              )}
            </ModelFormGroup>
            <ModelFormDisclosure
              title={form.audioProtocol === 'fal-queue' ? '扩展参数与随机种子' : '自定义额外参数（JSON）'}
              summary={customMediaExtraCount ? `已自定义 ${customMediaExtraCount} 项` : '全部默认'}
              open={advancedOpen}
              onToggle={() => setAdvancedOpenTouched(!advancedOpen)}
            >
              {form.audioProtocol === 'fal-queue' ? (
                <ModelFormRow label="随机种子">
                  <input
                    className="field__input mf-input--mono"
                    aria-label="音乐随机种子"
                    disabled={saving}
                    value={form.audioSeed}
                    placeholder="可选，例如 42"
                    onChange={(event) => patch({ audioSeed: event.target.value })}
                    onKeyDown={submitOnEnter}
                  />
                </ModelFormRow>
              ) : null}
              <ExtraParamsRow
                value={form.mediaExtraParams}
                disabled={saving}
                placeholder={
                  form.audioProtocol === 'fal-queue'
                    ? '例如 {"audio_setting": {"sample_rate": 44100}}'
                    : form.audioProtocol === 'elevenlabs-tts'
                      ? '例如 {"voice_settings": {"stability": 0.5, "similarity_boost": 0.75}}'
                      : '例如 {"temperature": 0, "prompt": "专业术语提示"}'
                }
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
              <SettingsGroup title="推断能力" footer="仅作参考，引擎会在每次请求时自行解析">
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
                      <small className="field__hint">未匹配到已知能力，将按基础模型处理</small>
                    ) : null}
                  </span>
                  <span className="chip-row">
                    {caps.vision ? (
                      <button
                        type="button"
                        className="chip"
                        disabled={saving}
                        title="把推断出的「图像理解」填入上方开关"
                        onClick={() => patch({ vision: true })}
                      >
                        → 填入图片输入
                      </button>
                    ) : null}
                    {caps.thinking ? (
                      <button
                        type="button"
                        className="chip"
                        disabled={saving}
                        title="把推断出的「推理模式」填入上方开关"
                        onClick={() => patch({ thinking: true })}
                      >
                        → 填入思考模式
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
  advancedOpen,
  advancedSummary,
  onToggleAdvanced,
  renderProtocolDisclosure,
  onPatch,
  onSubmit
}: ChatCapabilitiesSectionProps): JSX.Element {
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
              { value: 'auto', label: '自动' },
              { value: 'on', label: '开启' },
              { value: 'off', label: '关闭' }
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
    ? '关闭后不再向模型发送图片。'
    : reportedVision === false
      ? '引擎推断不支持；若上游支持图片输入请开启。'
      : '关闭后不再向此模型发送图片附件。'
  const thinkingHint = catalogRow
    ? '按当前连接支持的协议请求推理。'
    : reportedThinking === false
      ? '引擎推断不支持；若上游支持思考模式请开启。'
      : '按供应商支持的方式请求推理。'
  const toolCallingHint = catalogRow
    ? '关闭后不再向模型下发工具定义。'
    : reportedToolCalling === undefined
      ? '允许模型调用本地工具与外部能力。'
      : reportedToolCalling
        ? '引擎推断支持；关闭可禁止调用工具。'
        : '引擎推断不支持；若上游支持工具调用请开启。'

  return (
    <>
      <ModelFormGroup title="能力开关" action={headerAction}>
        {catalogRow}
        <ModelFormRow label="支持图片输入" description={visionHint} switchLayout>
          {renderCapabilityControl('vision', '图片输入能力', '支持图片输入')}
        </ModelFormRow>
        <ModelFormRow label="思考模式" description={thinkingHint} switchLayout>
          {renderCapabilityControl('thinking', '思考能力', '思考模式')}
        </ModelFormRow>
        <ModelFormRow label="工具调用" description={toolCallingHint} switchLayout>
          {renderCapabilityControl('toolCalling', '工具调用能力', '工具调用')}
        </ModelFormRow>
      </ModelFormGroup>

      {renderProtocolDisclosure}

      <ModelFormDisclosure
        title="运行参数与进阶设置"
        summary={advancedSummary}
        open={advancedOpen}
        onToggle={onToggleAdvanced}
      >
        <ModelFormRow label="上下文窗口">
          <ContextWindowInput
            value={form.contextWindow}
            disabled={saving}
            onChange={(contextWindow) => onPatch({ contextWindow })}
            onSubmit={onSubmit}
          />
        </ModelFormRow>
        <ModelFormRow label="单次最大输出" top>
          <PresetTextInput
            ariaLabel="单次最大输出"
            value={form.maxOutputTokens}
            placeholder={catalogRow ? '留空自动，例如 8192 / 32768' : '留空不限，例如 8192 / 32768'}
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
        <ModelFormRow label="默认温度" top>
          <PresetTextInput
            ariaLabel="默认温度"
            value={form.defaultTemperature}
            placeholder="0–2 之间的小数，留空跟随模型默认"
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
        <ModelFormRow label="默认思考强度" top>
          <PresetTextInput
            ariaLabel="默认思考强度"
            value={form.defaultReasoningEffort}
            placeholder="留空自动，支持手填如 xhigh"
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
        <ModelFormRow label="可选思考档位">
          <input
            className="field__input mf-input--mono"
            aria-label="可选思考档位"
            disabled={saving}
            value={form.supportedReasoningEfforts}
            placeholder="默认 low, high, max"
            spellCheck={false}
            onChange={(event) => onPatch({ supportedReasoningEfforts: event.target.value })}
            onKeyDown={onSubmit}
          />
        </ModelFormRow>
        <ModelFormRow label="ultra 映射档位" top>
          <PresetTextInput
            ariaLabel="ultra 对应的推理档位"
            value={form.ultraReasoningEffort}
            placeholder="留空自动回落，例如 xhigh"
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
        <ModelFormRow label="附加参数 JSON" top>
          <textarea
            className="field__input media-extra-params-input"
            aria-label="附加请求参数 JSON"
            rows={3}
            disabled={saving}
            value={form.chatExtraParams}
            placeholder='例如 {"top_p": 0.9}'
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
            清空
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
  return (
    <ModelFormRow label="额外参数 JSON" top>
      <textarea
        className="field__input media-extra-params-input"
        aria-label="自定义额外参数 JSON"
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
