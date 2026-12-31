import { readyMemoryDb } from './db.js'
import type { ToolProfile } from '../../tools/tool-profile.js'
import type { MemoryPolicyMode, MemoryScope } from './types.js'

/** Compatibility representation. New callers use effectiveScopes for the two independent switches. */
export type MemoryMode = 'off' | 'global' | 'session'

export interface MemoryPreferences {
  mode: MemoryPolicyMode
  globalEnabled: boolean
  sessionDefaultEnabled: boolean
  /** Server capability, independent of the saved preferences. */
  enabled: boolean
}

export interface SessionMemorySettings extends MemoryPreferences {
  memoryScope: MemoryMode
  effectiveScope: MemoryMode
  sessionOverride: boolean | null
  sessionEnabled: boolean
  effectiveScopes: MemoryScope[]
}

export function isMemoryMode(value: unknown): value is MemoryMode {
  return value === 'off' || value === 'global' || value === 'session'
}

export function defaultMemoryMode(_profile?: ToolProfile): MemoryMode {
  return 'off'
}

function requireSession(sessionId: string): void {
  if (!sessionId?.trim()) throw new Error('sessionId is required for memory settings')
}

function policyMode(value: unknown): MemoryPolicyMode {
  if (value == null) return null
  return value === 'auto' || value === 'explicit' ? value : 'off'
}

/** Brand-new and unconfigured tenants default to explicit-only (zero auto extraction,
 * explicit user-confirmed remember/forget ready out of the box). Upgraded tenants that
 * already enabled automatic switches keep legacy null compatibility until they pick a mode. */
function resolveDefaultPolicyMode(
  stored: unknown,
  flags: { globalEnabled: boolean; sessionDefaultEnabled: boolean; sessionOverride?: boolean | null },
): MemoryPolicyMode {
  if (stored != null) return policyMode(stored)
  if (flags.globalEnabled || flags.sessionDefaultEnabled || flags.sessionOverride === true) return null
  return 'explicit'
}

async function database() {
  const db = await readyMemoryDb()
  if (!db) throw new Error('记忆库暂不可用，请检查引擎日志并重启后重试。')
  return db
}

export async function getMemoryPreferences(tenantId: string): Promise<MemoryPreferences> {
  const db = await database()
  const result = await db.execute({ sql: 'SELECT mode, global_enabled, session_default_enabled FROM memory_preferences WHERE tenant_id = ?', args: [tenantId] })
  const row = result.rows[0]
  const globalEnabled = Number(row?.global_enabled ?? 0) === 1
  const sessionDefaultEnabled = Number(row?.session_default_enabled ?? 0) === 1
  return {
    mode: resolveDefaultPolicyMode(row?.mode, { globalEnabled, sessionDefaultEnabled }),
    globalEnabled,
    sessionDefaultEnabled,
    enabled: process.env.ENABLE_LONG_TERM_MEMORY !== 'false',
  }
}

export async function setMemoryPreferences(tenantId: string, patch: Partial<Pick<MemoryPreferences, 'globalEnabled' | 'sessionDefaultEnabled'>>): Promise<MemoryPreferences> {
  if (Object.keys(patch).length === 0 || Object.keys(patch).some(key => key !== 'globalEnabled' && key !== 'sessionDefaultEnabled') ||
    (patch.globalEnabled !== undefined && typeof patch.globalEnabled !== 'boolean') ||
    (patch.sessionDefaultEnabled !== undefined && typeof patch.sessionDefaultEnabled !== 'boolean')) {
    throw new Error('记忆默认设置必须包含有效的布尔值')
  }
  const db = await database()
  const global = patch.globalEnabled === undefined ? null : Number(patch.globalEnabled)
  const session = patch.sessionDefaultEnabled === undefined ? null : Number(patch.sessionDefaultEnabled)
  // Patch in SQL so independent settings windows cannot lose each other's update.
  const result = await db.execute({
    sql: `INSERT INTO memory_preferences (tenant_id, global_enabled, session_default_enabled, updated_at)
          VALUES (?, coalesce(?, 0), coalesce(?, 0), unixepoch())
          ON CONFLICT(tenant_id) DO UPDATE SET
            global_enabled = coalesce(?, memory_preferences.global_enabled),
            session_default_enabled = coalesce(?, memory_preferences.session_default_enabled), updated_at = unixepoch()
          WHERE memory_preferences.mode IS NULL`,
    args: [tenantId, global, session, global, session],
  })
  if (!result.rowsAffected) throw new MemoryPolicyUpgradeRequired()
  return getMemoryPreferences(tenantId)
}

export class MemoryPolicyValidationError extends Error {
  readonly statusCode = 400
  constructor(message: string) { super(message) }
}

export class MemoryPolicyModeConflict extends Error {
  readonly statusCode = 409
  readonly reason = 'MEMORY_MODE_NOT_AUTO'
  constructor() { super('仅自动记忆模式支持调整本会话自动记忆覆盖，请先切换到自动记忆模式。') }
}

export type MemoryPolicyPreferencesPatch = {
  mode?: Exclude<MemoryPolicyMode, null>
  globalEnabled?: boolean
  sessionDefaultEnabled?: boolean
}

/** Atomic v1 preference update: switching to off/explicit pauses automatic scopes without erasing them. */
export async function setMemoryPolicyPreferences(tenantId: string, patch: MemoryPolicyPreferencesPatch): Promise<MemoryPreferences> {
  const keys = Object.keys(patch)
  if (!keys.length || keys.some(key => key !== 'mode' && key !== 'globalEnabled' && key !== 'sessionDefaultEnabled')) {
    throw new MemoryPolicyValidationError('记忆模式设置包含无效字段')
  }
  if (patch.mode !== undefined && patch.mode !== 'off' && patch.mode !== 'explicit' && patch.mode !== 'auto') {
    throw new MemoryPolicyValidationError('记忆模式必须为 off、explicit 或 auto')
  }
  if ((patch.globalEnabled !== undefined && typeof patch.globalEnabled !== 'boolean') ||
      (patch.sessionDefaultEnabled !== undefined && typeof patch.sessionDefaultEnabled !== 'boolean')) {
    throw new MemoryPolicyValidationError('记忆默认设置必须包含有效的布尔值')
  }
  const db = await database()
  const tx = await db.transaction('write')
  try {
    const existing = (await tx.execute({
      sql: 'SELECT mode, global_enabled, session_default_enabled FROM memory_preferences WHERE tenant_id = ?',
      args: [tenantId],
    })).rows[0]
    const nextMode = patch.mode ?? policyMode(existing?.mode)
    const nextGlobal = patch.globalEnabled ?? (Number(existing?.global_enabled ?? 0) === 1)
    const nextSessionDefault = patch.sessionDefaultEnabled ?? (Number(existing?.session_default_enabled ?? 0) === 1)
    // Never default tenant-wide global sharing on when entering auto mode; require an explicit scope.
    if (patch.mode === 'auto' && !nextGlobal && !nextSessionDefault) {
      throw new MemoryPolicyValidationError('启用自动记忆模式前，请至少开启「全局记忆」或「默认开启会话记忆」。')
    }
    await tx.execute({
      sql: `INSERT INTO memory_preferences (tenant_id, global_enabled, session_default_enabled, mode, updated_at)
            VALUES (?, ?, ?, ?, unixepoch())
            ON CONFLICT(tenant_id) DO UPDATE SET
              global_enabled = excluded.global_enabled,
              session_default_enabled = excluded.session_default_enabled,
              mode = excluded.mode,
              updated_at = unixepoch()`,
      args: [tenantId, Number(nextGlobal), Number(nextSessionDefault), nextMode],
    })
    await tx.commit()
  } catch (error) {
    if (!tx.closed) await tx.rollback()
    throw error
  }
  return getMemoryPreferences(tenantId)
}

/** Resolve defaults and a nullable session override in one indexed DB read. Never touches chat history. */
export async function getSessionMemorySettings(tenantId: string, sessionId: string, _profile?: ToolProfile): Promise<SessionMemorySettings> {
  requireSession(sessionId)
  // Chat, replay and workflow calls resolve this snapshot even when memory is off.
  // A failed optional store must not prevent access to the separate chat history.
  const db = await readyMemoryDb()
  if (!db) return {
    enabled: false, mode: null, globalEnabled: false, sessionDefaultEnabled: false,
    sessionOverride: null, sessionEnabled: false, memoryScope: 'off', effectiveScope: 'off', effectiveScopes: [],
  }
  const result = await db.execute({
    sql: `SELECT p.mode, p.global_enabled, p.session_default_enabled, s.scope,
                 o.session_enabled, o.session_id AS override_session_id
          FROM (SELECT ? AS tenant_id, ? AS session_id) requested
          LEFT JOIN memory_preferences p ON p.tenant_id = requested.tenant_id
          LEFT JOIN memory_session_settings s ON s.tenant_id = requested.tenant_id AND s.session_id = requested.session_id
          LEFT JOIN memory_session_preferences o ON o.tenant_id = requested.tenant_id AND o.session_id = requested.session_id`,
    args: [tenantId, sessionId],
  })
  const row = result.rows[0]
  const globalEnabled = Number(row?.global_enabled ?? 0) === 1
  const sessionDefaultEnabled = Number(row?.session_default_enabled ?? 0) === 1
  const legacy = isMemoryMode(row?.scope) ? row.scope : undefined
  // An old global selection never authorizes tenant-wide sharing. Only the new
  // explicit settings switch can enable it; old off/session choices remain explicit.
  const sessionOverride = row?.override_session_id != null
    ? row.session_enabled == null ? null : Number(row.session_enabled) === 1
    : legacy === 'session' ? true : legacy === 'off' ? false : null
  const sessionEnabled = sessionOverride ?? sessionDefaultEnabled
  const enabled = process.env.ENABLE_LONG_TERM_MEMORY !== 'false'
  const mode = resolveDefaultPolicyMode(row?.mode, { globalEnabled, sessionDefaultEnabled, sessionOverride })
  const effectiveScopes: MemoryScope[] = enabled && (mode === null || mode === 'auto')
    ? [...(globalEnabled ? ['global' as const] : []), ...(sessionEnabled ? ['session' as const] : [])] : []
  const effectiveScope: MemoryMode = effectiveScopes.includes('session') ? 'session' : effectiveScopes.includes('global') ? 'global' : 'off'
  const memoryScope = legacy ?? (sessionEnabled ? 'session' : globalEnabled ? 'global' : 'off')
  return { mode, memoryScope, effectiveScope, enabled, globalEnabled, sessionDefaultEnabled, sessionOverride, sessionEnabled, effectiveScopes }
}

export class MemoryPolicyUpgradeRequired extends Error {
  readonly statusCode = 409
  constructor() { super('当前记忆模式不支持旧版设置写入，请升级客户端后重试。') }
}

// Check inside each statement of the same write batch. A stale client cannot
// alter suspended overrides, even when a mode change races a legacy request.
const legacyOnly = 'NOT EXISTS (SELECT 1 FROM memory_preferences WHERE tenant_id=? AND mode IS NOT NULL)'
const autoOrLegacy = "NOT EXISTS (SELECT 1 FROM memory_preferences WHERE tenant_id=? AND mode IS NOT NULL AND mode <> 'auto')"

export async function setSessionMemoryEnabled(
  tenantId: string,
  sessionId: string,
  sessionEnabled: boolean | null,
  options?: { allowPolicyMode?: boolean },
): Promise<void> {
  requireSession(sessionId)
  if (sessionEnabled !== null && typeof sessionEnabled !== 'boolean') throw new Error('sessionEnabled must be boolean or null')
  if (options?.allowPolicyMode) {
    const current = await getMemoryPreferences(tenantId)
    if (current.mode === 'explicit' || current.mode === 'off') throw new MemoryPolicyModeConflict()
  }
  const db = await database()
  const guard = options?.allowPolicyMode ? autoOrLegacy : legacyOnly
  const [result] = await db.batch([
    { sql: `INSERT INTO memory_session_preferences (tenant_id, session_id, session_enabled, updated_at)
            SELECT ?, ?, ?, unixepoch() WHERE ${guard}
            ON CONFLICT(tenant_id, session_id) DO UPDATE SET session_enabled = excluded.session_enabled, updated_at = unixepoch()`,
      args: [tenantId, sessionId, sessionEnabled === null ? null : Number(sessionEnabled), tenantId] },
    // A new explicit choice/inheritance reset supersedes the legacy selector.
    { sql: `DELETE FROM memory_session_settings WHERE tenant_id = ? AND session_id = ? AND ${guard}`, args: [tenantId, sessionId, tenantId] },
  ], 'write')
  if (!result.rowsAffected) throw options?.allowPolicyMode ? new MemoryPolicyModeConflict() : new MemoryPolicyUpgradeRequired()
}

/** Compatibility only: it never enables the independent global preference. */
export async function setSessionMemoryScope(tenantId: string, sessionId: string, memoryScope: MemoryMode): Promise<void> {
  requireSession(sessionId)
  if (!isMemoryMode(memoryScope)) throw new Error('memoryScope must be off, global or session')
  const db = await database()
  const [result] = await db.batch([
    { sql: `INSERT INTO memory_session_settings (tenant_id, session_id, scope, updated_at)
            SELECT ?, ?, ?, unixepoch() WHERE ${legacyOnly}
            ON CONFLICT(tenant_id, session_id) DO UPDATE SET scope = excluded.scope, updated_at = unixepoch()`, args: [tenantId, sessionId, memoryScope, tenantId] },
    { sql: `INSERT INTO memory_session_preferences (tenant_id, session_id, session_enabled, updated_at)
            SELECT ?, ?, ?, unixepoch() WHERE ${legacyOnly}
            ON CONFLICT(tenant_id, session_id) DO UPDATE SET session_enabled = excluded.session_enabled, updated_at = unixepoch()`,
      args: [tenantId, sessionId, memoryScope === 'global' ? null : Number(memoryScope === 'session'), tenantId] },
  ], 'write')
  if (!result.rowsAffected) throw new MemoryPolicyUpgradeRequired()
}
