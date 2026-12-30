import { ErrorText } from '@renderer/ui/ErrorText'
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ChangeEvent, type JSX, type ReactNode } from 'react'
import { useApp } from '@renderer/core/app-context'
import { getModelState, refreshModels, removeGatewayModel, removeModel, reorderModels, useModels } from '@renderer/core/engine/model-store'
import { isLegacyCatalogCredentialError, isSelectableModel, resolveCatalogModel, selectionValue } from '@renderer/core/engine/model-selection'
import { testModel, type EngineModel } from '@renderer/core/engine/models'
import {
  MEDIA_DELEGATE_SETTINGS_KEY,
  canDelegateImages,
  canDelegateMediaSlot,
  mediaDelegateSlotOf,
  resolveDefaultAudioMusicModel,
  resolveDefaultAudioTranscriptionModel,
  resolveDefaultAudioTtsModel,
  resolveDefaultImageModel,
  resolveDefaultVideoModel,
  type MediaDelegateSlot
} from '@renderer/core/engine/image-delegate'
import { requireImageFeature } from '@renderer/core/engine/model-settings-request'
import { assertEngineSource, getEngineSource, getEngineStorageKey, subscribeEngineSource } from '@renderer/core/engine/source'
import { useT } from '@renderer/core/i18n'
import { audioModelRole, groupModelsByKind, isChatModel, isImageModel, modelKindOf, type AudioMediaConfig, type ImageEngineFeature, type ImageMediaConfig, type ModelKind, type ModelVerificationLevel, type VideoMediaConfig } from '@shared/model-kind'
import { Icon } from '@renderer/ui/icons'
import { Spinner } from '@renderer/ui/ui-primitives'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { InlineNotice, useDismissedValue } from '@renderer/ui/InlineNotice'
import { Select } from '@renderer/ui/Select'
import { SettingsContent, SettingsGroup, SettingsRow } from '../settings/SettingsGroup'
import type { SessionController } from '../sessions/session-presentation'
import { SessionMediaDelegateSettings } from './SessionMediaDelegateSettings'
import { ModelFormDialog } from './ModelFormDialog'
import { GATEWAY_BATCH_TEST_CONCURRENCY, modelConnectionError, modelConnectionFeedback, runWithConcurrency, type ModelConnectionFeedback } from './model-connection-feedback'
import { ModelGatewayImportDialog } from './ModelGatewayImportDialog'
import { readGatewayImportFile, readPickedModelCatalog, type ModelGatewayImportFile } from './model-gateway-import-file'
import '../settings/settings-pages.css'

type TranslateFn = ReturnType<typeof useT>

function imageRouteLabel(t: TranslateFn, model: EngineModel): string {
  const base = model.imageHostModel ? t('models.settings.route.responsesHost', { host: model.imageHostModel }) : 'Images API'
  const cfg = model.mediaConfig as ImageMediaConfig | null | undefined
  return [base, cfg?.size || cfg?.aspectRatio, cfg?.quality ? t('models.settings.route.quality', { quality: cfg.quality }) : ''].filter(Boolean).join(' · ')
}

function verificationBadgeText(t: TranslateFn, level: ModelVerificationLevel | undefined, kind: ReturnType<typeof modelKindOf>): { text: string; title: string } {
  if (level === 'live_tested') {
    const nounKey = kind === 'image' ? 'models.settings.verify.noun.image'
      : kind === 'video' ? 'models.settings.verify.noun.video'
        : kind === 'audio' ? 'models.settings.verify.noun.audio'
          : 'models.settings.verify.noun.chat'
    return { text: t('models.settings.verify.liveTested', { noun: t(nounKey) }), title: t('models.settings.verify.liveTestedTitle') }
  }
  if (level === 'connection_verified') {
    return { text: t('models.settings.verify.connected'), title: t('models.settings.verify.connectedTitle') }
  }
  return { text: t('models.settings.verify.inferred'), title: t('models.settings.verify.inferredTitle') }
}

function ModelRowLabel({ model }: { model: EngineModel }): JSX.Element {
  const t = useT()
  const badge = verificationBadgeText(t, model.verificationLevel, modelKindOf(model))
  return (
    <>
      {model.displayName?.trim() || model.modelId}
      <span className="model-row__provider">{model.provider}</span>
      <span
        className="model-row__provider"
        title={badge.title}
        data-verification-level={model.verificationLevel ?? 'inferred'}
      >
        {badge.text}
      </span>
    </>
  )
}

function mediaUnavailableReason(t: TranslateFn, model: EngineModel, slot: MediaDelegateSlot): string | undefined {
  if (model.isEnabled === false) return t('models.settings.media.disabled')
  if (model.credentialStatus === 'unavailable') return t('models.settings.media.credential')
  if (!canDelegateMediaSlot(model, slot)) return t('models.settings.media.updateEngine')
  return undefined
}

function mediaDelegateCopy(t: TranslateFn, slot: MediaDelegateSlot) {
  const key = slot === 'audio-tts' ? 'audioTts' : slot === 'audio-transcription' ? 'audioTranscription' : slot === 'audio-music' ? 'audioMusic' : slot
  return {
    currentTitle: t(`models.settings.delegate.${key}.currentTitle`),
    chooseTitle: t(`models.settings.delegate.${key}.chooseTitle`),
    currentAria: t(`models.settings.delegate.${key}.currentAria`),
    chooseAria: t(`models.settings.delegate.${key}.chooseAria`),
    unavailableError: t(`models.settings.delegate.${key}.unavailableError`),
    saveError: t(`models.settings.delegate.${key}.saveError`)
  }
}

/**
 * 多媒体默认连接的单选框。
 *
 * 每个槽位只能有一个默认，所以用单选组（同 slot 同名）表达互斥：
 * 选中某行即抢占默认位置，其余行自动取消，不需要再维护“关闭”分支。
 */
function MediaDelegateSwitch({
  model,
  slot,
  current,
  disabled,
  waiting,
  onChoose
}: {
  model: EngineModel
  slot: MediaDelegateSlot
  current: boolean
  disabled: boolean
  waiting: boolean
  onChoose: () => void
}): JSX.Element {
  const t = useT()
  const name = model.displayName?.trim() || model.modelId
  const reason = mediaUnavailableReason(t, model, slot)
  const copy = mediaDelegateCopy(t, slot)
  const title = reason || (current ? copy.currentTitle : copy.chooseTitle)
  const ariaLabel = reason
    ? t('models.settings.delegate.radioAriaWithReason', {
      action: current ? copy.currentAria : copy.chooseAria,
      name,
      provider: model.provider.replace(/^gateway:/, ''),
      reason
    })
    : t('models.settings.delegate.radioAria', {
      action: current ? copy.currentAria : copy.chooseAria,
      name,
      provider: model.provider.replace(/^gateway:/, '')
    })
  return (
    <span className="model-row__switch" title={title}>
      <input
        type="radio"
        className="model-row__radio"
        name={`media-default-${slot}`}
        checked={current}
        disabled={disabled || !!reason}
        aria-busy={waiting || undefined}
        aria-label={ariaLabel}
        onChange={onChoose}
      />
      <span className="model-row__switch-label" aria-hidden="true">{t('models.settings.defaultBadge')}</span>
    </span>
  )
}

function mediaRouteLabel(t: TranslateFn, model: EngineModel): string {
  const kind = modelKindOf(model)
  if (kind === 'image') return imageRouteLabel(t, model)
  if (kind === 'video') {
    const cfg = model.mediaConfig as VideoMediaConfig | null | undefined
    const op = cfg?.operation === 'first-last-frame-to-video' ? t('models.settings.route.videoFirstLast')
      : cfg?.operation === 'text-to-video' ? t('models.settings.route.videoText')
        : t('models.settings.route.videoImage')
    return [t('models.settings.route.falQueue'), op, cfg?.aspectRatio, cfg?.resolution, cfg?.duration].filter(Boolean).join(' · ')
  }
  if (kind === 'audio') {
    const cfg = model.mediaConfig as AudioMediaConfig | null | undefined
    const role = audioModelRole(model)
    if (role === 'music') {
      return [t('models.settings.route.falMusic'), cfg?.duration, cfg?.outputFormat].filter(Boolean).join(' · ')
    }
    if (role === 'transcription') {
      return [t('models.settings.route.openaiTranscription'), cfg?.responseFormat, cfg?.timestamps ? t('models.settings.route.timestamps') : ''].filter(Boolean).join(' · ')
    }
    return [t('models.settings.route.elevenlabsTts'), cfg?.outputFormat, cfg?.voiceId ? t('models.settings.route.voicePrefix', { id: cfg.voiceId.slice(0, 8) }) : ''].filter(Boolean).join(' · ')
  }
  return ''
}

function GatewayModelRow({ model, children, onEdit, onDelete, batchTesting, state, onTest }: {
  model: EngineModel; children?: ReactNode; onEdit?: () => void; onDelete: () => void
  batchTesting: boolean
  state: { kind: 'idle' | 'testing' } | ModelConnectionFeedback
  onTest: () => void
}): JSX.Element {
  const t = useT()
  const name = model.displayName?.trim() || model.modelId
  const kind = modelKindOf(model)
  const resultId = useId()
  const result = 'message' in state ? state : null
  const slot = mediaDelegateSlotOf(model)
  const unavailable = slot ? mediaUnavailableReason(t, model, slot) : undefined
  return (
    <SettingsRow
      testing={state.kind === 'testing'}
      ariaLabel={t('models.settings.gateway.rowAria', { name, provider: model.provider.slice('gateway:'.length) })}
      label={<>
        <ModelRowLabel model={model} />
        <span className="model-row__details">
          <span className="sg__row-desc">{kind !== 'chat' ? mediaRouteLabel(t, model) : t('models.settings.gateway.badge')} · {model.baseUrl}{unavailable ? ' · ' + unavailable : ''}</span>
          {result ? <span id={resultId} role={result.kind === 'error' ? 'alert' : 'status'} className={`model-row__test-result model-row__test-result--${result.kind}`}>
            <Icon name={result.kind === 'info' ? 'info' : result.kind === 'ok' ? 'check' : 'alert-circle'} size={13} />
            <span>{result.kind === 'error' ? <ErrorText message={result.message} /> : result.message}</span>
          </span> : null}
        </span>
      </>}
    >
      {children}
      {onEdit ? <button type="button" className="btn btn--sm model-row__action" aria-label={t('models.settings.gateway.editAria', { name })}
        disabled={batchTesting} title={t(kind === 'chat' ? 'models.settings.gateway.editChatTitle' : 'models.settings.gateway.editMediaTitle')} onClick={onEdit}><Icon name="pencil" size={14} /></button> : null}
      <button type="button" className="btn btn--sm model-row__action" aria-label={t('models.settings.gateway.testAria', { name })} aria-describedby={result ? resultId : undefined}
        aria-busy={state.kind === 'testing'} disabled={state.kind === 'testing' || batchTesting} title={t(kind !== 'chat' ? 'models.settings.testTitleReadonly' : 'models.settings.testTitleChat')} onClick={onTest}>
        {state.kind === 'testing' ? <Spinner size={14} /> : <Icon name="plug" size={14} />}
      </button>
      <button type="button" className="btn btn--sm model-row__action" aria-label={t('models.settings.gateway.deleteAria', { name })} title={t('models.settings.gateway.deleteTitle')}
        disabled={batchTesting} onClick={onDelete}><Icon name="trash" size={14} /></button>
    </SettingsRow>
  )
}

/**
 * 模型管理页
 *
 * 与输入框旁的快捷选择器共用同一份 store，因此这里的改动会立刻反映到选择器。
 * 出图委托按连接记录区分同名模型；设置它不会改变输入框中的主模型。
 */
export function ModelsSettingsView({ controller }: { controller?: SessionController } = {}): JSX.Element {
  const t = useT()
  const { ready, settings, updateSettings } = useApp()
  const engineSource = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const { models, removedGatewayModels, loading, error, loaded, refresh } = useModels()
  const [editing, setEditing] = useState<string | null>(null)
  const [copying, setCopying] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [importing, setImporting] = useState(false)
  const [importFile, setImportFile] = useState<ModelGatewayImportFile | null>(null)
  const importFileInput = useRef<HTMLInputElement>(null)
  const catalogFileInput = useRef<HTMLInputElement>(null)
  const readVersion = useRef(0)
  const [importNotice, setImportNotice] = useState<string | null>(null)
  const [selectedKind, setSelectedKind] = useState<ModelKind>('chat')
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState<{ id: string; position: 'before' | 'after' } | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const delegateLock = useRef(false)
  const [pendingChoice, setPendingChoice] = useState<{ slot: MediaDelegateSlot; id: string } | null>(null)
  const [verified, setVerified] = useState<{ source: number; key: string; error?: string } | null>(null)
  const [verificationAttempt, setVerificationAttempt] = useState(0)
  const [lastFailure, setDelegateError] = useState<{ source: number; message: string } | null>(null)
  const delegateError = lastFailure?.source === engineSource ? lastFailure.message : null
  const storage = getEngineStorageKey()
  const defaultImage = resolveDefaultImageModel(settings, storage, models)
  const defaultVideo = resolveDefaultVideoModel(settings, storage, models)
  const defaultAudioTts = resolveDefaultAudioTtsModel(settings, storage, models)
  const defaultAudioTranscription = resolveDefaultAudioTranscriptionModel(settings, storage, models)
  const defaultAudioMusic = resolveDefaultAudioMusicModel(settings, storage, models)
  const defaultIdBySlot: Record<MediaDelegateSlot, string | undefined> = {
    image: defaultImage?.id,
    video: defaultVideo?.id,
    'audio-tts': defaultAudioTts?.id,
    'audio-transcription': defaultAudioTranscription?.id,
    'audio-music': defaultAudioMusic?.id
  }
  const activeDelegationChecks: Array<{ feature: ImageEngineFeature; id: string; label: string }> = [
    ...(defaultImage && canDelegateImages(defaultImage) ? [{ feature: 'delegatedImageGeneration' as const, id: defaultImage.id, label: t('models.settings.delegation.label.image') }] : []),
    ...(defaultVideo && canDelegateMediaSlot(defaultVideo, 'video') ? [{ feature: 'delegatedVideoGeneration' as const, id: defaultVideo.id, label: t('models.settings.delegation.label.video') }] : []),
    ...(defaultAudioTts && canDelegateMediaSlot(defaultAudioTts, 'audio-tts') ? [{ feature: 'delegatedAudioGeneration' as const, id: defaultAudioTts.id, label: t('models.settings.delegation.label.audioTts') }] : []),
    ...(defaultAudioTranscription && canDelegateMediaSlot(defaultAudioTranscription, 'audio-transcription') ? [{ feature: 'delegatedAudioTranscription' as const, id: defaultAudioTranscription.id, label: t('models.settings.delegation.label.audioTranscription') }] : []),
    ...(defaultAudioMusic && canDelegateMediaSlot(defaultAudioMusic, 'audio-music') ? [{ feature: 'delegatedAudioMusicGeneration' as const, id: defaultAudioMusic.id, label: t('models.settings.delegation.label.audioMusic') }] : [])
  ]
  const verificationKey = activeDelegationChecks.map(item => `${item.feature}:${item.id}`).join('|')
  const canVerify = Boolean(ready && loaded && !error && activeDelegationChecks.length > 0)
  const validation = verified?.source === engineSource && verified.key === verificationKey ? verified : null

  useEffect(() => {
    if (!verificationKey || !canVerify) return
    let live = true
    const checks = activeDelegationChecks
    void Promise.all(
      checks.map(item =>
        requireImageFeature(item.feature, engineSource).then(
          () => ({ ok: true as const, item }),
          (cause: unknown) => ({
            ok: false as const,
            item,
            message: cause instanceof Error ? cause.message : t('models.settings.delegation.confirmError', { label: item.label })
          })
        )
      )
    ).then((results) => {
      if (!live) return
      const failures = results.filter((entry): entry is { ok: false; item: { feature: ImageEngineFeature; id: string; label: string }; message: string } => !entry.ok)
      if (!failures.length) {
        setVerified({ source: engineSource, key: verificationKey })
        return
      }
      const uniqueMessages = [...new Set(failures.map(entry => entry.message))]
      const errorMessage = uniqueMessages.length === 1
        ? uniqueMessages[0]
        : failures.every(entry => entry.message.startsWith('当前引擎不支持在对话中调用'))
          ? t('models.settings.delegation.unsupportedMany', { labels: failures.map(entry => entry.item.label).join(t('models.settings.listComma')) })
          : uniqueMessages.join(' ')
      setVerified({ source: engineSource, key: verificationKey, error: errorMessage })
    })
    return () => { live = false }
    // verificationKey encodes the exact active feature + model id tuples
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [verificationKey, canVerify, engineSource, verificationAttempt])

  const chooseDelegate = async (slot: MediaDelegateSlot, id: string): Promise<void> => {
    if (delegateLock.current || id === defaultIdBySlot[slot]) return
    const copy = mediaDelegateCopy(t, slot)
    delegateLock.current = true; setPendingChoice({ slot, id }); setDelegateError(null)
    try {
      assertEngineSource(engineSource)
      const live = getModelState(), model = live.models.find(item => item.id === id)
      if (!live.loaded || live.error || !model || !canDelegateMediaSlot(model, slot)) throw new Error(copy.unavailableError)
      const key = MEDIA_DELEGATE_SETTINGS_KEY[slot]
      await updateSettings({ [key]: { [storage]: id } })
      // 不在这里清 pendingChoice：设置回写到 defaultIdBySlot 要下一帧才生效，
      // 提前清空会让选中点在两帧之间先消失再回来，就是点下去看见的那下闪。
      // 正常情况下由下面的 effect 等默认值真的指向该 id 后释放；
      // 这里只留一个兵底，防止解析因模型被移除等情形而永远匹配不上。
      setTimeout(() => {
        setPendingChoice(previous => previous?.slot === slot && previous.id === id ? null : previous)
      }, 800)
    } catch (cause) {
      if (getEngineSource() === engineSource) setDelegateError({ source: engineSource, message: cause instanceof Error ? cause.message : copy.saveError })
      setPendingChoice(null)
    } finally { delegateLock.current = false }
  }
  // pending 已落到真实默认值（或源变了、槽位里已无此项）时释放，不做定时器：
  // 用状态反推而非计时，慢引擎下也不会提前释放而出现回跳。
  const pendingSettled = pendingChoice !== null &&
    (defaultIdBySlot[pendingChoice.slot] === pendingChoice.id || !models.some(item => item.id === pendingChoice.id))
  useEffect(() => {
    if (pendingSettled) setPendingChoice(null)
  }, [pendingSettled])
  const mediaChoice = (model: EngineModel): JSX.Element | null => {
    const slot = mediaDelegateSlotOf(model)
    if (!slot) return null
    // 保存中就用待保存的 id 当选中值：否则受控值要等设置回写才变，点击后圆点会先亮再灭再亮。
    // 这里也不拿 pendingChoice 禁用整组：Chromium 的禁用单选会整体变灰，那一瞬更像闪烁。
    const pending = pendingChoice?.slot === slot ? pendingChoice.id : null
    const activeId = pending ?? defaultIdBySlot[slot]
    return <MediaDelegateSwitch model={model} slot={slot}
      waiting={pendingChoice?.id === model.id && pendingChoice?.slot === slot} current={model.id === activeId} disabled={!ready || loading || !!error || !!busyId}
      onChoose={() => void chooseDelegate(slot, model.id)} />
  }
  const hasUsableAudio = Boolean(
    (defaultAudioTts && canDelegateMediaSlot(defaultAudioTts, 'audio-tts')) ||
    (defaultAudioTranscription && canDelegateMediaSlot(defaultAudioTranscription, 'audio-transcription')) ||
    (defaultAudioMusic && canDelegateMediaSlot(defaultAudioMusic, 'audio-music'))
  )
  const delegationNotice = canVerify && !loading ? validation?.error : undefined
  const delegationNoticeState = useDismissedValue(delegationNotice, `${engineSource}:${verificationKey}`)
  const [actionError, setActionError] = useState<string | null>(null)
  const [gatewayTests, setGatewayTests] = useState<Record<string, { kind: 'idle' | 'testing' } | ModelConnectionFeedback>>({})
  const gatewayTestInFlight = useRef(new Set<string>())
  const batchLock = useRef(false)
  const batchSource = useRef(engineSource)
  const [batchTesting, setBatchTesting] = useState(false)
  const [batchSummary, setBatchSummary] = useState<string | null>(null)
  const chatModelsToTest = models.filter(isChatModel)

  useEffect(() => {
    gatewayTestInFlight.current.clear()
    batchLock.current = false
    batchSource.current = engineSource
    setBatchTesting(false)
    setGatewayTests({})
    setBatchSummary(null)
  }, [engineSource])

  const testGateway = async (id: string): Promise<ModelConnectionFeedback | null> => {
    if (gatewayTestInFlight.current.has(id)) return null
    const source = engineSource
    gatewayTestInFlight.current.add(id)
    setGatewayTests(previous => ({ ...previous, [id]: { kind: 'testing' } }))
    try {
      assertEngineSource(source)
      const model = getModelState().models.find(row => row.id === id)
      if (!model) throw new Error(t('models.settings.test.modelRemoved'))
      const result = modelConnectionFeedback(await testModel(model), modelKindOf(model))
      if (source === getEngineSource()) setGatewayTests(previous => ({ ...previous, [id]: result }))
      return result
    } catch (cause) {
      const result = modelConnectionError(cause)
      if (source === getEngineSource()) setGatewayTests(previous => ({ ...previous, [id]: result }))
      return result
    } finally {
      gatewayTestInFlight.current.delete(id)
    }
  }

  const testAllGateways = async (): Promise<void> => {
    if (batchLock.current || !chatModelsToTest.length) return
    batchLock.current = true
    setBatchTesting(true)
    setBatchSummary(null)
    setActionError(null)
    const source = engineSource
    batchSource.current = source
    const targets = chatModelsToTest.map(model => model.id)
    try {
      // Keep up to 10 tests in flight at once; as soon as one completes, immediately start the next.
      const completed = await runWithConcurrency(
        targets,
        GATEWAY_BATCH_TEST_CONCURRENCY,
        testGateway,
        () => source === getEngineSource()
      )
      const results = completed.filter((result): result is ModelConnectionFeedback => result !== null)
      if (source !== getEngineSource()) return
      const succeeded = results.filter(result => result.kind === 'ok').length
      const failed = results.filter(result => result.kind === 'error').length
      const unverified = results.length - succeeded - failed
      setBatchSummary(t('models.settings.batchTest.summary', {
        total: results.length,
        succeeded,
        failed,
        unverified: unverified ? t('models.settings.batchTest.unverified', { count: unverified }) : ''
      }))
    } finally {
      if (batchSource.current === source) {
        batchLock.current = false
        setBatchTesting(false)
      }
    }
  }

  useEffect(() => {
    if (ready && !loaded && !loading) void refresh()
  }, [ready, loaded, loading, refresh])

  const editingModel = models.find((model) => model.id === editing)
  const copyingModel = models.find((model) => model.id === copying)
  const assignableModels = models.filter(model => isChatModel(model) && isSelectableModel(model) && model.isEnabled !== false)
  const assignableOptions = assignableModels.map((model) => ({
    value: selectionValue(model, models),
    label: model.displayName?.trim() || model.modelId,
    ...(model.provider.startsWith('gateway:') ? { description: model.provider.slice('gateway:'.length) } : {})
  }))
  const assignedSubagentModel = resolveCatalogModel({ models, loaded }, settings.subagentModelId).value
  const assignedUtilityModel = resolveCatalogModel({ models, loaded }, settings.utilityModelId).value

  const chooseImportFile = (): void => {
    if (busyId) return
    importFileInput.current?.click()
  }

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    // 允许连续两次选择同一个文件，避免修正配置后点击“重新选择”没有 change 事件。
    event.target.value = ''
    if (!file) return

    const version = ++readVersion.current
    setImportFile({ fileName: file.name, reading: true })
    setImporting(true)
    const selected = await readGatewayImportFile(file)
    if (version === readVersion.current) setImportFile(selected)
  }

  const handleCatalogFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || !importFile?.catalog) return
    const version = ++readVersion.current
    const config = importFile
    setImportFile({ ...config, reading: true })
    const catalog = await readPickedModelCatalog(file)
    if (version === readVersion.current) setImportFile({ ...config, reading: false, catalog })
  }

  const closeImport = (): void => {
    ++readVersion.current
    setImporting(false)
    setImportFile(null)
  }

  const loadNotice = !error ? null
    : isLegacyCatalogCredentialError(error) ? t('models.settings.loadNotice.legacyCredential')
      : importNotice ? t('models.settings.loadNotice.afterImport')
        : models.length ? t('models.settings.loadNotice.refreshFailed')
          : t('models.settings.loadNotice.loadFailed')
  const loadNoticeState = useDismissedValue(loadNotice, engineSource)

  const guard = async (id: string, action: () => Promise<void> | void): Promise<void> => {
    setBusyId(id)
    setActionError(null)
    try {
      await action()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const deleteGatewayModel = async (model: EngineModel): Promise<void> => {
    const name = model.displayName?.trim() || model.modelId
    const key = model.provider.slice('gateway:'.length)
    const confirmed = await confirmDialog({
      title: t('models.settings.gateway.deleteConfirmTitle'),
      body: t('models.settings.gateway.deleteConfirmBody', { name, key }),
      confirmText: t('models.settings.deleteConfirm'),
      danger: true
    })
    if (!confirmed) return
    await guard(model.id, () => {
      removeGatewayModel(model.id, engineSource)
      setImportNotice(null)
    })
  }

  return (
    <div className="settings-view settings-view--models">
      {!ready ? <div className="notice">{t('models.settings.engineNotReady')}</div> : null}

      <div className="settings-view__actions">
        <button
          type="button"
          className="btn btn--primary"
          disabled={!ready}
          onClick={() => { setImportNotice(null); setAdding(true) }}
        >
          <Icon name="plus" size={16} />
          {t('models.settings.action.add')}
        </button>
        <button type="button" className="btn" disabled={!ready} onClick={() => { setImportNotice(null); chooseImportFile() }}>
          {t('models.settings.action.importGateway')}
        </button>
        <input
          ref={importFileInput}
          className="model-gateway-import__input"
          type="file"
          hidden
          accept=".toml,.json,application/toml,application/json"
          aria-label={t('models.settings.action.chooseGatewayFileAria')}
          onChange={event => { void handleImportFile(event) }}
        />
        <input ref={catalogFileInput} className="model-gateway-import__input" type="file" hidden
          accept=".json,application/json" aria-label={t('models.settings.action.chooseCatalogFileAria')} onChange={event => { void handleCatalogFile(event) }} />
        <button type="button" className="btn" aria-label={t('models.settings.action.batchTest')} disabled={!ready || loading || batchTesting || !chatModelsToTest.length}
          title={t('models.settings.action.batchTestTitle', { count: GATEWAY_BATCH_TEST_CONCURRENCY })} onClick={() => void testAllGateways()}>
          {batchTesting ? t('models.settings.action.batchTesting') : t('models.settings.action.batchTest')}
        </button>
        <button type="button" className="btn" disabled={!ready || loading || batchTesting} onClick={() => { setVerificationAttempt(attempt => attempt + 1); loadNoticeState.reset(); delegationNoticeState.reset(); void refresh() }}>
          {t('models.settings.action.refresh')}
        </button>
      </div>

      {importNotice ? <InlineNotice tone="success" onDismiss={() => setImportNotice(null)}>{importNotice}</InlineNotice> : null}
      {batchSummary ? <InlineNotice onDismiss={() => setBatchSummary(null)}>{batchSummary}</InlineNotice> : null}
      {delegateError ? <InlineNotice tone="error" onDismiss={() => setDelegateError(null)}>{delegateError}</InlineNotice> : null}
      {delegationNoticeState.visible ? <InlineNotice onDismiss={delegationNoticeState.dismiss}>{delegationNoticeState.value}</InlineNotice> : null}
      {loadNoticeState.visible ? <InlineNotice role="note" onDismiss={loadNoticeState.dismiss}>{loadNoticeState.value}</InlineNotice> : null}
      {actionError ? <InlineNotice tone="error" onDismiss={() => setActionError(null)}>{actionError}</InlineNotice> : null}

      {controller ? <SessionMediaDelegateSettings key={controller.mediaScopeKey} controller={controller} /> : null}

      {loading && (!loaded || !models.length) ? (
        <div className="settings-view__saved">{t('models.settings.loading')}</div>
      ) : models.length === 0 && ready && !error ? (
        <div className="notice">{t('models.settings.empty')}</div>
      ) : models.length > 0 ? (() => {
        const modelGroups = groupModelsByKind(models)
        const activeGroup = modelGroups.find(group => group.kind === selectedKind) ?? modelGroups[0]
        if (!activeGroup) return null
        const canReorder = activeGroup.models.length > 1
        const clearDrag = (): void => {
          setDraggingId(null)
          setDragOver(null)
        }
        const dropModel = (targetId: string, position: 'before' | 'after'): void => {
          if (!draggingId || draggingId === targetId) {
            clearDrag()
            return
          }
          const ids = activeGroup.models.map(item => item.id)
          const fromIndex = ids.indexOf(draggingId)
          const targetIndex = ids.indexOf(targetId)
          if (fromIndex === -1 || targetIndex === -1) {
            clearDrag()
            return
          }
          const nextIds = ids.filter(id => id !== draggingId)
          const nextTargetIndex = nextIds.indexOf(targetId)
          const insertAt = position === 'after' ? nextTargetIndex + 1 : nextTargetIndex
          nextIds.splice(insertAt, 0, draggingId)
          if (nextIds.some((id, index) => id !== ids[index])) {
            reorderModels(nextIds)
          }
          clearDrag()
        }
        const footer = activeGroup.kind === 'image' ? defaultImage && canDelegateImages(defaultImage)
          ? t('models.settings.footer.imageOk')
          : t('models.settings.footer.imageEmpty')
          : activeGroup.kind === 'video' ? defaultVideo && canDelegateMediaSlot(defaultVideo, 'video')
            ? t('models.settings.footer.videoOk')
            : t('models.settings.footer.videoEmpty')
            : activeGroup.kind === 'audio' ? hasUsableAudio
              ? t('models.settings.footer.audioOk')
              : t('models.settings.footer.audioEmpty')
              : undefined
        return (
          <div className="model-kind-tabs-wrap">
            <div className="model-kind-tabs" role="tablist" aria-label={t('models.settings.tabsAria')}>
              {modelGroups.map((group, index) => {
                const isActive = group.kind === activeGroup.kind
                return (
                  <button
                    key={group.kind}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className={`model-kind-tab${isActive ? ' is-active' : ''}`}
                    onClick={() => { clearDrag(); setSelectedKind(group.kind) }}
                    onKeyDown={(event) => {
                      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
                      event.preventDefault()
                      const step = event.key === 'ArrowRight' ? 1 : -1
                      const next = modelGroups[(index + step + modelGroups.length) % modelGroups.length]
                      if (next) {
                        clearDrag()
                        setSelectedKind(next.kind)
                      }
                    }}
                  >
                    <span>{group.label}</span>
                    <span className="model-kind-tab__count">{group.models.length}</span>
                  </button>
                )
              })}
            </div>
            <div role="tabpanel" aria-label={activeGroup.label}>
              <SettingsGroup key={activeGroup.kind} className="model-kind-panel" title={activeGroup.label} ariaLabel={activeGroup.label} footer={footer}>
                {activeGroup.models.map((model) => {
                  const isDragging = draggingId === model.id
                  const overPosition = dragOver?.id === model.id && draggingId !== model.id ? dragOver.position : null
                  const rowClassName = [
                    'model-row-sortable',
                    canReorder ? 'is-sortable' : '',
                    isDragging ? 'is-dragging' : '',
                    overPosition === 'before' ? 'is-drag-over-before' : '',
                    overPosition === 'after' ? 'is-drag-over-after' : ''
                  ].filter(Boolean).join(' ')
                  const rowContent = model.provider.startsWith('gateway:') ? (
                    <GatewayModelRow model={model}
                      state={gatewayTests[model.id] ?? { kind: 'idle' }} batchTesting={batchTesting}
                      onTest={() => void testGateway(model.id)}
                      onEdit={() => { setBatchSummary(null); setEditing(model.id) }}
                      onDelete={() => void deleteGatewayModel(model)}>
                      {mediaChoice(model)}
                    </GatewayModelRow>
                  ) : (
                    <SettingsRow ariaLabel={t('models.settings.row.aria', { name: model.displayName?.trim() || model.modelId })} testing={gatewayTests[model.id]?.kind === 'testing'} label={<>
                      <ModelRowLabel model={model} />
                      {(() => {
                        const result = gatewayTests[model.id]
                        return result && 'message' in result ? <span role={result.kind === 'error' ? 'alert' : 'status'} className={`model-row__test-result model-row__test-result--${result.kind}`}>{result.kind === 'error' ? <ErrorText message={result.message} /> : result.message}</span> : null
                      })()}
                    </>} description={(() => {
                      if (model.credentialStatus === 'unavailable') return `${model.baseUrl} · ${t('models.settings.media.credential')}`
                      const slot = mediaDelegateSlotOf(model)
                      const reason = slot ? mediaUnavailableReason(t, model, slot) : undefined
                      if (isImageModel(model)) return [imageRouteLabel(t, model), model.baseUrl, reason].filter(Boolean).join(' · ')
                      if (!isChatModel(model)) return [mediaRouteLabel(t, model), model.baseUrl, `key ${model.apiKey || t('models.settings.keyUnset')}`, reason].filter(Boolean).join(' · ')
                      return `${model.baseUrl} · key ${model.apiKey || t('models.settings.keyUnset')}`
                    })()}>
                      {mediaChoice(model)}
                      <button
                        type="button"
                        className="btn btn--sm model-row__action"
                        disabled={busyId === model.id || model.credentialStatus === 'unavailable'}
                        title={t(model.credentialStatus === 'unavailable'
                          ? 'models.settings.row.copyUnavailableTitle'
                          : 'models.settings.row.copyTitle')}
                        aria-label={t('models.settings.row.copyAria', { name: model.displayName?.trim() || model.modelId })}
                        onClick={() => setCopying(model.id)}
                      >
                        <Icon name="content-copy" size={14} />
                      </button>
                      <button
                        type="button"
                        className="btn btn--sm model-row__action"
                        disabled={busyId === model.id}
                        title={t(model.credentialStatus === 'unavailable' ? 'models.settings.row.updateKey' : 'models.settings.row.editTitle')}
                        aria-label={t(model.credentialStatus === 'unavailable' ? 'models.settings.row.updateKey' : 'models.settings.row.editAria')}
                        onClick={() => setEditing(model.id)}
                      >
                        <Icon name={model.credentialStatus === 'unavailable' ? 'lock-open' : 'pencil'} size={14} />
                      </button>
                      <button
                        type="button"
                        className="btn btn--sm model-row__action"
                        aria-label={t('models.settings.row.deleteAria', { modelId: model.modelId })}
                        title={t('models.settings.row.deleteTitle')}
                        disabled={busyId === model.id}
                        onClick={() => {
                          void confirmDialog({
                            title: t('models.settings.row.deleteConfirmTitle'),
                            body: t('models.settings.row.deleteConfirmBody', { modelId: model.modelId }),
                            confirmText: t('models.settings.deleteConfirm'),
                            danger: true
                          }).then((confirmed) => {
                            if (!confirmed) return
                            void guard(model.id, () => removeModel(model.id))
                          })
                        }}
                      >
                        <Icon name="trash" size={14} />
                      </button>
                    </SettingsRow>
                  )
                  return (
                    <div
                      key={model.provider.startsWith('gateway:') ? `${engineSource}:${model.id}` : model.id}
                      className={rowClassName}
                      draggable={canReorder}
                      onDragStart={(event) => {
                        if (!canReorder) return
                        const target = event.target as HTMLElement | null
                        if (target?.closest('button, input, select, textarea, a')) {
                          event.preventDefault()
                          return
                        }
                        setDraggingId(model.id)
                        event.dataTransfer.effectAllowed = 'move'
                        event.dataTransfer.setData('text/plain', model.id)
                      }}
                      onDragOver={(event) => {
                        if (!draggingId || draggingId === model.id) return
                        event.preventDefault()
                        event.dataTransfer.dropEffect = 'move'
                        const rect = event.currentTarget.getBoundingClientRect()
                        const position = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
                        if (dragOver?.id !== model.id || dragOver.position !== position) {
                          setDragOver({ id: model.id, position })
                        }
                      }}
                      onDrop={(event) => {
                        if (!draggingId) return
                        event.preventDefault()
                        const rect = event.currentTarget.getBoundingClientRect()
                        const position = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
                        dropModel(model.id, position)
                      }}
                      onDragEnd={clearDrag}
                    >
                      {canReorder ? (
                        <span className="model-row__drag-handle" aria-hidden="true" title={t('models.settings.row.dragTitle')}>
                          <Icon name="grip-vertical" size={14} />
                        </span>
                      ) : null}
                      <div className="model-row-sortable__content">{rowContent}</div>
                    </div>
                  )
                })}
              </SettingsGroup>
            </div>
          </div>
        )
      })() : null}

      <div className="models-bottom-grid">
        <SettingsGroup
          title={t('models.settings.assign.title')}
          footer={t('models.settings.assign.footer')}
        >
          <SettingsContent>
            <p className="sg__note">
              {t('models.settings.assign.note')}
            </p>
          </SettingsContent>
          <SettingsRow
            label={t('models.settings.assign.subagent.label')}
            description={t('models.settings.assign.subagent.desc')}
          >
            <Select
              className="sg__select-field"
              title={t('models.settings.assign.subagent.title')}
              width={240}
              disabled={!ready || (!assignableModels.length && !settings.subagentModelId)}
              value={assignedSubagentModel}
              onChange={(value) => void updateSettings({ subagentModelId: value })}
              options={[
                { value: '', label: t('models.settings.assign.followPrimary') },
                ...assignableOptions
              ]}
            />
          </SettingsRow>
          <SettingsRow
            label={t('models.settings.assign.utility.label')}
            description={t('models.settings.assign.utility.desc')}
          >
            <Select
              className="sg__select-field"
              title={t('models.settings.assign.utility.title')}
              width={240}
              disabled={!ready || (!assignableModels.length && !settings.utilityModelId)}
              value={assignedUtilityModel}
              onChange={(value) => void updateSettings({ utilityModelId: value })}
              options={[
                { value: '', label: t('models.settings.assign.followPrimary') },
                ...assignableOptions
              ]}
            />
          </SettingsRow>
        </SettingsGroup>
      </div>

      {importing && importFile ? <ModelGatewayImportDialog
        file={importFile}
        savedModels={models}
        removedGatewayModels={removedGatewayModels}
        onChooseFile={chooseImportFile}
        onChooseCatalog={() => catalogFileInput.current?.click()}
        onClose={closeImport}
        onImported={message => {
          closeImport()
          setImportNotice(message)
          setActionError(null)
          void refreshModels(true)
        }}
      /> : null}
      {adding ? (
        <ModelFormDialog onClose={() => setAdding(false)} />
      ) : editingModel ? (
        <ModelFormDialog key={editingModel.id} model={editingModel} onClose={() => setEditing(current => current === editingModel.id ? null : current)} />
      ) : null}
      {copyingModel ? (
        <ModelFormDialog key={copyingModel.id} copyFrom={copyingModel} onClose={() => setCopying(current => current === copyingModel.id ? null : current)} />
      ) : null}
    </div>
  )
}
