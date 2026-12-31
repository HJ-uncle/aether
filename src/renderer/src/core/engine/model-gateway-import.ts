import type { EngineMode } from '@shared/ipc'
import type { CodexCatalogModel } from '../../../../shared/codex-model-catalog'
import { isChatModel, isImageModel, type MediaModelConfig, type ModelKind } from '../../../../shared/model-kind'
import { gatewayModelKey, imageHostProblem } from './image-model-routing'
import { readActiveCodexGateway } from './codex-gateway-config'
import { imageHeaderLimit, requestHeaderName, requestHeaderValue } from './model-request-headers'
import { parseChatExtraParams, parseContextWindow, parseUltraReasoningEffort } from './model-form'
import type { ModelReasoningEffort } from './models'
import {
  normalizeReasoningEffort,
  SUPPORTED_REASONING_EFFORTS_MAX_ITEMS,
  validateSupportedReasoningEfforts,
} from '../../../../shared/reasoning-effort'

/**
 * 网关导入文件的本地、无副作用解析。这里的约束与引擎 v1 契约保持一致：
 * 预览前拒绝不明确或不安全的配置，但引擎仍是冲突和写入的最终裁决者。
 */
import { t } from '../i18n'
export const MODEL_GATEWAY_FILE_LIMIT_BYTES = 512 * 1024
export const MODEL_GATEWAY_LIMIT = 32
export const MODELS_PER_GATEWAY_LIMIT = 200
export const IMPORTED_MODELS_LIMIT = 1000

export type ModelGatewayApiFormat = 'openai-responses' | 'openai' | 'anthropic'
export type ModelGatewayAuthType = 'bearer' | 'api-key' | 'none'

export interface ModelGatewayDocument {
  kind: 'aether-model-gateways'
  schemaVersion: 1
  gateways: ModelGatewayInput[]
}
export interface ModelGatewayModelCapabilitiesInput {
  vision?: boolean
  thinking?: boolean
  toolCalling?: boolean
  streamUsage?: boolean
}

export interface ModelGatewayInput {
  key: string
  name: string
  apiFormat: ModelGatewayApiFormat
  baseUrl: string
  allowInsecureHttp?: boolean
  auth: { type: ModelGatewayAuthType; requiredHeaders?: string[] }
  models: Array<{
    modelId: string
    displayName?: string
    modelKind?: ModelKind
    imageHostModel?: string | null
    mediaConfig?: MediaModelConfig
    contextWindow?: number
    maxOutputTokens?: number
    capabilities?: ModelGatewayModelCapabilitiesInput
    defaultTemperature?: number
    defaultReasoningEffort?: ModelReasoningEffort
    supportedReasoningEfforts?: string[]
    ultraReasoningEffort?: ModelReasoningEffort
    extraParams?: Record<string, unknown>
  }>
}
export interface ModelGatewaySecrets {
  apiKey?: string
  extraHeaders?: Record<string, string>
}
export type ModelGatewayCredentials = Record<string, ModelGatewaySecrets>
export type ModelGatewayModelSelection = Record<string, string[]>
export type GatewayImageHostEdits = ReadonlyMap<string, string | null>
export type GatewayContextWindowEdits = ReadonlyMap<string, string>
export type GatewayHeaderDraft = ReadonlyMap<string, readonly { name: string; value: string }[]>
export interface ModelGatewayImportRequest {
  document: ModelGatewayDocument
  credentials: ModelGatewayCredentials
  models: ModelGatewayModelSelection
  importSource?: 'codex-toml'
}

/** 已经提交的 HTTP 请求必定经过本次确认；此时再要求勾选无法解决引擎的拒绝。 */
export function formatModelGatewayImportError(message: string, stage: 'draft' | 'submitted' = 'draft'): string {
  const detail = message.trim()
    .replace(/^(?:配置文件|(?:gateways|models|credentials)(?:\[\d+\]|\.[\w-]+)*)[：:]\s*/u, '')
    .replace(/\s*本地草稿已保留。?$/u, '')
  if (/明文网关只允许由可信本机引擎导入|远端引擎必须使用 HTTPS/u.test(detail)) {
    return t('core.gatewayImport.errInsecureDisallowed')
  }
  if (/不能使用公网 HTTP|只允许回环或私有网络地址/u.test(detail)) {
    return t('core.gatewayImport.errPublicHttp')
  }
  if (/无法解析网关|无法解析.*域名|ENOTFOUND|EAI_AGAIN/u.test(detail)) {
    return t('core.gatewayImport.errDns')
  }
  if (stage === 'submitted' && /allowInsecureHttp|必须使用 HTTPS.*明文内网|不支持字段.*明文/u.test(detail)) {
    return t('core.gatewayImport.errInsecureRejected')
  }
  if (detail.includes('新建网关必须提供凭据')) return t('core.gatewayImport.errNewNeedsKey')
  if (detail.includes('Admin role required')) return t('core.gatewayImport.errAdminRequired')
  if (stage === 'submitted' && /contextWindow|maxOutputTokens|defaultTemperature|defaultReasoningEffort|supportedReasoningEfforts|extraParams|capabilities|不支持字段/u.test(detail)) {
    return t('core.gatewayImport.errCapabilitiesUnsupported')
  }
  return detail || t('core.gatewayImport.errFallback')
}

export class ModelGatewayImportError extends Error {
  constructor(message: string, readonly path?: string) {
    super(path ? `${path}：${message}` : message)
    this.name = 'ModelGatewayImportError'
  }
}

const formats = new Set<ModelGatewayApiFormat>(['openai-responses', 'openai', 'anthropic'])
const authTypes = new Set<ModelGatewayAuthType>(['bearer', 'api-key', 'none'])
const objectKeys = {
  root: ['kind', 'schemaVersion', 'gateways'],
  gateway: ['key', 'name', 'apiFormat', 'baseUrl', 'allowInsecureHttp', 'auth', 'models'],
  auth: ['type', 'requiredHeaders'],
  model: [
    'modelId',
    'displayName',
    'modelKind',
    'imageHostModel',
    'mediaConfig',
    'contextWindow',
    'maxOutputTokens',
    'capabilities',
    'defaultTemperature',
    'defaultReasoningEffort',
    'supportedReasoningEfforts',
    'ultraReasoningEffort',
    'extraParams'
  ],
  capabilities: ['vision', 'thinking', 'toolCalling', 'streamUsage']
}

function object(value: unknown, allowed: string[], path: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ModelGatewayImportError(t('core.gatewayImport.mustBeObject'), path)
  }
  const source = value as Record<string, unknown>
  for (const key of Object.keys(source)) {
    if (!allowed.includes(key)) throw new ModelGatewayImportError(t('core.gatewayImport.unsupportedField', { key }), path)
  }
  return source
}

function text(value: unknown, path: string, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ModelGatewayImportError(t('core.gatewayImport.stringLength', { limit }), path)
  }
  return value.trim()
}

export function normalizeGatewayBaseUrl(value: unknown, path = 'baseUrl', allowInsecureHttp = false): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) {
    throw new ModelGatewayImportError(t('core.gatewayImport.httpsPrefixMax'), path)
  }
  let url: URL
  try { url = new URL(value) } catch { throw new ModelGatewayImportError(t('core.gatewayImport.validHttpsUrl'), path) }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ModelGatewayImportError(t('core.gatewayImport.urlScheme'), path)
  }
  if (url.protocol === 'http:' && !allowInsecureHttp) {
    throw new ModelGatewayImportError(t('core.gatewayImport.httpsOrAllowInsecure'), path)
  }
  if (!url.hostname || url.username || url.password || url.search || url.hash) {
    throw new ModelGatewayImportError(t('core.gatewayImport.urlNoCreds'), path)
  }
  if (!/^[a-z0-9.-]+$/i.test(url.hostname) || url.pathname.includes('//')
    || /(?:^|\/)\.{1,2}(?:\/|$)/.test(url.pathname) || url.pathname.includes('\\')) {
    throw new ModelGatewayImportError(t('core.gatewayImport.urlInvalid'), path)
  }
  if (/(?:^|\/)responses\/?$/i.test(url.pathname)) {
    throw new ModelGatewayImportError(t('core.gatewayImport.urlNotResponsesEndpoint'), path)
  }
  url.pathname = url.pathname.replace(/\/+$/, '')
  return url.toString().replace(/\/$/, '')
}

function normalizeGateway(value: unknown, index: number, preview: boolean): ModelGatewayInput {
  const path = `gateways[${index}]`
  const source = object(value, objectKeys.gateway, path)
  if (typeof source.key !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(source.key) || source.key.length > 64) {
    throw new ModelGatewayImportError(t('core.gatewayImport.gatewayKeyFormat'), `${path}.key`)
  }
  const name = text(source.name, `${path}.name`, 64)
  if (source.allowInsecureHttp !== undefined && source.allowInsecureHttp !== true && !(preview && source.allowInsecureHttp === false)) {
    throw new ModelGatewayImportError(t('core.gatewayImport.allowInsecureFlag'), `${path}.allowInsecureHttp`)
  }
  if (typeof source.apiFormat !== 'string' || !formats.has(source.apiFormat as ModelGatewayApiFormat)) {
    throw new ModelGatewayImportError(t('core.gatewayImport.protocolEnum'), `${path}.apiFormat`)
  }
  const auth = object(source.auth, objectKeys.auth, `${path}.auth`)
  if (typeof auth.type !== 'string' || !authTypes.has(auth.type as ModelGatewayAuthType)) {
    throw new ModelGatewayImportError(t('core.gatewayImport.authEnum'), `${path}.auth.type`)
  }
  if (auth.type === 'api-key' && source.apiFormat !== 'anthropic') {
    throw new ModelGatewayImportError(t('core.gatewayImport.apiKeyAnthropicOnly'), `${path}.auth.type`)
  }
  if (auth.type !== 'api-key' && source.apiFormat === 'anthropic') {
    throw new ModelGatewayImportError(t('core.gatewayImport.anthropicNeedsApiKey'), `${path}.auth.type`)
  }
  if (source.apiFormat === 'openai-responses' && auth.type !== 'bearer') {
    throw new ModelGatewayImportError(t('core.gatewayImport.responsesNeedsBearer'), `${path}.auth.type`)
  }
  const headers = auth.requiredHeaders ?? []
  if (!Array.isArray(headers) || headers.length > imageHeaderLimit) {
    throw new ModelGatewayImportError(t('core.gatewayImport.maxHeaderNames'), `${path}.auth.requiredHeaders`)
  }
  const headerSet = new Set<string>()
  for (const header of headers) {
    let normalized: string
    // 保留头黑名单已移除：所有协议统一只做键名格式校验，鉴权头由用户显式配置时优先生效。
    try { normalized = requestHeaderName(header) }
    catch (error) {
      const reason = error instanceof Error ? error.message : t('core.gatewayImport.invalidHeaderName')
      throw new ModelGatewayImportError(reason, `${path}.auth.requiredHeaders`)
    }
    if (headerSet.has(normalized)) throw new ModelGatewayImportError(t('core.gatewayImport.duplicateHeaderName'), `${path}.auth.requiredHeaders`)
    headerSet.add(normalized)
  }
  if (!Array.isArray(source.models) || source.models.length > MODELS_PER_GATEWAY_LIMIT) {
    throw new ModelGatewayImportError(t('core.gatewayImport.modelsArrayLimit', { limit: MODELS_PER_GATEWAY_LIMIT }), `${path}.models`)
  }
  const modelSet = new Set<string>()
  const models = source.models.map((entry, modelIndex): ModelGatewayInput['models'][number] => {
    const model = object(entry, objectKeys.model, `${path}.models[${modelIndex}]`)
    const modelId = text(model.modelId, `${path}.models[${modelIndex}].modelId`, 256)
    if (/\s/.test(modelId)) throw new ModelGatewayImportError(t('core.gatewayImport.modelIdWhitespace'), `${path}.models[${modelIndex}].modelId`)
    if (modelSet.has(modelId)) throw new ModelGatewayImportError(t('core.gatewayImport.duplicateModelId'), `${path}.models[${modelIndex}].modelId`)
    modelSet.add(modelId)
    if (model.contextWindow !== undefined && (!Number.isSafeInteger(model.contextWindow) || (model.contextWindow as number) <= 0)) {
      throw new ModelGatewayImportError(t('core.gatewayImport.positiveTokenInt'), `${path}.models[${modelIndex}].contextWindow`)
    }
    if (model.displayName !== undefined && (typeof model.displayName !== 'string' || !model.displayName.trim()
      || model.displayName.trim().length > 128 || /[\u0000-\u001f\u007f]/.test(model.displayName))) {
      throw new ModelGatewayImportError(t('core.gatewayImport.optionalStringLength'), `${path}.models[${modelIndex}].displayName`)
    }
    const modelKind = model.modelKind
    if (modelKind !== undefined && modelKind !== 'chat' && modelKind !== 'image' && modelKind !== 'video' && modelKind !== 'audio') {
      throw new ModelGatewayImportError(t('core.gatewayImport.modelKindEnum'), `${path}.models[${modelIndex}].modelKind`)
    }
    const chat = isChatModel({ modelId, modelKind })
    const image = isImageModel({ modelId, modelKind })
    const host = model.imageHostModel
    if (host !== undefined && (!image || (host !== null && typeof host !== 'string'))) {
      throw new ModelGatewayImportError(t('core.gatewayImport.imageHostOnly'), `${path}.models[${modelIndex}].imageHostModel`)
    }
    let mediaConfig: MediaModelConfig | undefined
    if (Object.hasOwn(model, 'mediaConfig')) {
      if (chat) {
        throw new ModelGatewayImportError(t('core.gatewayImport.mediaDefaultsOnly'), `${path}.models[${modelIndex}].mediaConfig`)
      }
      if (!model.mediaConfig || typeof model.mediaConfig !== 'object' || Array.isArray(model.mediaConfig)) {
        throw new ModelGatewayImportError(t('core.gatewayImport.mediaDefaultsObject'), `${path}.models[${modelIndex}].mediaConfig`)
      }
      mediaConfig = model.mediaConfig as MediaModelConfig
    }
    if (model.contextWindow !== undefined && !chat) {
      throw new ModelGatewayImportError(t('core.gatewayImport.chatContextOnly'), `${path}.models[${modelIndex}].contextWindow`)
    }
    if (model.maxOutputTokens !== undefined) {
      if (!chat) {
        throw new ModelGatewayImportError(t('core.gatewayImport.chatMaxOutputOnly'), `${path}.models[${modelIndex}].maxOutputTokens`)
      }
      if (!Number.isSafeInteger(model.maxOutputTokens) || (model.maxOutputTokens as number) <= 0 || (model.maxOutputTokens as number) > 10_000_000) {
        throw new ModelGatewayImportError(t('core.gatewayImport.tokenRange'), `${path}.models[${modelIndex}].maxOutputTokens`)
      }
    }
    let capabilities: ModelGatewayModelCapabilitiesInput | undefined
    if (model.capabilities !== undefined) {
      if (!chat) {
        throw new ModelGatewayImportError(t('core.gatewayImport.chatCapsOnly'), `${path}.models[${modelIndex}].capabilities`)
      }
      const capObj = object(model.capabilities, objectKeys.capabilities, `${path}.models[${modelIndex}].capabilities`)
      const parsedCaps: ModelGatewayModelCapabilitiesInput = {}
      for (const capKey of ['vision', 'thinking', 'toolCalling', 'streamUsage'] as const) {
        if (capObj[capKey] === undefined) continue
        if (typeof capObj[capKey] !== 'boolean') {
          throw new ModelGatewayImportError(t('core.gatewayImport.capBoolean'), `${path}.models[${modelIndex}].capabilities.${capKey}`)
        }
        parsedCaps[capKey] = capObj[capKey]
      }
      if (Object.keys(parsedCaps).length) capabilities = parsedCaps
    }
    if (model.defaultTemperature !== undefined) {
      if (!chat) {
        throw new ModelGatewayImportError(t('core.gatewayImport.chatTempOnly'), `${path}.models[${modelIndex}].defaultTemperature`)
      }
      if (typeof model.defaultTemperature !== 'number' || !Number.isFinite(model.defaultTemperature) || model.defaultTemperature < 0 || model.defaultTemperature > 2) {
        throw new ModelGatewayImportError(t('core.gatewayImport.tempRange'), `${path}.models[${modelIndex}].defaultTemperature`)
      }
    }
    let defaultReasoningEffort: ModelReasoningEffort | undefined
    if (model.defaultReasoningEffort !== undefined) {
      if (!chat) {
        throw new ModelGatewayImportError(t('core.gatewayImport.chatEffortOnly'), `${path}.models[${modelIndex}].defaultReasoningEffort`)
      }
      const normalized = normalizeReasoningEffort(model.defaultReasoningEffort)
      if (!normalized) {
        throw new ModelGatewayImportError(t('core.gatewayImport.effortFormat'), `${path}.models[${modelIndex}].defaultReasoningEffort`)
      }
      defaultReasoningEffort = normalized
    }
    let supportedReasoningEfforts: string[] | undefined
    if (model.supportedReasoningEfforts !== undefined) {
      if (!chat) {
        throw new ModelGatewayImportError(t('core.gatewayImport.chatEffortListOnly'), `${path}.models[${modelIndex}].supportedReasoningEfforts`)
      }
      try {
        const validated = validateSupportedReasoningEfforts(model.supportedReasoningEfforts)
        if (validated.length > 0) supportedReasoningEfforts = validated
      } catch (err) {
        throw new ModelGatewayImportError(err instanceof Error ? err.message : t('core.gatewayImport.effortListInvalid'), `${path}.models[${modelIndex}].supportedReasoningEfforts`)
      }
    }
    let ultraReasoningEffort: ModelReasoningEffort | undefined
    if (model.ultraReasoningEffort !== undefined) {
      if (!chat) {
        throw new ModelGatewayImportError(t('core.gatewayImport.chatUltraOnly'), `${path}.models[${modelIndex}].ultraReasoningEffort`)
      }
      try {
        ultraReasoningEffort = parseUltraReasoningEffort(String(model.ultraReasoningEffort)) ?? undefined
      } catch (err) {
        throw new ModelGatewayImportError(err instanceof Error ? err.message : t('core.gatewayImport.ultraInvalid'), `${path}.models[${modelIndex}].ultraReasoningEffort`)
      }
    }
    let extraParams: Record<string, unknown> | undefined
    if (model.extraParams !== undefined) {
      if (!chat) {
        throw new ModelGatewayImportError(t('core.gatewayImport.chatExtraParamsOnly'), `${path}.models[${modelIndex}].extraParams`)
      }
      if (!model.extraParams || typeof model.extraParams !== 'object' || Array.isArray(model.extraParams)) {
        throw new ModelGatewayImportError(t('core.gatewayImport.extraParamsObject'), `${path}.models[${modelIndex}].extraParams`)
      }
      try {
        extraParams = parseChatExtraParams(JSON.stringify(model.extraParams)) ?? undefined
      } catch (err) {
        throw new ModelGatewayImportError(err instanceof Error ? err.message : t('core.gatewayImport.extraParamsInvalid'), `${path}.models[${modelIndex}].extraParams`)
      }
    }
    return {
      modelId,
      ...(modelKind ? { modelKind } : image ? { modelKind: 'image' } : {}),
      ...(model.displayName !== undefined ? { displayName: model.displayName.trim() } : {}),
      ...(host === null || typeof host === 'string' ? { imageHostModel: host } : {}),
      ...(mediaConfig ? { mediaConfig } : {}),
      ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow as number } : {}),
      ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens as number } : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(model.defaultTemperature !== undefined ? { defaultTemperature: model.defaultTemperature as number } : {}),
      ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
      ...(supportedReasoningEfforts !== undefined ? { supportedReasoningEfforts } : {}),
      ...(ultraReasoningEffort !== undefined ? { ultraReasoningEffort } : {}),
      ...(extraParams ? { extraParams } : {})
    }
  })
  for (const [modelIndex, model] of models.entries()) {
    const issue = imageHostProblem(model.modelId, model.imageHostModel, models)
    if (issue) throw new ModelGatewayImportError(issue, `${path}.models[${modelIndex}].imageHostModel`)
  }
  return {
    key: source.key,
    name,
    apiFormat: source.apiFormat as ModelGatewayApiFormat,
    baseUrl: normalizeGatewayBaseUrl(source.baseUrl, `${path}.baseUrl`, preview || source.allowInsecureHttp === true),
    ...(!preview && source.allowInsecureHttp ? { allowInsecureHttp: true } : {}),
    auth: { type: auth.type as ModelGatewayAuthType, ...(headers.length ? { requiredHeaders: [...headerSet].sort() } : {}) },
    models
  }
}

/** 预览只允许读出 HTTP 地址；文件里的许可永远不能代替用户在当前窗口的确认。 */
function readGatewayDocument(value: unknown, stage: 'preview' | 'request'): ModelGatewayDocument {
  const root = object(value, objectKeys.root, t('core.gatewayImport.configFile'))
  if (root.kind !== 'aether-model-gateways') {
    throw new ModelGatewayImportError(t('core.gatewayImport.invalidKind'), 'kind')
  }
  if (root.schemaVersion !== 1 || !Number.isInteger(root.schemaVersion)) {
    throw new ModelGatewayImportError(t('core.gatewayImport.unsupportedVersion'), 'schemaVersion')
  }
  if (!Array.isArray(root.gateways) || !root.gateways.length || root.gateways.length > MODEL_GATEWAY_LIMIT) {
    throw new ModelGatewayImportError(t('core.gatewayImport.gatewayCountLimit', { limit: MODEL_GATEWAY_LIMIT }), 'gateways')
  }
  const gateways = root.gateways.map((entry, index) => normalizeGateway(entry, index, stage === 'preview'))
  if (gateways.reduce((count, gateway) => count + gateway.models.length, 0) > IMPORTED_MODELS_LIMIT) {
    throw new ModelGatewayImportError(t('core.gatewayImport.importedModelsLimit', { limit: IMPORTED_MODELS_LIMIT }), 'gateways')
  }
  const seen = new Map<string, number>()
  gateways.forEach((gateway, index) => {
    const previous = seen.get(gateway.key)
    if (previous !== undefined) {
      throw new ModelGatewayImportError(t('core.gatewayImport.duplicateGatewayKey', { key: gateway.key, first: previous + 1, second: index + 1 }), 'gateways')
    }
    seen.set(gateway.key, index)
  })
  return { kind: 'aether-model-gateways', schemaVersion: 1, gateways }
}

export function parseModelGatewayDraft(value: unknown): ModelGatewayDocument {
  return readGatewayDocument(value, 'preview')
}

export function parseModelGatewayDocument(value: unknown): ModelGatewayDocument {
  return readGatewayDocument(value, 'request')
}

export interface CodexGatewayImport {
  document: ModelGatewayDocument
  credentials: ModelGatewayCredentials
}

/** A file can describe an HTTP endpoint, but cannot authorize sending credentials to it. */
export function parseCodexGatewayConfig(source: string, catalog?: readonly CodexCatalogModel[]): CodexGatewayImport {
  if (new TextEncoder().encode(source).byteLength > MODEL_GATEWAY_FILE_LIMIT_BYTES) throw new ModelGatewayImportError(t('core.gatewayImport.configTooLarge'))
  const provider = readActiveCodexGateway(source)
  if (provider.catalogReference && !catalog) throw new ModelGatewayImportError(t('core.gatewayImport.catalogRequired'))
  if (!provider.catalogReference && catalog) throw new ModelGatewayImportError(t('core.gatewayImport.catalogUnreferenced'))

  const models: ModelGatewayInput['models'] = []
  const current = provider.model
  const currentEntry = current ? catalog?.find(entry => entry.slug === current) : undefined
  // Only a user-selected conversation model can supply a real host. List order or the ability to read images says nothing about tool execution.
  const conversation = current && !isImageModel({ modelId: current, modelKind: currentEntry?.modelKind }) && !currentEntry?.nonTextOutput
    && (currentEntry?.modelKind === 'chat' || !/^(?:whisper-|tts-|(?:.+-)?(?:mini-)?tts(?:-|$)|text-embedding-|(?:omni|text)-moderation-)/i.test(current))
  const host = provider.usesResponses && conversation && currentEntry?.supportedInApi !== false ? current : undefined
  const add = (modelId: string, entry?: CodexCatalogModel): void => {
    const identity = { modelId, ...(entry?.modelKind ? { modelKind: entry.modelKind } : {}) }
    const chatModel = isChatModel(identity) && !entry?.nonTextOutput
    const isActive = modelId === current
    const supportsThinking = chatModel && Boolean(entry?.supportsThinking || (isActive && provider.reasoningPreference === 'on'))
    const defaultReasoningEffort = !chatModel
      ? undefined
      : isActive && provider.reasoningPreference === 'off'
        ? (supportsThinking ? 'none' : undefined)
        : (isActive ? provider.reasoningEffort : undefined) ?? entry?.defaultReasoningEffort
    const baseSupportedEfforts = chatModel ? (entry?.supportedReasoningEfforts ?? []) : []
    const supportedReasoningEfforts = chatModel
      ? (() => {
          const merged = [...baseSupportedEfforts]
          if (
            isActive
            && provider.reasoningEffort
            && merged.length > 0
            && !merged.includes(provider.reasoningEffort)
            && merged.length < SUPPORTED_REASONING_EFFORTS_MAX_ITEMS
          ) {
            merged.push(provider.reasoningEffort)
          }
          return merged.length > 0 ? merged : undefined
        })()
      : undefined
    models.push({
      ...identity,
      ...(entry?.displayName ? { displayName: entry.displayName } : {}),
      ...(host && isImageModel(identity) ? { imageHostModel: host } : {}),
      ...(supportsThinking ? { capabilities: { thinking: true } } : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      ...(supportedReasoningEfforts ? { supportedReasoningEfforts } : {}),
      ...(entry?.ultraReasoningEffort ? { ultraReasoningEffort: entry.ultraReasoningEffort } : {})
    })
  }
  // An explicitly configured model remains selectable even if hidden from the default picker.
  // A catalog's explicit “not supported in API” also applies to an API gateway's active model.
  if (current && currentEntry?.supportedInApi !== false) add(current, currentEntry)
  for (const item of catalog ?? []) {
    if (item.slug !== current && item.supportedInApi !== false && (!item.visibility || item.visibility === 'list')) add(item.slug, item)
  }
  if (!models.length) throw new ModelGatewayImportError(catalog ? t('core.gatewayImport.catalogNoModels') : t('core.gatewayImport.noModelsDeclared'))
  const key = 'codex-' + provider.providerId.toLowerCase().replaceAll('_', '-')
  const headers = Object.keys(provider.headers)
  const document = parseModelGatewayDraft({
    kind: 'aether-model-gateways', schemaVersion: 1,
    gateways: [{ key, name: provider.name, apiFormat: 'openai-responses', baseUrl: provider.baseUrl,
      auth: { type: 'bearer', ...(headers.length ? { requiredHeaders: headers } : {}) }, models }]
  })
  const checked = validateModelGatewaySecrets(document.gateways[0], { apiKey: provider.apiKey, extraHeaders: provider.headers })
  return { document, credentials: { [key]: { ...checked, apiKey: provider.apiKey } } }
}

/** 解析的文件内容只进入内存草稿；不会读取路径、自动目录或任何密钥存储。 */
export function parseModelGatewayFileText(source: string): ModelGatewayDocument {
  if (new TextEncoder().encode(source).byteLength > MODEL_GATEWAY_FILE_LIMIT_BYTES) {
    throw new ModelGatewayImportError(t('core.gatewayImport.configTooLarge'))
  }
  let value: unknown
  try { value = JSON.parse(source) } catch { throw new ModelGatewayImportError(t('core.gatewayImport.invalidJsonFile')) }
  return parseModelGatewayDraft(value)
}

export function validateModelGatewaySecrets(input: ModelGatewayInput, secrets?: ModelGatewaySecrets, preserveApiKey = false): ModelGatewaySecrets {
  const result: ModelGatewaySecrets = {}
  if (secrets?.apiKey !== undefined) {
    if (typeof secrets.apiKey !== 'string' || !secrets.apiKey.trim() ||
      (preserveApiKey ? secrets.apiKey : secrets.apiKey.trim()).length > 4096 || /[\r\n\u0000]/.test(secrets.apiKey)) {
      throw new ModelGatewayImportError(t('core.gatewayImport.apiKeyFormat'), 'credentials.apiKey')
    }
    if (input.auth.type === 'none') throw new ModelGatewayImportError(t('core.gatewayImport.noAuthNoKey'), 'credentials.apiKey')
    result.apiKey = preserveApiKey ? secrets.apiKey : secrets.apiKey.trim()
  }
  if (secrets?.extraHeaders !== undefined) {
    if (!secrets.extraHeaders || typeof secrets.extraHeaders !== 'object' || Array.isArray(secrets.extraHeaders)) {
      throw new ModelGatewayImportError(t('core.gatewayImport.invalidExtraHeaders'), 'credentials.extraHeaders')
    }
    const expected = new Set(input.auth.requiredHeaders ?? [])
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(secrets.extraHeaders)) {
      const key = name.toLowerCase()
      if (!expected.has(key)) throw new ModelGatewayImportError(t('core.gatewayImport.undeclaredHeader'), 'credentials.extraHeaders')
      if (Object.hasOwn(headers, key)) throw new ModelGatewayImportError(t('core.gatewayImport.duplicateHeaderName'), 'credentials.extraHeaders')
      if (input.apiFormat === 'openai-responses') {
        if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) {
          throw new ModelGatewayImportError(t('core.gatewayImport.invalidHeaderValue'), 'credentials.extraHeaders')
        }
        headers[key] = value
      } else {
        try { headers[key] = requestHeaderValue(value) }
        catch (error) { throw new ModelGatewayImportError((error as Error).message, 'credentials.extraHeaders') }
      }
    }
    if (Object.keys(headers).length) result.extraHeaders = headers
  }
  return result
}

export function isImagesOnlyGateway(gateway: ModelGatewayInput): boolean {
  return gateway.apiFormat !== 'openai-responses' && gateway.models.length > 0
    && gateway.models.every(model => isImageModel(model) && !model.imageHostModel)
}

export function gatewayHttpImportProblem(gateway: ModelGatewayInput, mode: EngineMode, consent: Record<string, boolean>): string | null {
  if (!gateway.baseUrl.startsWith('http:')) return null
  if (mode === 'remote') return t('core.gatewayImport.remoteNoHttp')
  return consent[gateway.key] === true ? null : t('core.gatewayImport.trustRequired', { name: gateway.name })
}

export function buildModelGatewayImportRequest(
  document: ModelGatewayDocument,
  credentials: ModelGatewayCredentials,
  models: ModelGatewayModelSelection,
  insecureConsent: Record<string, boolean> = {},
  mode: EngineMode = 'embedded',
  imageHostEdits: GatewayImageHostEdits = new Map(),
  headerDrafts: GatewayHeaderDraft = new Map(),
  contextWindowEdits: GatewayContextWindowEdits = new Map(),
  importSource?: ModelGatewayImportRequest['importSource']
): ModelGatewayImportRequest {
  const localCodex = mode === 'embedded' && importSource === 'codex-toml'
  const draft = parseModelGatewayDraft(document)
  const gateways: ModelGatewayInput[] = []
  const selected: ModelGatewayModelSelection = {}
  const checkedCredentials: ModelGatewayCredentials = {}
  for (const gateway of draft.gateways) {
    const ids = Object.hasOwn(models, gateway.key) ? models[gateway.key] : []
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length || ids.some(id => !gateway.models.some(model => model.modelId === id))) {
      throw new ModelGatewayImportError(t('core.gatewayImport.selectionInvalid'), `models.${gateway.key}`)
    }
    // 引擎会在缺少 modelIds 时导入该网关的所有模型，因此未选网关必须从文档中省略。
    if (!ids.length) continue
    const problem = gatewayHttpImportProblem(gateway, mode, insecureConsent)
    if (problem) throw new ModelGatewayImportError(problem)
    // Legacy engines validate the whole submitted catalog. An unselected image or a redundant
    // chat marker must not prevent importing the user's selected, ordinary conversation models.
    const included = new Set(ids)
    const selectedModels = gateway.models.filter(model => included.has(model.modelId)).map(model => {
      const host = imageHostEdits.get(gatewayModelKey(gateway.key, model.modelId))
      const context = contextWindowEdits.get(gatewayModelKey(gateway.key, model.modelId)) ?? ''
      const contextWindow = context.trim() ? parseContextWindow(context) : null
      if (contextWindow !== null && !isChatModel(model)) throw new ModelGatewayImportError(t('core.gatewayImport.chatContextOnly'), model.modelId)
      const withContext = contextWindow === null ? model : { ...model, contextWindow }
      if (host !== undefined && isImageModel(model)) {
        const problem = imageHostProblem(model.modelId, host, gateway.models)
        if (problem) throw new ModelGatewayImportError(problem, model.modelId)
        return { ...withContext, imageHostModel: host }
      }
      if (model.modelKind !== 'chat' || isImageModel({ modelId: model.modelId })) return withContext
      const { modelKind: _redundant, ...chat } = withContext
      return chat
    })
    const additions = headerDrafts.get(gateway.key) ?? []
    if (additions.length && !isImagesOnlyGateway(gateway)) throw new ModelGatewayImportError(t('core.gatewayImport.imagesApiHeadersOnly'))
    const names = new Set(gateway.auth.requiredHeaders ?? [])
    const values = new Map<string, string>()
    for (const row of additions) {
      const name = requestHeaderName(row.name.trim())
      if (names.has(name)) throw new ModelGatewayImportError(t('core.gatewayImport.duplicateHeaderName'))
      names.add(name)
      values.set(name, requestHeaderValue(row.value))
    }
    if (names.size > imageHeaderLimit) throw new ModelGatewayImportError(t('core.gatewayImport.maxCustomHeaders'))
    const submitted = { ...gateway, models: selectedModels,
      auth: { ...gateway.auth, ...(names.size ? { requiredHeaders: [...names].sort() } : {}) },
      ...(gateway.baseUrl.startsWith('http:') ? { allowInsecureHttp: true } : {}) }
    if (submitted.apiFormat !== 'openai-responses' && !isImagesOnlyGateway(submitted)) {
      throw new ModelGatewayImportError(t('core.gatewayImport.imagesApiModelsOnly'))
    }
    gateways.push(submitted)
    selected[gateway.key] = [...ids]
    const draftCredential = credentials[gateway.key]
    const extraHeaders = Object.fromEntries([
      ...Object.entries(draftCredential?.extraHeaders ?? {}).filter(([, value]) => value !== ''),
      ...values
    ])
    const credential = validateModelGatewaySecrets(submitted, {
      apiKey: draftCredential?.apiKey === '' ? undefined : draftCredential?.apiKey,
      extraHeaders
    }, localCodex)
    if (credential.apiKey || credential.extraHeaders) checkedCredentials[gateway.key] = credential
  }
  if (!gateways.length) throw new ModelGatewayImportError(t('core.gatewayImport.selectAtLeastOne'))
  return { document: parseModelGatewayDocument({ ...draft, gateways }), credentials: checkedCredentials, models: selected,
    ...(localCodex ? { importSource } : {}) }
}
