/** Tenant defaults, nullable session overrides, legacy privacy, capability refusals and persistence. */
import Fastify, { type FastifyInstance } from 'fastify'
import { SignJWT } from 'jose'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { memoryRoutes } from '../memory.js'
import { authMiddlewareHook, configureRequestAuthentication } from '../../middleware.js'
import { closeMemoryDb, getMemoryDb, initMemoryDb } from '../../../../storage/memory/db.js'
import { MEMORY_SCHEMA } from '../../../../storage/memory/schema.js'
import { getMemoryPreferences, getSessionMemorySettings, setMemoryPreferences, setSessionMemoryEnabled, setSessionMemoryScope } from '../../../../storage/memory/settings.js'

let app: FastifyInstance
const secret = 'memory-preferences-route-fixture-secret'
const tokens: Record<string, string> = {}
async function token(tenantId: string, roles: string[]) {
  return new SignJWT({ tenantId, roles }).setProtectedHeader({ alg: 'HS256' }).setSubject(`${tenantId}-user`)
    .setExpirationTime('10m').sign(new TextEncoder().encode(secret))
}
const headers = (who = 'a') => ({ authorization: `Bearer ${tokens[who]}` })
const prefs = (who = 'a') => app.inject({ url: '/memory/preferences', headers: headers(who) })
const changePrefs = (payload: object, who = 'a') => app.inject({ method: 'PUT', url: '/memory/preferences', headers: headers(who), payload })
const settings = (sessionId = 'session', who = 'a') => app.inject({ url: `/memory/settings?sessionId=${sessionId}`, headers: headers(who) })
const changeSession = (sessionEnabled: unknown, sessionId = 'session', who = 'a') => app.inject({ method: 'PUT', url: '/memory/settings', headers: headers(who), payload: { sessionId, sessionEnabled } })

beforeAll(async () => {
  vi.stubEnv('AUTH_ENABLED', 'true'); vi.stubEnv('JWT_SECRET', secret); vi.stubEnv('AETHER_INSTANCE_TOKEN', undefined)
  tokens.a = await token('tenant-a', ['tenant-admin']); tokens.b = await token('tenant-b', ['tenant-admin'])
  tokens.viewer = await token('tenant-a', []); tokens.admin = await token('tenant-a', ['admin'])
  configureRequestAuthentication()
  await initMemoryDb(MEMORY_SCHEMA)
  app = Fastify(); app.addHook('onRequest', authMiddlewareHook); await app.register(memoryRoutes)
})
afterEach(async () => {
  vi.stubEnv('ENABLE_LONG_TERM_MEMORY', undefined)
  await getMemoryDb().batch(['DELETE FROM memory_preferences', 'DELETE FROM memory_session_preferences', 'DELETE FROM memory_session_settings'], 'write')
})
afterAll(async () => { await app?.close(); await closeMemoryDb(); vi.unstubAllEnvs() })

describe('independent memory defaults and session inheritance', () => {
  it('defaults to explicit-only with both automatic switches off while keeping manual enable available for Work and Code', async () => {
    expect((await prefs()).json().data).toEqual({ globalEnabled: false, sessionDefaultEnabled: false, enabled: true, mode: 'explicit', memoryPolicyVersion: 1 })
    for (const profile of ['general', 'code']) {
      const response = await app.inject({ url: `/memory/settings?sessionId=${profile}`, headers: { ...headers(), 'x-aether-tool-profile': profile } })
      expect(response.json().data).toMatchObject({ mode: 'explicit', sessionOverride: null, sessionEnabled: false, globalEnabled: false,
        sessionDefaultEnabled: false, effectiveScopes: [], effectiveScope: 'off', memoryScope: 'off' })
    }
  })
  it('can enable global and session memory together without an exclusive scope selector', async () => {
    expect((await changePrefs({ globalEnabled: true, sessionDefaultEnabled: true })).statusCode).toBe(200)
    expect((await settings()).json().data).toMatchObject({ globalEnabled: true, sessionEnabled: true, effectiveScopes: ['global', 'session'] })
    await changeSession(false)
    expect((await settings()).json().data).toMatchObject({ globalEnabled: true, sessionOverride: false, sessionEnabled: false, effectiveScopes: ['global'] })
  })
  it('does not opt into the other switch when saving only one preference', async () => {
    expect((await changePrefs({ globalEnabled: true })).json().data).toMatchObject({ globalEnabled: true, sessionDefaultEnabled: false })
    expect((await settings()).json().data.effectiveScopes).toEqual(['global'])
    await setMemoryPreferences('tenant-b', { sessionDefaultEnabled: true })
    expect(await getMemoryPreferences('tenant-b')).toMatchObject({ globalEnabled: false, sessionDefaultEnabled: true })
  })
  it('SQL defaults are closed without rewriting explicit preferences', async () => {
    await getMemoryDb().execute({ sql: 'INSERT INTO memory_preferences(tenant_id) VALUES (?)', args: ['tenant-a'] })
    await getMemoryDb().execute({ sql: 'INSERT INTO memory_session_settings(tenant_id,session_id) VALUES (?,?)', args: ['tenant-a', 'schema-default'] })
    expect(await getMemoryPreferences('tenant-a')).toMatchObject({ globalEnabled: false, sessionDefaultEnabled: false })
    expect(await getSessionMemorySettings('tenant-a', 'schema-default')).toMatchObject({ memoryScope: 'off', effectiveScopes: [] })
    await setMemoryPreferences('tenant-a', { globalEnabled: true, sessionDefaultEnabled: true })
    await closeMemoryDb()
    expect(await getMemoryPreferences('tenant-a')).toMatchObject({ globalEnabled: true, sessionDefaultEnabled: true })
    expect(await getSessionMemorySettings('tenant-a', 'new-after-reopen')).toMatchObject({ effectiveScopes: ['global', 'session'] })
  })
  it('restoring both defaults and session inheritance closes memory without deleting stored nodes', async () => {
    await changePrefs({ globalEnabled: true, sessionDefaultEnabled: true }); await changeSession(true)
    const created = await app.inject({ method: 'POST', url: '/memory/nodes', headers: headers(), payload: { summary: 'Preserve user-authored memory', scope: 'session', sessionId: 'session' } })
    expect(created.statusCode).toBe(201)
    await changePrefs({ globalEnabled: false, sessionDefaultEnabled: false }); await changeSession(null)
    expect((await settings()).json().data).toMatchObject({ globalEnabled: false, sessionDefaultEnabled: false, sessionOverride: null, effectiveScopes: [] })
    const stored = await app.inject({ url: `/memory/nodes/${created.json().data.id}?scope=session&sessionId=session`, headers: headers() })
    expect(stored.statusCode).toBe(200); expect(stored.json().data.summary).toBe('Preserve user-authored memory')
  })
  it('applies changed defaults to inherited sessions and lets explicit choices override them', async () => {
    await changeSession(true, 'explicit-on'); await changeSession(false, 'explicit-off')
    await changePrefs({ sessionDefaultEnabled: false })
    expect((await settings('inherited')).json().data).toMatchObject({ sessionOverride: null, sessionEnabled: false, effectiveScopes: [] })
    expect((await settings('explicit-on')).json().data).toMatchObject({ sessionOverride: true, sessionEnabled: true, effectiveScopes: ['session'] })
    await changePrefs({ sessionDefaultEnabled: true })
    expect((await settings('explicit-off')).json().data).toMatchObject({ sessionOverride: false, sessionEnabled: false, effectiveScopes: [] })
  })
  it('resets a session to inheritance with null and follows future changes', async () => {
    await changeSession(true)
    expect((await changeSession(null)).json().data).toMatchObject({ sessionOverride: null, sessionEnabled: false, effectiveScopes: [] })
    await changePrefs({ sessionDefaultEnabled: false })
    expect((await settings()).json().data).toMatchObject({ sessionOverride: null, sessionEnabled: false })
    await changePrefs({ sessionDefaultEnabled: true })
    expect((await settings()).json().data).toMatchObject({ sessionOverride: null, sessionEnabled: true })
  })
  it('keeps tenant defaults and equal-named session overrides isolated', async () => {
    await changePrefs({ globalEnabled: true, sessionDefaultEnabled: false })
    await changeSession(true)
    expect((await prefs('b')).json().data).toMatchObject({ globalEnabled: false, sessionDefaultEnabled: false })
    expect((await settings('session', 'b')).json().data).toMatchObject({ sessionOverride: null, globalEnabled: false, effectiveScopes: [] })
    expect((await settings()).json().data).toMatchObject({ sessionOverride: true, globalEnabled: true, effectiveScopes: ['global', 'session'] })
  })
  it('requires a tenant or instance administrator to edit defaults', async () => {
    const denied = await changePrefs({ globalEnabled: true }, 'viewer')
    expect(denied.json().code).toBe(41015)
    expect((await prefs()).json().data.globalEnabled).toBe(false)
    expect((await changePrefs({ globalEnabled: true }, 'admin')).json().data.globalEnabled).toBe(true)
  })
  it('does not lose independent settings updates arriving together', async () => {
    await Promise.all([setMemoryPreferences('tenant-a', { globalEnabled: true }), setMemoryPreferences('tenant-a', { sessionDefaultEnabled: false })])
    expect(await getMemoryPreferences('tenant-a')).toMatchObject({ globalEnabled: true, sessionDefaultEnabled: false })
  })
  it('persists defaults and explicit/inherited choices across reopening the memory database', async () => {
    await changePrefs({ globalEnabled: true, sessionDefaultEnabled: false }); await changeSession(true, 'explicit'); await changeSession(null, 'inherit')
    await closeMemoryDb()
    expect((await prefs()).json().data).toMatchObject({ globalEnabled: true, sessionDefaultEnabled: false })
    expect((await settings('explicit')).json().data).toMatchObject({ sessionOverride: true, effectiveScopes: ['global', 'session'] })
    expect((await settings('inherit')).json().data).toMatchObject({ sessionOverride: null, effectiveScopes: ['global'] })
  })
  it.each(['global', 'session', 'off'] as const)('reads legacy %s choices without silently enabling tenant-global memory', async scope => {
    await getMemoryDb().execute({ sql: 'INSERT INTO memory_session_settings(tenant_id, session_id, scope) VALUES(?,?,?)', args: ['tenant-a', 'legacy', scope] })
    const result = await getSessionMemorySettings('tenant-a', 'legacy')
    expect(result.memoryScope).toBe(scope)
    expect(result.globalEnabled).toBe(false)
    expect(result.sessionOverride).toBe(scope === 'global' ? null : scope === 'session')
    expect(result.effectiveScopes).toEqual(scope === 'session' ? ['session'] : [])
    await setSessionMemoryEnabled('tenant-a', 'legacy', null)
    expect((await getSessionMemorySettings('tenant-a', 'legacy')).sessionOverride).toBe(null)
  })
  it('keeps the old setter as compatibility only and does not enable global sharing', async () => {
    await setSessionMemoryScope('tenant-a', 'legacy-api', 'global')
    expect(await getSessionMemorySettings('tenant-a', 'legacy-api')).toMatchObject({ memoryScope: 'global', globalEnabled: false, sessionOverride: null, effectiveScopes: [] })
  })
})

describe('disabled server capability retains preferences and reports actionable Chinese refusals', () => {
  it('reports known disabled capability while retaining both enabled preferences', async () => {
    await changePrefs({ globalEnabled: true, sessionDefaultEnabled: true }); await changeSession(true)
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    expect((await prefs()).json().data).toMatchObject({ globalEnabled: true, sessionDefaultEnabled: true, enabled: false })
    expect((await settings()).json().data).toMatchObject({ sessionOverride: true, sessionEnabled: true, globalEnabled: true, enabled: false, effectiveScopes: [], effectiveScope: 'off' })
  })
  it('rejects global enable without mutating preferences and exposes a stable reason', async () => {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    const response = await changePrefs({ globalEnabled: true })
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ code: 40900, message: '服务端已关闭长期记忆，请在服务端启用后重试。', data: { reason: 'MEMORY_DISABLED_BY_SERVER', globalEnabled: false, enabled: false } })
    expect((await prefs()).json().data.globalEnabled).toBe(false)
  })
  it('rejects session enable, preserves the explicit disabled choice, and allows inherit/close', async () => {
    await changeSession(false)
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    const rejected = await changeSession(true)
    expect(rejected.statusCode).toBe(409)
    expect(rejected.json()).toMatchObject({ data: { reason: 'MEMORY_DISABLED_BY_SERVER', sessionId: 'session', sessionOverride: false, sessionEnabled: false, effectiveScopes: [] } })
    expect((await settings()).json().data.sessionOverride).toBe(false)
    expect((await changeSession(null)).json().data).toMatchObject({ sessionOverride: null, sessionEnabled: false, effectiveScopes: [] })
    expect((await changeSession(false)).json().data).toMatchObject({ sessionOverride: false, effectiveScopes: [] })
  })
  it('allows disabling global and changing future-session defaults while the capability is disabled', async () => {
    await changePrefs({ globalEnabled: true })
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    expect((await changePrefs({ globalEnabled: false, sessionDefaultEnabled: false })).json().data).toMatchObject({ globalEnabled: false, sessionDefaultEnabled: false, enabled: false })
    expect((await changePrefs({ sessionDefaultEnabled: true })).json().data.sessionDefaultEnabled).toBe(true)
    expect(process.env.ENABLE_LONG_TERM_MEMORY).toBe('false')
  })
  it('retains legacy refusal status and does not overwrite a saved legacy scope', async () => {
    await setSessionMemoryScope('tenant-a', 'old', 'session')
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    const response = await app.inject({ method: 'PUT', url: '/memory/settings', headers: headers(), payload: { sessionId: 'old', memoryScope: 'global' } })
    expect(response.statusCode).toBe(409)
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', undefined)
    expect((await settings('old')).json().data).toMatchObject({ memoryScope: 'session', sessionOverride: true, effectiveScopes: ['session'] })
  })
})

describe('legacy memory protocol with internal policy fields', () => {
  it.each(['off', 'explicit', 'auto'] as const)('does not reset saved overrides or grant new controls for %s', async mode => {
    await changePrefs({ globalEnabled: true, sessionDefaultEnabled: false })
    await setSessionMemoryScope('tenant-a', 'session', 'session')
    await getMemoryDb().execute({ sql: 'UPDATE memory_preferences SET mode=? WHERE tenant_id=?', args: [mode, 'tenant-a'] })
    const snapshot = await getSessionMemorySettings('tenant-a', 'session')
    expect(snapshot).toMatchObject({ mode, sessionOverride: true, globalEnabled: true, sessionDefaultEnabled: false,
      effectiveScopes: mode === 'auto' ? ['global', 'session'] : [] })
    expect((await prefs()).json().data).toEqual({ globalEnabled: true, sessionDefaultEnabled: false, enabled: true, mode, memoryPolicyVersion: 1 })
    const old = (await settings()).json().data
    expect(old).toMatchObject({ mode, memoryPolicyVersion: 1, effectiveScopes: snapshot.effectiveScopes })
    expect((await changePrefs({ globalEnabled: false })).statusCode).toBe(409)
    expect((await changeSession(null)).statusCode).toBe(409)
    expect((await app.inject({ method: 'PUT', url: '/memory/settings', headers: headers(), payload: { sessionId: 'session', memoryScope: 'off' } })).statusCode).toBe(409)
    expect((await changePrefs({ mode: 'auto' })).statusCode).toBe(400)
    expect(await getSessionMemorySettings('tenant-a', 'session')).toEqual(snapshot)
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    expect(await getSessionMemorySettings('tenant-a', 'session')).toMatchObject({ mode, enabled: false, effectiveScopes: [], sessionOverride: true })
  })

  it('never accepts origin or version from legacy HTTP clients or exposes them in old responses', async () => {
    const create = await app.inject({ method: 'POST', url: '/memory/nodes', headers: headers(), payload: { summary: 'legacy', origin: 'explicit', revision: 83 } })
    expect(create.statusCode).toBe(201)
    const node = create.json().data
    expect(node).not.toHaveProperty('origin')
    expect(node).not.toHaveProperty('revision')
    const edited = await app.inject({ method: 'PUT', url: `/memory/${node.id}`, headers: headers(), payload: { summary: 'edited', origin: 'explicit', revision: 90 } })
    expect(edited.statusCode).toBe(200)
    expect(edited.json().data).not.toHaveProperty('revision')
    const db = getMemoryDb()
    expect((await db.execute({ sql: 'SELECT origin,revision FROM memory_nodes WHERE id=?', args: [node.id] })).rows)
      .toEqual([{ origin: 'legacy', revision: 2 }])
    await db.execute({ sql: "UPDATE memory_nodes SET origin='explicit' WHERE id=?", args: [node.id] })
    expect((await app.inject({ url: `/memory/nodes/${node.id}`, headers: headers() })).statusCode).toBe(404)
    expect((await app.inject({ method: 'DELETE', url: `/memory/${node.id}`, headers: headers() })).statusCode).toBe(404)
    expect((await db.execute({ sql: 'SELECT summary FROM memory_nodes WHERE id=?', args: [node.id] })).rows[0].summary).toBe('edited')
  })
})

describe('memory settings input validation', () => {
  it.each([{}, { globalEnabled: 'true' }, { sessionDefaultEnabled: 0 }, { globalEnabled: null }, { tenantId: 'tenant-b', globalEnabled: true }, []])('rejects malformed or identity-confusing preference patches %j', async payload => {
    expect((await changePrefs(payload)).statusCode).toBe(400)
    expect((await prefs()).json().data.globalEnabled).toBe(false)
  })
  it.each(['true', 1, {}, []])('rejects malformed session overrides %j', async value => {
    expect((await changeSession(value)).statusCode).toBe(400)
    expect((await settings()).json().data.sessionOverride).toBe(null)
  })
  it('rejects conflicting legacy and independent fields', async () => {
    const response = await app.inject({ method: 'PUT', url: '/memory/settings', headers: headers(), payload: { sessionId: 'session', sessionEnabled: false, memoryScope: 'global' } })
    expect(response.statusCode).toBe(400)
  })
})

describe('v1 memory policy and management API (stage 03)', () => {
  const v1Headers = (who = 'a') => ({ ...headers(who), 'x-aether-memory-policy-version': '1' })

  afterEach(async () => {
    await getMemoryDb().batch(['DELETE FROM memory_nodes', 'DELETE FROM memory_edges'], 'write')
  })

  it('transitions modes atomically, pauses automatic scopes without erasing them, and requires an explicit scope for auto', async () => {
    // Default mode is explicit: v1 session override is rejected until auto mode is chosen, and entering auto requires an explicit scope.
    expect((await app.inject({ method: 'PUT', url: '/memory/settings', headers: v1Headers(), payload: { sessionId: 's1', sessionEnabled: true } })).statusCode).toBe(409)
    expect((await app.inject({ method: 'PUT', url: '/memory/preferences', headers: v1Headers(), payload: { mode: 'auto' } })).statusCode).toBe(400)
    expect((await prefs()).json().data).toMatchObject({ mode: 'explicit', globalEnabled: false, sessionDefaultEnabled: false })

    // Enter auto with session default enabled, then set a per-session override.
    const entered = await app.inject({ method: 'PUT', url: '/memory/preferences', headers: v1Headers(), payload: { mode: 'auto', sessionDefaultEnabled: true } })
    expect(entered.statusCode).toBe(200)
    expect(entered.json().data).toMatchObject({ mode: 'auto', globalEnabled: false, sessionDefaultEnabled: true, memoryPolicyVersion: 1 })
    const override = await app.inject({ method: 'PUT', url: '/memory/settings', headers: v1Headers(), payload: { sessionId: 's1', sessionEnabled: false } })
    expect(override.statusCode).toBe(200)
    expect(override.json().data).toMatchObject({ mode: 'auto', sessionOverride: false, effectiveScopes: [] })

    // Switch to explicit / off: preserves saved automatic preferences & overrides; rejects session toggle without flipping mode.
    for (const pausedMode of ['explicit', 'off'] as const) {
      const switched = await app.inject({ method: 'PUT', url: '/memory/preferences', headers: v1Headers(), payload: { mode: pausedMode } })
      expect(switched.statusCode).toBe(200)
      expect(switched.json().data).toMatchObject({ mode: pausedMode, globalEnabled: false, sessionDefaultEnabled: true })
      const rejectedToggle = await app.inject({ method: 'PUT', url: '/memory/settings', headers: v1Headers(), payload: { sessionId: 's1', sessionEnabled: true } })
      expect(rejectedToggle.statusCode).toBe(409)
      expect(rejectedToggle.json().data).toMatchObject({ reason: 'MEMORY_MODE_NOT_AUTO', mode: pausedMode, sessionOverride: false })
    }

    // Re-enter auto: restores the paused automatic scopes and per-session override.
    const resumed = await app.inject({ method: 'PUT', url: '/memory/preferences', headers: v1Headers(), payload: { mode: 'auto' } })
    expect(resumed.statusCode).toBe(200)
    expect((await settings('s1')).json().data).toMatchObject({ mode: 'auto', sessionDefaultEnabled: true, sessionOverride: false, effectiveScopes: [] })
    expect((await settings('s2')).json().data).toMatchObject({ mode: 'auto', sessionDefaultEnabled: true, sessionOverride: null, effectiveScopes: ['session'] })

    // Server hard-disable blocks enabling explicit or auto while allowing off.
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    for (const mode of ['explicit', 'auto'] as const) {
      const blocked = await app.inject({ method: 'PUT', url: '/memory/preferences', headers: v1Headers(), payload: { mode } })
      expect(blocked.statusCode).toBe(409)
      expect(blocked.json().data.reason).toBe('MEMORY_DISABLED_BY_SERVER')
    }
    expect((await app.inject({ method: 'PUT', url: '/memory/preferences', headers: v1Headers(), payload: { mode: 'off' } })).statusCode).toBe(200)
  })

  it('supports v1 origin filtering, explicit creation/promotion, revision conflicts and admin-only global explicit writes', async () => {
    // Raw origin/revision spoofing is rejected on v1 management writes.
    expect((await app.inject({ method: 'POST', url: '/memory/nodes', headers: v1Headers(), payload: { summary: 'spoof', origin: 'explicit' } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'POST', url: '/memory/nodes', headers: v1Headers(), payload: { summary: 'spoof', revision: 9 } })).statusCode).toBe(400)

    // Non-admin viewer cannot create global explicit memories, but can create session explicit memories.
    const deniedGlobal = await app.inject({ method: 'POST', url: '/memory/nodes', headers: v1Headers('viewer'), payload: { summary: 'shared rule', explicit: true, scope: 'global' } })
    expect(deniedGlobal.json().code).toBe(41015)
    const sessionExplicit = await app.inject({ method: 'POST', url: '/memory/nodes', headers: v1Headers('viewer'), payload: { summary: 'session rule', explicit: true, scope: 'session', sessionId: 's1' } })
    expect(sessionExplicit.statusCode).toBe(201)
    expect(sessionExplicit.json().data).toMatchObject({ origin: 'explicit', revision: 1, scope: 'session' })

    // Admin creates global explicit + legacy nodes; v1 list filters by origin, legacy list hides explicit.
    const globalExplicit = await app.inject({ method: 'POST', url: '/memory/nodes', headers: v1Headers('admin'), payload: { summary: 'global rule', explicit: true, scope: 'global' } })
    expect(globalExplicit.statusCode).toBe(201)
    const globalId = globalExplicit.json().data.id as string
    const legacyNode = await app.inject({ method: 'POST', url: '/memory/nodes', headers: v1Headers('admin'), payload: { summary: 'old global', scope: 'global' } })
    expect(legacyNode.statusCode).toBe(201)
    expect(legacyNode.json().data).toMatchObject({ origin: 'legacy', revision: 1 })
    const legacyId = legacyNode.json().data.id as string

    // Legacy client and /memory/remember + /memory/recall stay strictly legacy even with v1 header.
    const legacyList = await app.inject({ url: '/memory/list?scope=global', headers: headers('admin') })
    expect(legacyList.json().data.map((n: any) => n.id)).toEqual([legacyId])
    const rem = await app.inject({ method: 'POST', url: '/memory/remember', headers: v1Headers('admin'), payload: { key: 'k', value: 'v', scope: 'global' } })
    expect(rem.statusCode).toBe(200)
    expect((await getMemoryDb().execute({ sql: 'SELECT origin FROM memory_nodes WHERE id=?', args: [rem.json().data.id] })).rows[0].origin).toBe('legacy')

    // V1 list sees all origins and supports explicit filtering, even when mode is 'off'.
    await app.inject({ method: 'PUT', url: '/memory/preferences', headers: v1Headers('admin'), payload: { mode: 'off' } })
    const explicitOnly = await app.inject({ url: '/memory/list?scope=global&origin=explicit', headers: v1Headers('admin') })
    expect(explicitOnly.json().data.map((n: any) => n.id)).toEqual([globalId])
    expect((await app.inject({ url: '/memory/list?scope=global&origin=invalid', headers: v1Headers('admin') })).statusCode).toBe(400)

    // Promote legacy -> explicit requires expectedRevision and admin role for global.
    expect((await app.inject({ method: 'POST', url: `/memory/nodes/${legacyId}/promote`, headers: v1Headers('viewer'), payload: { scope: 'global', expectedRevision: 1 } })).json().code).toBe(41015)
    expect((await app.inject({ method: 'POST', url: `/memory/nodes/${legacyId}/promote`, headers: v1Headers('admin'), payload: { scope: 'global', expectedRevision: 9 } })).statusCode).toBe(409)
    const promoted = await app.inject({ method: 'POST', url: `/memory/nodes/${legacyId}/promote`, headers: v1Headers('admin'), payload: { scope: 'global', expectedRevision: 1 } })
    expect(promoted.statusCode).toBe(200)
    expect(promoted.json().data).toMatchObject({ id: legacyId, origin: 'explicit', revision: 2 })

    // Generic PUT rejects origin field, enforces expectedRevision, and blocks viewer from editing/deleting global explicit.
    expect((await app.inject({ method: 'PUT', url: `/memory/${globalId}?scope=global`, headers: v1Headers('admin'), payload: { summary: 'x', origin: 'legacy' } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'PUT', url: `/memory/${globalId}?scope=global`, headers: v1Headers('viewer'), payload: { summary: 'hijack', expectedRevision: 1 } })).json().code).toBe(41015)
    expect((await app.inject({ method: 'PUT', url: `/memory/${globalId}?scope=global`, headers: v1Headers('admin'), payload: { summary: 'stale', expectedRevision: 2 } })).statusCode).toBe(409)
    const edited = await app.inject({ method: 'PUT', url: `/memory/${globalId}?scope=global`, headers: v1Headers('admin'), payload: { summary: 'updated rule', expectedRevision: 1 } })
    expect(edited.statusCode).toBe(200)
    expect(edited.json().data).toMatchObject({ summary: 'updated rule', origin: 'explicit', revision: 2 })
    expect((await app.inject({ method: 'DELETE', url: `/memory/${globalId}?scope=global&expectedRevision=1`, headers: v1Headers('admin') })).statusCode).toBe(409)
    expect((await app.inject({ method: 'DELETE', url: `/memory/${globalId}?scope=global&expectedRevision=2`, headers: v1Headers('viewer') })).json().code).toBe(41015)
    expect((await app.inject({ method: 'DELETE', url: `/memory/${globalId}?scope=global&expectedRevision=2`, headers: v1Headers('admin') })).statusCode).toBe(200)
  })
})
