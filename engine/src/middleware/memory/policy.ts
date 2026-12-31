import type { AuthContext } from '../../auth/types.js'
import { ALL_MEMORY_ORIGINS, AUTOMATIC_ORIGINS, type MemoryContext, type MemoryNode, type MemoryOrigin, type MemoryPolicyMode, type MemoryReadPolicy, type MemoryScope } from '../../storage/memory/types.js'
import type { MemoryMode, SessionMemorySettings } from '../../storage/memory/settings.js'

export const MEMORY_POLICY_VERSION = 1 as const

/** Inputs from the trusted controller, never from tool arguments. The tenant's
 * mode is not itself an access grant or a confirmation of any operation. */
export interface MemoryAccess {
  tenantId: string
  sessionId: string
  actor: 'trusted-local' | AuthContext
  readableScopes: readonly MemoryScope[]
  sharedGlobalConfirmed?: boolean
  /** Supplied only for an interactive root with the corresponding tools allowed. */
  confirmation?: { memoryPolicyVersion: 1; writableScopes: readonly MemoryScope[]; remember: boolean; forget: boolean }
}

export interface ResolvedMemoryPolicy {
  enabled: boolean
  mode: MemoryPolicyMode
  automaticScopes: MemoryScope[]
  recallPolicy: MemoryReadPolicy[]
  candidateScopes: MemoryScope[]
  canRequestRemember: boolean
  canRequestForget: boolean
}

/** Resolve from one settings snapshot. Never fall back to the legacy selector
 * when the authoritative automatic scope list is empty. */
export function resolveMemoryPolicy(
  settings: Pick<SessionMemorySettings, 'enabled' | 'mode' | 'effectiveScopes'>,
  access?: MemoryAccess,
): ResolvedMemoryPolicy {
  const { mode } = settings
  const enabled = settings.enabled && process.env.ENABLE_LONG_TERM_MEMORY !== 'false'
  const policy: ResolvedMemoryPolicy = {
    enabled, mode, automaticScopes: [], recallPolicy: [], candidateScopes: [],
    canRequestRemember: false, canRequestForget: false,
  }
  if (!enabled || (mode !== null && mode !== 'explicit' && mode !== 'auto') ||
      !access?.tenantId?.trim() || !access.sessionId?.trim() || !access.readableScopes?.length) return policy
  const { actor, confirmation } = access
  if (actor !== 'trusted-local' && (!actor || actor.method === 'none' || !actor.userId?.trim() || actor.tenantId !== access.tenantId ||
    (actor.method === 'jwt' && actor.tenantId === 'default' && !actor.jwtDeclaresDefaultTenant))) return policy
  const admin = actor === 'trusted-local' || actor.roles?.some(role => role === 'admin' || role === 'tenant-admin')
  const canConfirm = confirmation?.memoryPolicyVersion === 1 && (confirmation.remember === true || confirmation.forget === true)
  for (const scope of ['session', 'global'] as const) {
    if (!access.readableScopes.includes(scope)) continue
    if (scope === 'global' && actor !== 'trusted-local' && !access.sharedGlobalConfirmed) continue
    const automatic = mode !== 'explicit' && settings.effectiveScopes.includes(scope)
    if (automatic) policy.automaticScopes.push(scope)
    if (mode === null) {
      if (automatic) policy.recallPolicy.push({ scope, origins: AUTOMATIC_ORIGINS })
      continue
    }
    policy.recallPolicy.push({ scope, origins: automatic ? ALL_MEMORY_ORIGINS : ['explicit'] })
    if (canConfirm && confirmation.writableScopes?.includes(scope) && (scope === 'session' || admin)) {
      policy.candidateScopes.push(scope)
    }
  }
  policy.canRequestRemember = policy.candidateScopes.length > 0 && confirmation?.remember === true
  policy.canRequestForget = policy.candidateScopes.length > 0 && confirmation?.forget === true
  return policy
}

export function resolveRequestMemoryPolicy(
  settings: Pick<SessionMemorySettings, 'enabled' | 'mode' | 'effectiveScopes' | 'globalEnabled'>,
  input: {
    tenantId: string
    sessionId: string
    auth?: AuthContext
    authEnabled?: boolean
    desktopOwned?: boolean
    confirmation?: MemoryAccess['confirmation']
  },
): ResolvedMemoryPolicy {
  const enabled = settings.enabled && process.env.ENABLE_LONG_TERM_MEMORY !== 'false'
  const closed: ResolvedMemoryPolicy = {
    enabled, mode: settings.mode, automaticScopes: [], recallPolicy: [], candidateScopes: [],
    canRequestRemember: false, canRequestForget: false,
  }
  if (!enabled || !input.tenantId?.trim() || !input.sessionId?.trim()) return closed
  if (settings.mode === null) {
    const automaticScopes = (['session', 'global'] as const).filter(scope => settings.effectiveScopes.includes(scope))
    return {
      ...closed,
      automaticScopes,
      recallPolicy: automaticScopes.map(scope => ({ scope, origins: AUTOMATIC_ORIGINS })),
    }
  }
  const auth = input.auth
  const authRequired = input.authEnabled ?? (process.env.AUTH_ENABLED !== 'false')
  const actor: MemoryAccess['actor'] | undefined = auth && auth.method && auth.method !== 'none'
    ? auth
    : (!authRequired || input.desktopOwned === true) ? 'trusted-local' : undefined
  if (!actor) return closed
  return resolveMemoryPolicy(settings, {
    tenantId: input.tenantId,
    sessionId: input.sessionId,
    actor,
    readableScopes: ['session', 'global'],
    sharedGlobalConfirmed: actor === 'trusted-local' || settings.globalEnabled === true,
    ...(input.confirmation ? { confirmation: input.confirmation } : {}),
  })
}

export interface MemoryPolicy {
  /** Server-resolved scopes are authoritative, including an explicit empty list. */
  memoryScopes?: readonly MemoryScope[]
  /** Compatibility for internal callers predating independent preferences. */
  memoryScope?: MemoryMode
  toolProfile?: string
}

export function effectiveMemoryScopes(policy: MemoryPolicy): MemoryScope[] {
  if (process.env.ENABLE_LONG_TERM_MEMORY === 'false') return []
  if (policy.memoryScopes !== undefined) {
    return (['session', 'global'] as const).filter(scope => policy.memoryScopes!.includes(scope))
  }
  if (policy.memoryScope === 'off') return []
  if (policy.memoryScope === 'global' || policy.memoryScope === 'session') return [policy.memoryScope]
  // An omitted policy never grants memory access. Production requests resolve
  // stored preferences explicitly; internal callers must also opt in.
  return []
}

export function memoryContexts(policy: MemoryPolicy & { tenantId: string; sessionId?: string }): MemoryContext[] {
  return effectiveMemoryScopes(policy).filter(scope => scope !== 'session' || !!policy.sessionId)
    .map(scope => ({ tenantId: policy.tenantId, scope, sessionId: scope === 'session' ? policy.sessionId! : '', origins: AUTOMATIC_ORIGINS }))
}

function canonicalOrigins(origins: readonly MemoryOrigin[]): readonly MemoryOrigin[] {
  const unique = new Set(origins)
  if (unique.size === ALL_MEMORY_ORIGINS.length) return ALL_MEMORY_ORIGINS
  if (unique.size === AUTOMATIC_ORIGINS.length && AUTOMATIC_ORIGINS.every(origin => unique.has(origin))) return AUTOMATIC_ORIGINS
  return ALL_MEMORY_ORIGINS.filter(origin => unique.has(origin))
}

export function memoryRecallContexts(
  policy: MemoryPolicy & { tenantId: string; sessionId?: string; recallPolicy?: readonly MemoryReadPolicy[] },
): MemoryContext[] {
  if (process.env.ENABLE_LONG_TERM_MEMORY === 'false') return []
  if (policy.recallPolicy === undefined) return memoryContexts(policy)
  const merged = new Map<MemoryScope, Set<MemoryOrigin>>()
  for (const rule of policy.recallPolicy) {
    if ((rule.scope !== 'session' && rule.scope !== 'global') || (rule.scope === 'session' && !policy.sessionId)) continue
    if (!rule.origins.length) continue
    let set = merged.get(rule.scope)
    if (!set) { set = new Set(); merged.set(rule.scope, set) }
    for (const origin of rule.origins) {
      if (ALL_MEMORY_ORIGINS.includes(origin)) set.add(origin)
    }
  }
  const contexts: MemoryContext[] = []
  for (const scope of ['session', 'global'] as const) {
    const origins = merged.get(scope)
    if (!origins?.size) continue
    contexts.push({
      tenantId: policy.tenantId,
      scope,
      sessionId: scope === 'session' ? policy.sessionId! : '',
      origins: canonicalOrigins([...origins]),
    })
  }
  return contexts
}

export function isExplicitOnlyRecall(contexts: readonly MemoryContext[]): boolean {
  return contexts.length > 0 && contexts.every(ctx => ctx.origins?.length === 1 && ctx.origins[0] === 'explicit')
}

export function memoryWriteScope(policy: MemoryPolicy): MemoryScope | undefined {
  // Reading both must never promote private conversation content into global memory.
  return effectiveMemoryScopes(policy)[0]
}

export function deduplicateMemories<T extends Pick<MemoryNode, 'id' | 'type' | 'summary'>>(nodes: readonly T[]): T[] {
  const seen = new Set<string>()
  return nodes.filter(node => {
    const key = node.type + ':' + node.summary.trim().replace(/\s+/g, ' ').toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
