import {
  codexConfigTable as table,
  isCodexThinkingEffort,
  normalizeCodexReasoningEffort,
  readActiveCodexConfig,
  type CodexReasoningEffort
} from '../../../../shared/codex-model-catalog'
import { isDisableReasoningEffort } from '../../../../shared/reasoning-effort'
import { t } from '../i18n'

interface ActiveCodexGateway {
  providerId: string
  name: string
  model?: string
  usesResponses: boolean
  catalogReference?: string
  reasoningEffort?: CodexReasoningEffort
  reasoningPreference?: 'on' | 'off'
  baseUrl: string
  apiKey: string
  headers: Record<string, string>
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(t('core.codexGateway.missingField', { field }))
  return value
}

/** Resolve only the provider selected by this file. A profile may override the model and provider independently. */
export function readActiveCodexGateway(source: string): ActiveCodexGateway {
  const { config, active, catalogReference } = readActiveCodexConfig(source)
  const configuredModel = active?.model ?? config.model
  const model = configuredModel === undefined ? undefined : requiredString(configuredModel, 'model').trim()
  const configuredEffort = active?.model_reasoning_effort ?? config.model_reasoning_effort
  const rawEffort = typeof configuredEffort === 'string' ? configuredEffort.trim() : ''
  const reasoningPreference = rawEffort
    ? (isDisableReasoningEffort(rawEffort) ? 'off' : isCodexThinkingEffort(rawEffort) ? 'on' : undefined)
    : undefined
  const reasoningEffort = normalizeCodexReasoningEffort(configuredEffort)
  const providerId = requiredString(active?.model_provider ?? config.model_provider, 'model_provider')
  const provider = table(table(active?.model_providers ?? config.model_providers)?.[providerId])
  if (!provider) throw new Error(t('core.codexGateway.providerNotFound'))
  if (provider.wire_api !== undefined && provider.wire_api !== 'responses') throw new Error(t('core.codexGateway.wireApiUnsupported'))
  for (const key of ['env_http_headers', 'query_params'] as const) {
    if (provider[key] === undefined) continue
    const fields = table(provider[key])
    if (!fields || Object.keys(fields).length) throw new Error(t('core.codexGateway.envOrQueryUnsupported'))
  }
  if (provider.experimental_bearer_token === undefined) {
    throw new Error(t('core.codexGateway.missingBearerToken'))
  }
  const headers = provider.http_headers === undefined ? {} : table(provider.http_headers)
  if (!headers) throw new Error(t('core.codexGateway.headersMustBeTable'))
  return {
    providerId, model, catalogReference,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(reasoningPreference ? { reasoningPreference } : {}),
    usesResponses: provider.wire_api === 'responses', name: requiredString(provider.name, 'name'), baseUrl: requiredString(provider.base_url, 'base_url'),
    apiKey: requiredString(provider.experimental_bearer_token, 'experimental_bearer_token'),
    headers: Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, requiredString(value, t('core.codexGateway.headerValueField'))]))
  }
}
