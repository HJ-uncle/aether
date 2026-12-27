import { modelKindOf } from '../core/model-kind.js'
import type { ModelsStore } from '../storage/sqlite/models.js'
import type { ModelGatewayStore } from '../storage/models/model-gateways.js'
import type { RootRun } from '../storage/root-runs/index.js'

type ModelForUse = Awaited<ReturnType<ModelsStore['getModels']>>[number]
type GatewayModelConfig = Awaited<ReturnType<ModelGatewayStore['getModels']>>[number]

const PLACEHOLDER_MODEL_NAME = '当前配置 of AI'
const FALLBACK_CONFIG_KEYS = [
  'OPENAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'DASHSCOPE_API_KEY',
  'QWEN_API_KEY',
  'ANTHROPIC_API_KEY',
  'OLLAMA_BASE_URL',
] as const

export interface AutomationDefaultModelDeps {
  tenantId: string
  sessionId: string
  targetKind: 'session' | 'standalone' | 'workspace'
  modelsStore: { getModels(tenantId: string, lookup?: { reference?: string; enabledOnly?: boolean }): Promise<ModelForUse[]> }
  gatewayStore: {
    getModels(tenantId: string): Promise<GatewayModelConfig[]>
    getModelById(id: string, tenantId: string): Promise<GatewayModelConfig | null>
  }
  rootRunStore: { list(tenantId: string, sessionId: string): Promise<RootRun[]> }
  getConfig(key: string): Promise<string | null | undefined>
  env?: NodeJS.ProcessEnv
}

export type AutomationDefaultModelResolution =
  | { kind: 'model'; source: 'session' | 'enabled-chat'; modelId: string; reference: string; record: ModelForUse }
  | { kind: 'gateway'; source: 'session' | 'enabled-gateway'; modelId: string; reference: string; record: GatewayModelConfig }
  | { kind: 'configured'; source: 'default-config'; modelId: string }
  | { kind: 'env-fallback'; source: 'env-credentials' }
  | { kind: 'missing'; message: string }

function nonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed && trimmed !== PLACEHOLDER_MODEL_NAME ? trimmed : undefined
}

function isUsableChatRecord(record: { isEnabled: boolean } & Parameters<typeof modelKindOf>[0]): boolean {
  return Boolean(record.isEnabled) && modelKindOf(record) === 'chat'
}

/**
 * Resolve a server-side default chat model for automation runs that omit an
 * explicit model (and whose bound Agent has no model set).
 *
 * Callers cannot inject model/credentials through cron HTTP dispatch for
 * security reasons, so inheritance stays strictly inside server stores.
 */
export async function resolveAutomationDefaultModel(
  deps: AutomationDefaultModelDeps,
): Promise<AutomationDefaultModelResolution> {
  const env = deps.env ?? process.env

  // 1. Reuse the target session's latest enabled chat model when available.
  if (deps.targetKind === 'session') {
    const runs = await deps.rootRunStore.list(deps.tenantId, deps.sessionId).catch(() => [] as RootRun[])
    for (let i = runs.length - 1; i >= 0; i--) {
      const candidate = nonEmpty(runs[i]?.actualModelId) ?? nonEmpty(runs[i]?.modelId)
      if (!candidate) continue
      const gatewayMatch = await deps.gatewayStore.getModelById(candidate, deps.tenantId).catch(() => null)
      if (gatewayMatch && isUsableChatRecord(gatewayMatch)) {
        return {
          kind: 'gateway',
          source: 'session',
          modelId: gatewayMatch.modelId,
          reference: gatewayMatch.id,
          record: gatewayMatch,
        }
      }
      const matches = await deps.modelsStore.getModels(deps.tenantId, { reference: candidate, enabledOnly: true }).catch(() => [] as ModelForUse[])
      const modelMatch = matches.find(m => (m.id === candidate || m.modelId === candidate) && isUsableChatRecord(m))
      if (modelMatch) {
        return {
          kind: 'model',
          source: 'session',
          modelId: modelMatch.modelId,
          reference: modelMatch.id,
          record: modelMatch,
        }
      }
    }
  }

  // 2. Respect explicit system_config / environment primary model when set.
  const configuredPrimary = nonEmpty(await deps.getConfig('LLM_PRIMARY_MODEL').catch(() => undefined))
    ?? nonEmpty(env.LLM_PRIMARY_MODEL)
    ?? nonEmpty(env.LLM_MODEL)
  if (configuredPrimary) {
    return { kind: 'configured', source: 'default-config', modelId: configuredPrimary }
  }

  // 3. Fall back to the first enabled chat model stored for this tenant.
  const enabledModels = await deps.modelsStore.getModels(deps.tenantId, { enabledOnly: true }).catch(() => [] as ModelForUse[])
  const firstChat = enabledModels.find(isUsableChatRecord)
  if (firstChat) {
    return {
      kind: 'model',
      source: 'enabled-chat',
      modelId: firstChat.modelId,
      reference: firstChat.id,
      record: firstChat,
    }
  }

  const gatewayModels = await deps.gatewayStore.getModels(deps.tenantId).catch(() => [] as GatewayModelConfig[])
  const firstGateway = gatewayModels.find(isUsableChatRecord)
  if (firstGateway) {
    return {
      kind: 'gateway',
      source: 'enabled-gateway',
      modelId: firstGateway.modelId,
      reference: firstGateway.id,
      record: firstGateway,
    }
  }

  // 4. Preserve headless env/system_config credential fallback when configured.
  for (const key of FALLBACK_CONFIG_KEYS) {
    if (nonEmpty(env[key]) || nonEmpty(await deps.getConfig(key).catch(() => undefined))) {
      return { kind: 'env-fallback', source: 'env-credentials' }
    }
  }

  return {
    kind: 'missing',
    message: '定时任务未指定可用模型：请在任务绑定的 Agent 中配置模型、在设置中启用至少一个对话模型，或配置 LLM_PRIMARY_MODEL 与 API Key 环境变量。',
  }
}
