/**
 * 长期记忆设置客户端。
 *
 * 记忆设置由引擎按 tenant + sessionId 持久化，渲染层不复制一份到
 * localStorage。这样本地与远端连接的会话都以服务端确认值为准。
 */
import { request } from './client'
import { assertEngineSource, getEngineSource } from './source'
import { t } from '../i18n'

export type MemoryScope = 'off' | 'global' | 'session'
export type MemoryReadScope = 'global' | 'session'
export type MemoryPolicyMode = 'off' | 'explicit' | 'auto' | null
export const MEMORY_POLICY_VERSION = 1 as const

export interface MemoryPreferences {
  globalEnabled: boolean
  sessionDefaultEnabled: boolean
  enabled: boolean
  mode?: MemoryPolicyMode
  memoryPolicyVersion?: number
}
export type MemoryPreferencesPatch = Partial<Pick<MemoryPreferences, 'globalEnabled' | 'sessionDefaultEnabled'>> & {
  mode?: Exclude<MemoryPolicyMode, null>
}

export interface MemorySettings {
  sessionId: string
  memoryScope: MemoryScope
  effectiveScope: MemoryScope
  /** 引擎是否启用了长期记忆能力（环境变量关闭时为 false）。 */
  enabled: boolean
  /** New engines expose independent global and session policies. */
  globalEnabled?: boolean
  sessionDefaultEnabled?: boolean
  sessionOverride?: boolean | null
  sessionEnabled?: boolean
  effectiveScopes?: MemoryReadScope[]
  mode?: MemoryPolicyMode
  memoryPolicyVersion?: number
}

export const MEMORY_DISABLED_REASON = 'MEMORY_DISABLED_BY_SERVER'
/** @deprecated Prefer getMemoryDisabledMessage() for reactive locale updates. */
export const MEMORY_DISABLED_MESSAGE = '服务端已关闭长期记忆，请在服务端启用后重试。'
export function getMemoryDisabledMessage(): string { return t('core.memory.disabled') }
export const MEMORY_MODE_NOT_AUTO_REASON = 'MEMORY_MODE_NOT_AUTO'

function parseMemoryMode(value: unknown): MemoryPolicyMode | undefined {
  if (value === undefined) return undefined
  if (value === null || value === 'off' || value === 'explicit' || value === 'auto') return value
  throw new Error(t('core.memory.unknownMode'))
}

/** A rejected capability change confirms that the requested scope was not saved. */
export class MemoryDisabledError extends Error {
  constructor(readonly settings?: MemorySettings, readonly preferences?: MemoryPreferences) {
    super(getMemoryDisabledMessage())
    this.name = 'MemoryDisabledError'
  }
}

export const MEMORY_SCOPES: readonly MemoryScope[] = ['off', 'global', 'session']

export interface MemoryScopeDescriptor {
  value: MemoryScope
  label: string
  summary: string
}

export const MEMORY_SCOPE_DESCRIPTORS: readonly MemoryScopeDescriptor[] = [
  { value: 'off', get label() { return t('core.memory.scopeOffLabel') }, get summary() { return t('core.memory.scopeOffSummary') } },
  { value: 'global', get label() { return t('core.memory.scopeGlobalLabel') }, get summary() { return t('core.memory.scopeGlobalSummary') } },
  { value: 'session', get label() { return t('core.memory.scopeSessionLabel') }, get summary() { return t('core.memory.scopeSessionSummary') } }
]

export function isMemoryScope(value: unknown): value is MemoryScope {
  return typeof value === 'string' && (MEMORY_SCOPES as readonly string[]).includes(value)
}

/** 兼容服务端将 scope 命名为 memoryScope 的两种响应包装。 */
export function parseMemorySettings(data: unknown, expectedSessionId: string): MemorySettings {
  if (!data || typeof data !== 'object') throw new Error(t('core.memory.invalidSettings'))
  const value = data as Record<string, unknown>
  const sessionId = typeof value.sessionId === 'string' ? value.sessionId : expectedSessionId
  if (sessionId !== expectedSessionId) throw new Error(t('core.memory.sessionMismatch'))
  const memoryScope = value.memoryScope ?? value.scope
  if (!isMemoryScope(memoryScope)) throw new Error(t('core.memory.unknownScopeResponse'))
  const enabled = value.enabled !== false
  const effectiveScope = !enabled ? 'off' : isMemoryScope(value.effectiveScope) ? value.effectiveScope : memoryScope
  for (const field of ['globalEnabled', 'sessionDefaultEnabled', 'sessionEnabled'] as const) {
    if (value[field] !== undefined && typeof value[field] !== 'boolean') throw new Error(t('core.memory.invalidToggle'))
  }
  if (value.sessionOverride !== undefined && value.sessionOverride !== null && typeof value.sessionOverride !== 'boolean') {
    throw new Error(t('core.memory.invalidOverride'))
  }
  if (value.effectiveScopes !== undefined && (!Array.isArray(value.effectiveScopes) ||
    value.effectiveScopes.some(scope => scope !== 'global' && scope !== 'session') || new Set(value.effectiveScopes).size !== value.effectiveScopes.length)) {
    throw new Error(t('core.memory.unknownEffectiveScope'))
  }
  const mode = parseMemoryMode(value.mode)
  const memoryPolicyVersion = typeof value.memoryPolicyVersion === 'number' && Number.isInteger(value.memoryPolicyVersion)
    ? value.memoryPolicyVersion
    : undefined
  return {
    sessionId,
    memoryScope,
    effectiveScope,
    enabled,
    ...(typeof value.globalEnabled === 'boolean' ? { globalEnabled: value.globalEnabled } : {}),
    ...(typeof value.sessionDefaultEnabled === 'boolean' ? { sessionDefaultEnabled: value.sessionDefaultEnabled } : {}),
    ...(value.sessionOverride === null || typeof value.sessionOverride === 'boolean' ? { sessionOverride: value.sessionOverride } : {}),
    ...(typeof value.sessionEnabled === 'boolean' ? { sessionEnabled: value.sessionEnabled } : {}),
    ...(Array.isArray(value.effectiveScopes) ? { effectiveScopes: enabled ? value.effectiveScopes as MemoryReadScope[] : [] } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(memoryPolicyVersion !== undefined ? { memoryPolicyVersion } : {})
  }
}

export async function getMemorySettings(sessionId: string): Promise<MemorySettings> {
  if (!sessionId) throw new Error(t('core.memory.missingSessionRead'))
  const source = getEngineSource()
  const result = await request({ method: 'GET', path: '/memory/settings', query: { sessionId } })
  assertEngineSource(source)
  if (!result.ok) throw new Error(result.message || t('core.memory.readFailed'))
  return parseMemorySettings(result.data, sessionId)
}

export async function setMemoryScope(sessionId: string, memoryScope: MemoryScope): Promise<MemorySettings> {
  if (!sessionId) throw new Error(t('core.memory.missingSessionSwitch'))
  if (!isMemoryScope(memoryScope)) throw new Error(t('core.memory.unknownScopeArg', { scope: String(memoryScope) }))
  const source = getEngineSource()
  const result = await request({
    method: 'PUT',
    path: '/memory/settings',
    body: { sessionId, memoryScope }
  })
  assertEngineSource(source)
  if (!result.ok) throw memoryRequestError(result, t('core.memory.switchFailed'), sessionId)
  // Older compatible engines may acknowledge a successful PUT with no body.
  // The requested scope is still the confirmed value in that case.
  if (result.data === undefined || result.data === null) {
    return { sessionId, memoryScope, effectiveScope: memoryScope, enabled: true }
  }
  return parseMemorySettings(result.data, sessionId)
}

function memoryRequestError(result: { code: number; message: string; data: unknown }, fallback: string, sessionId?: string): Error {
  const data = result.data && typeof result.data === 'object' ? result.data as Record<string, unknown> : undefined
  // Older engines expose this capability refusal only as English prose.
  // Unrelated 409 conflicts and transport failures retain their actual cause.
  if ([409, 40900].includes(result.code) && (data?.reason === MEMORY_DISABLED_REASON ||
    /^Long-term memory is disabled by server configuration(?:;|$)/i.test(result.message))) {
    let settings: MemorySettings | undefined
    if (data?.enabled === false && sessionId) {
      try { settings = parseMemorySettings(data, sessionId) } catch { /* The store re-reads unverified details. */ }
    }
    let preferences: MemoryPreferences | undefined
    if (data?.enabled === false && !sessionId) {
      try { preferences = parseMemoryPreferences(data) } catch { /* Keep the last confirmed preferences with disabled capability. */ }
    }
    return new MemoryDisabledError(settings, preferences)
  }
  return new Error(result.message || fallback)
}

export function parseMemoryPreferences(data: unknown): MemoryPreferences {
  if (!data || typeof data !== 'object') throw new Error(t('core.memory.invalidDefaults'))
  const value = data as Record<string, unknown>
  if (typeof value.globalEnabled !== 'boolean' || typeof value.sessionDefaultEnabled !== 'boolean' || typeof value.enabled !== 'boolean') {
    throw new Error(t('core.memory.unsupportedToggle'))
  }
  const mode = parseMemoryMode(value.mode)
  const memoryPolicyVersion = typeof value.memoryPolicyVersion === 'number' && Number.isInteger(value.memoryPolicyVersion)
    ? value.memoryPolicyVersion
    : undefined
  return {
    globalEnabled: value.globalEnabled,
    sessionDefaultEnabled: value.sessionDefaultEnabled,
    enabled: value.enabled,
    ...(mode !== undefined ? { mode } : {}),
    ...(memoryPolicyVersion !== undefined ? { memoryPolicyVersion } : {})
  }
}

export async function getMemoryPreferences(): Promise<MemoryPreferences> {
  const source = getEngineSource()
  const result = await request({ method: 'GET', path: '/memory/preferences' })
  assertEngineSource(source)
  if (!result.ok) throw memoryRequestError(result, t('core.memory.readDefaultsFailed'))
  return parseMemoryPreferences(result.data)
}

export async function setMemoryPreferences(patch: MemoryPreferencesPatch, options?: { v1?: boolean }): Promise<MemoryPreferences> {
  const keys = Object.keys(patch)
  const useV1 = options?.v1 === true || patch.mode !== undefined
  if (!keys.length || keys.some(key => key !== 'globalEnabled' && key !== 'sessionDefaultEnabled' && (!useV1 || key !== 'mode')) ||
    (patch.globalEnabled !== undefined && typeof patch.globalEnabled !== 'boolean') ||
    (patch.sessionDefaultEnabled !== undefined && typeof patch.sessionDefaultEnabled !== 'boolean') ||
    (patch.mode !== undefined && patch.mode !== 'off' && patch.mode !== 'explicit' && patch.mode !== 'auto')) {
    throw new Error(t('core.memory.invalidDefaultsInput'))
  }
  const source = getEngineSource()
  const result = await request({
    method: 'PUT',
    path: '/memory/preferences',
    body: useV1 ? { ...patch, memoryPolicyVersion: MEMORY_POLICY_VERSION } : patch
  })
  assertEngineSource(source)
  if (!result.ok) throw memoryRequestError(result, t('core.memory.saveDefaultsFailed'))
  return parseMemoryPreferences(result.data)
}

export async function setSessionMemoryEnabled(
  sessionId: string,
  sessionEnabled: boolean | null,
  options?: { v1?: boolean }
): Promise<MemorySettings> {
  if (!sessionId) throw new Error(t('core.memory.missingSessionToggle'))
  if (sessionEnabled !== null && typeof sessionEnabled !== 'boolean') throw new Error(t('core.memory.invalidBoolOrNull'))
  const useV1 = options?.v1 === true
  const source = getEngineSource()
  const result = await request({
    method: 'PUT',
    path: '/memory/settings',
    body: useV1 ? { sessionId, sessionEnabled, memoryPolicyVersion: MEMORY_POLICY_VERSION } : { sessionId, sessionEnabled }
  })
  assertEngineSource(source)
  if (!result.ok) throw memoryRequestError(result, t('core.memory.toggleFailed'), sessionId)
  return parseMemorySettings(result.data, sessionId)
}
