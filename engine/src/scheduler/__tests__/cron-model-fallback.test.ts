import { describe, expect, it, vi } from 'vitest'
import { resolveAutomationDefaultModel } from '../cron-model-fallback.js'
import type { ModelsStore } from '../../storage/sqlite/models.js'
import type { ModelGatewayStore } from '../../storage/models/model-gateways.js'
import type { RootRun } from '../../storage/root-runs/index.js'

type ModelForUse = Awaited<ReturnType<ModelsStore['getModels']>>[number]
type ModelConfig = Awaited<ReturnType<ModelGatewayStore['getModels']>>[number]

const chatModel = (overrides: Partial<ModelForUse> = {}): ModelForUse => ({
  id: 'm-1',
  tenantId: 'default',
  modelId: 'gpt-4.1',
  provider: 'openai',
  isEnabled: true,
  displayName: 'GPT-4.1',
  apiKey: 'sk-test',
  baseUrl: 'https://api.example.invalid/v1',
  capabilities: {},
  ...overrides,
} as ModelForUse)

const gatewayModel = (overrides: Partial<ModelConfig> = {}): ModelConfig => ({
  id: 'gw-1',
  tenantId: 'default',
  modelId: 'claude-sonnet-4',
  provider: 'anthropic',
  apiFormat: 'anthropic',
  baseUrl: 'https://gateway.example.invalid',
  isEnabled: true,
  capabilities: {},
  ...overrides,
} as ModelConfig)

const runOf = (modelId: string, actualModelId?: string): RootRun => ({
  runId: 'run-' + modelId,
  sessionId: 'sess-1',
  turnId: 'turn-1',
  modelId,
  actualModelId,
  status: 'succeeded',
} as RootRun)

describe('resolveAutomationDefaultModel', () => {
  it('inherits the latest enabled chat model from the target session and skips disabled/non-chat/placeholder entries', async () => {
    const models = [
      chatModel({ id: 'img-1', modelId: 'gpt-image-1', modelKind: 'image' }),
      chatModel({ id: 'm-disabled', modelId: 'old-model', isEnabled: false }),
      chatModel({ id: 'm-chat', modelId: 'deepseek-chat' }),
    ]
    const result = await resolveAutomationDefaultModel({
      tenantId: 'default',
      sessionId: 'sess-1',
      targetKind: 'session',
      modelsStore: {
        getModels: vi.fn(async (_tenant, lookup) =>
          models.filter(m =>
            (!lookup?.enabledOnly || m.isEnabled) &&
            (!lookup?.reference || m.id === lookup.reference || m.modelId === lookup.reference)
          )
        ),
      },
      gatewayStore: { getModels: async () => [], getModelById: async () => null },
      rootRunStore: {
        list: async () => [
          runOf('deepseek-chat'),
          runOf('old-model'),
          runOf('gpt-image-1'),
          runOf('当前配置 of AI'),
        ],
      },
      getConfig: async () => null,
      env: {},
    })
    expect(result).toMatchObject({ kind: 'model', source: 'session', modelId: 'deepseek-chat', reference: 'm-chat' })
  })

  it('falls back to configured LLM_PRIMARY_MODEL before picking an arbitrary stored chat model', async () => {
    const result = await resolveAutomationDefaultModel({
      tenantId: 'default',
      sessionId: 'sess-new',
      targetKind: 'standalone',
      modelsStore: { getModels: async () => [chatModel({ id: 'm-1', modelId: 'other-model' })] },
      gatewayStore: { getModels: async () => [], getModelById: async () => null },
      rootRunStore: { list: async () => [] },
      getConfig: async key => key === 'LLM_PRIMARY_MODEL' ? 'configured-primary' : null,
      env: {},
    })
    expect(result).toEqual({ kind: 'configured', source: 'default-config', modelId: 'configured-primary' })
  })

  it('falls back to first enabled chat model (or gateway model) when no primary config exists', async () => {
    const gwResult = await resolveAutomationDefaultModel({
      tenantId: 'default',
      sessionId: 'sess-new',
      targetKind: 'workspace',
      modelsStore: { getModels: async () => [chatModel({ id: 'img-only', modelId: 'flux', modelKind: 'image' })] },
      gatewayStore: { getModels: async () => [gatewayModel()], getModelById: async () => null },
      rootRunStore: { list: async () => [] },
      getConfig: async () => null,
      env: {},
    })
    expect(gwResult).toMatchObject({ kind: 'gateway', source: 'enabled-gateway', modelId: 'claude-sonnet-4', reference: 'gw-1' })
  })

  it('preserves env-credentials fallback when an API key or Ollama endpoint is configured', async () => {
    const result = await resolveAutomationDefaultModel({
      tenantId: 'default',
      sessionId: 'sess-new',
      targetKind: 'standalone',
      modelsStore: { getModels: async () => [] },
      gatewayStore: { getModels: async () => [], getModelById: async () => null },
      rootRunStore: { list: async () => [] },
      getConfig: async () => null,
      env: { OPENAI_API_KEY: 'sk-env' },
    })
    expect(result).toEqual({ kind: 'env-fallback', source: 'env-credentials' })
  })

  it('returns an actionable missing error when no model and no credentials exist', async () => {
    const result = await resolveAutomationDefaultModel({
      tenantId: 'default',
      sessionId: 'sess-new',
      targetKind: 'session',
      modelsStore: { getModels: async () => [] },
      gatewayStore: { getModels: async () => [], getModelById: async () => null },
      rootRunStore: { list: async () => [] },
      getConfig: async () => null,
      env: {},
    })
    expect(result.kind).toBe('missing')
    if (result.kind === 'missing') {
      expect(result.message).toContain('定时任务未指定可用模型')
    }
  })
})
