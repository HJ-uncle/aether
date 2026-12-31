/**
 * 引擎模型管理客户端
 *
 * 对接引擎的 /api/v1/models 系列接口。要点：
 *
 *  - 列表接口返回的 apiKey 是脱敏串（形如 `...abcd`）。更新时必须原样回传或
 *    干脆不传，引擎会识别 `...` 前缀并忽略该字段，避免把脱敏串写成真 key。
 *  - 配套引擎在新增出图模型时即启用该记录；旧的对话模型创建流程还需要一次启用确认。
 *  - baseUrl 只要求有效的 http(s) 地址；公网、内网和本机模型均可使用。
 *    本地模型请走引擎的 OLLAMA_BASE_URL 等配置，不能在此添加。
 */
import { request } from './client'
import { assertEngineSource, getEngineSource, getExpectedEngine } from './source'
import { modelSaveError } from './model-save-error'
import { modelKindOf, type DeclaredMediaCapabilities, type MediaModelConfig, type ModelIdentity, type ModelKind, type ModelVerificationLevel } from '../../../../shared/model-kind'
import { imageSettingsProtocol, modelSettingsRequest, omitImageHostReset } from './model-settings-request'
import type { ImageHeaderPatch } from './model-request-headers'

/** Display fallback while model policy is loading; never persist this as a capability override. */
import { t } from '../i18n'
export const DEFAULT_CONTEXT_WINDOW_BUDGET = 268_000

export type ModelReasoningEffort = string

export interface ModelCapabilities {
  vision?: boolean
  video?: boolean
  audio?: boolean
  thinking?: boolean
  toolCalling?: boolean
  parallelTools?: boolean
  jsonMode?: boolean
  search?: boolean
  caching?: boolean
  streamUsage?: boolean
  prefix?: boolean
  /** 上下文窗口上限（token 数），用量环分母；与输出上限 maxOutputTokens 区分 */
  contextWindow?: number
  /** 单次回复最大输出 token 上限；留空时由适配层省略或按默认策略处理 */
  maxOutputTokens?: number
  /** 默认采样温度（0–2）；不适用于不支持 temperature 的推理模型或原生思考模式 */
  defaultTemperature?: number
  /** 默认思考强度；仅在支持且开启思考、本轮未显式覆盖时生效 */
  defaultReasoningEffort?: ModelReasoningEffort
  /** 可选思考档位列表（如 Codex 导入的 supported_reasoning_levels 或用户扩展档位） */
  supportedReasoningEfforts?: string[]
  /** 选择 ultra 时实际发送的推理档位（对应 Codex 目录的 multi_agent_reasoning_effort）；未填或无效时按降级链回落 */
  ultraReasoningEffort?: ModelReasoningEffort
  /** 附加到模型请求体的自定义参数（已排除凭据与协议保留字段） */
  extraParams?: Record<string, unknown>
}

export type CapabilityOverridePatch = {
  [Key in keyof ModelCapabilities]?: ModelCapabilities[Key] | null
}
export type CatalogCapabilities = Pick<ModelCapabilities, 'vision' | 'thinking' | 'toolCalling' | 'contextWindow' | 'maxOutputTokens'>
export interface CapabilityDiscovery {
  status: 'updated' | 'undeclared' | 'unavailable' | 'unsupported'
  discoveredCapabilities?: CatalogCapabilities
}
export type ModelApiFormat = 'auto' | 'openai' | 'anthropic' | 'openai-responses' | 'google'

export type UpdateModelInput = Partial<
  Pick<EngineModel, 'isEnabled' | 'displayName' | 'baseUrl' | 'apiFormat' | 'modelKind' | 'imageHostModel' | 'mediaConfig'>
> & {
  apiKey?: string | null
  extraHeaders?: ImageHeaderPatch
  capabilityOverrides?: CapabilityOverridePatch | null
}

export interface EngineModel {
  id: string
  tenantId: string
  provider: string
  modelId: string
  modelKind?: ModelKind
  imageHostModel?: string | null
  mediaConfig?: MediaModelConfig | null
  declaredMediaCapabilities?: DeclaredMediaCapabilities | null
  verificationLevel?: ModelVerificationLevel
  verificationMethod?: string
  verifiedAt?: number
  /** An unreadable saved credential needs repair; the record is still editable. */
  credentialStatus?: 'unavailable'
  /** 脱敏后的 key，形如 `...abcd` */
  apiKey: string
  extraHeaderNames?: string[]
  baseUrl: string
  /** Explicit wire format takes priority over provider and URL inference. */
  apiFormat?: ModelApiFormat
  displayName?: string
  isEnabled: boolean
  version?: string
  /** Effective read alias used by chat consumers. */
  capabilities?: ModelCapabilities | null
  resolvedCapabilities?: ModelCapabilities
  supportsCatalogDiscovery?: boolean
  discoveredCapabilities?: CatalogCapabilities
  /** Read-only runtime window, bounded by policy and the real model capability. */
  effectiveContextWindow?: number
  capabilityOverrides?: ModelCapabilities | null
  createdAt: number
  updatedAt: number
}

export interface CapabilityDef {
  key: keyof ModelCapabilities
  label: string
  description: string
  icon: string
  group: 'multimodal' | 'reasoning' | 'protocol' | 'optimization'
}

export interface CreateModelInput {
  provider: string
  modelId: string
  modelKind?: ModelKind
  imageHostModel?: string | null
  mediaConfig?: MediaModelConfig | null
  apiKey?: string
  extraHeaders?: Record<string, string>
  baseUrl: string
  apiFormat?: ModelApiFormat
  displayName?: string
  capabilityOverrides?: ModelCapabilities
  discoverCapabilities?: boolean
  /** 由引擎复制该模型已保存的密钥与请求头；密钥不会下发到渲染进程 */
  copyFromId?: string
}

export interface MediaVoiceOption {
  voiceId: string
  name: string
  category?: string
}

export interface TestResult {
  success: boolean
  verification?: 'image-metadata' | 'media-metadata' | 'voices-list' | 'unverified'
  verificationLevel?: ModelVerificationLevel
  latency?: number
  thinkingSupported?: boolean
  voices?: MediaVoiceOption[]
  error?: string
}

/** 常用 Provider。deepseek / qwen 在引擎侧会走专有通道（自动识别）。 */
export const PROVIDERS: Array<{ value: string; label: string; hint: string; baseUrl: string; kinds?: ModelKind[] }> = [
  {
    value: 'deepseek',
    label: 'DeepSeek',
    get hint() { return t('core.models.providerDeepSeekHint') },
    baseUrl: 'https://api.deepseek.com',
    kinds: ['chat']
  },
  {
    value: 'openai',
    get label() { return t('core.models.providerOpenaiLabel') },
    get hint() { return t('core.models.providerOpenaiHint') },
    baseUrl: 'https://api.openai.com/v1',
    kinds: ['chat', 'image', 'audio']
  },
  {
    value: 'anthropic',
    label: 'Anthropic',
    get hint() { return t('core.models.providerAnthropicHint') },
    baseUrl: 'https://api.anthropic.com',
    kinds: ['chat']
  },
  {
    value: 'qwen',
    get label() { return t('core.models.providerQwenLabel') },
    get hint() { return t('core.models.providerQwenHint') },
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    kinds: ['chat']
  },
  {
    value: 'fal',
    label: 'fal.ai',
    get hint() { return t('core.models.providerFalHint') },
    baseUrl: 'https://queue.fal.run',
    kinds: ['video', 'audio']
  },
  {
    value: 'elevenlabs',
    label: 'ElevenLabs',
    get hint() { return t('core.models.providerElevenlabsHint') },
    baseUrl: 'https://api.elevenlabs.io/v1',
    kinds: ['audio']
  },
  {
    value: 'custom',
    get label() { return t('core.models.providerCustomLabel') },
    get hint() { return t('core.models.providerCustomHint') },
    baseUrl: '',
    kinds: ['chat', 'image', 'video', 'audio']
  }
]

export async function listModels(): Promise<EngineModel[]> {
  const result = await request<EngineModel[]>({ method: 'GET', path: '/models' })
  if (!result.ok) throw new Error(result.message || t('core.models.listFailed'))
  return result.data ?? []
}

export async function createModel(input: CreateModelInput): Promise<EngineModel> {
  const source = getEngineSource()
  const expectedEngine = getExpectedEngine()
  const kind = modelKindOf(input)
  const result = await modelSettingsRequest<EngineModel>({ method: 'POST', path: '/models', body: input, expectedEngine }, imageSettingsProtocol(kind, input.imageHostModel), source, () => omitImageHostReset(input), input.extraHeaders !== undefined)
  if (!result.ok) throw modelSaveError(result, t('core.models.addFailed'))

  const created = result.data
  if (!created?.id) throw new Error(t('core.models.addMissingRecord'))
  if (!created.isEnabled) {
    assertEngineSource(source)
    const enabled = await request<EngineModel>({ method: 'PUT', path: `/models/${created.id}`, body: { isEnabled: true }, expectedEngine })
    if (!enabled.ok || enabled.data?.id !== created.id || !enabled.data.isEnabled)
      throw new Error(t('core.models.addUnconfirmedEnable'))
    return enabled.data
  }

  return created
}

export type SavedModelIdentity = ModelIdentity & { id: string; imageHostModel?: string | null }

export async function updateModel(model: SavedModelIdentity, patch: UpdateModelInput): Promise<EngineModel> {
  const nextKind = patch.modelKind ?? modelKindOf(model)
  const prevKind = modelKindOf(model)
  const protocolKind: ModelKind = nextKind === 'video' || nextKind === 'audio' || prevKind === 'video' || prevKind === 'audio'
    ? (nextKind === 'video' || nextKind === 'audio' ? nextKind : prevKind)
    : nextKind === 'image' || prevKind === 'image' ? 'image' : 'chat'
  // Even clearing a host retained by an older file store needs an engine that can persist the reset.
  const host = patch.imageHostModel || model.imageHostModel
  const result = await modelSettingsRequest<EngineModel>({ method: 'PUT', path: `/models/${model.id}`, body: patch }, imageSettingsProtocol(protocolKind, host), getEngineSource(), () => omitImageHostReset(patch), patch.extraHeaders !== undefined || patch.apiKey === null)
  if (!result.ok || !result.data) throw modelSaveError(result, t('core.models.updateFailed'))
  return result.data
}

export async function deleteModel(id: string): Promise<void> {
  const result = await request({ method: 'DELETE', path: `/models/${id}` })
  if (!result.ok) throw new Error(result.message || t('core.models.deleteFailed'))
}

/**
 * 测试连通性。
 * 支持在保存前测试：此时传 id='new' 并把凭据放在 body 里。
 */
export async function testModel(
  model: SavedModelIdentity | 'new',
  temp?: { provider?: string; modelId?: string; modelKind?: ModelKind; imageHostModel?: string | null; mediaConfig?: MediaModelConfig | null; apiKey?: string | null; extraHeaders?: ImageHeaderPatch; baseUrl?: string; apiFormat?: ModelApiFormat }
): Promise<TestResult> {
  const saved = model === 'new' ? undefined : model
  const kind = modelKindOf({ modelId: temp?.modelId ?? saved?.modelId ?? '', modelKind: temp?.modelKind ?? saved?.modelKind })
  const host = temp?.imageHostModel === undefined ? saved?.imageHostModel : temp.imageHostModel
  const result = await modelSettingsRequest<TestResult>({
    method: 'POST',
    path: `/models/${saved?.id ?? 'new'}/test`,
    body: temp ?? {}
  }, imageSettingsProtocol(kind, host), getEngineSource(), () => omitImageHostReset(temp ?? {}), temp?.extraHeaders !== undefined || temp?.apiKey === null)
  // 该接口固定返回 code 200，成功与否在 data.success 里
  if (!result.ok) return { success: false, error: result.message }
  return (result.data as TestResult) ?? { success: false, error: t('core.models.emptyResponse') }
}

/** Use the saved identity only. Never send draft credentials to a different endpoint. */
export async function refreshCatalogCapabilities(id: string): Promise<CapabilityDiscovery> {
  const result = await request<CapabilityDiscovery>({
    method: 'POST', path: `/models/${encodeURIComponent(id)}/discover-capabilities`, expectedEngine: getExpectedEngine()
  })
  if (!result.ok || !result.data) throw new Error(result.message || t('core.models.refreshCatalogFailed'))
  return result.data
}

/** 依据内置规则推断模型能力（用于表单预填/预览） */
export async function detectCapabilities(input: {
  provider?: string
  modelId: string
  baseUrl?: string
  apiFormat?: ModelApiFormat
}): Promise<ModelCapabilities> {
  const result = await request<ModelCapabilities>({
    method: 'POST',
    path: '/models/detect-capabilities',
    body: input
  })
  if (!result.ok) throw new Error(result.message || t('core.models.probeFailed'))
  return result.data ?? {}
}

export async function fetchCapabilityDefs(): Promise<CapabilityDef[]> {
  const result = await request<CapabilityDef[]>({ method: 'GET', path: '/models/capability-defs' })
  if (!result.ok) return []
  return result.data ?? []
}
