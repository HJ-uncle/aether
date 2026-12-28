/** Missing policy must not grant memory; explicit opt-in stays available. */
import { afterEach, expect, it, vi } from 'vitest'
import { effectiveMemoryScopes, memoryContexts, memoryWriteScope, resolveMemoryPolicy, type MemoryAccess } from '../policy.js'
import { defaultMemoryMode } from '../../../storage/memory/settings.js'

afterEach(() => vi.unstubAllEnvs())
it.each([undefined, 'general', 'code'] as const)('defaults %s to no memory even when the server supports memory', profile => {
  for (const flag of [undefined, 'true']) {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', flag)
    expect(defaultMemoryMode(profile)).toBe('off')
    expect(effectiveMemoryScopes({ toolProfile: profile })).toEqual([])
    expect(memoryContexts({ toolProfile: profile, tenantId: 'fixture', sessionId: 'session' })).toEqual([])
    expect(memoryWriteScope({ toolProfile: profile })).toBeUndefined()
  }
})
it('explicit scopes still work and an authoritative empty selection remains closed', () => {
  vi.stubEnv('ENABLE_LONG_TERM_MEMORY', undefined)
  expect(effectiveMemoryScopes({ memoryScope: 'session' })).toEqual(['session'])
  expect(effectiveMemoryScopes({ memoryScope: 'global' })).toEqual(['global'])
  expect(effectiveMemoryScopes({ memoryScopes: ['global', 'session'] })).toEqual(['session', 'global'])
  expect(effectiveMemoryScopes({ memoryScopes: [], memoryScope: 'global' })).toEqual([])
  vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
  expect(effectiveMemoryScopes({ memoryScopes: ['global', 'session'] })).toEqual([])
})

const confirmation = { memoryPolicyVersion: 1, writableScopes: ['global', 'session'], remember: true, forget: true } as const
const local: MemoryAccess = { tenantId: 'tenant', sessionId: 's', actor: 'trusted-local', readableScopes: ['global', 'session'], confirmation }
const paused = { enabled: true, mode: 'explicit' as const, effectiveScopes: ['global' as const] }
const closed = { automaticScopes: [], recallPolicy: [], candidateScopes: [], canRequestRemember: false, canRequestForget: false }

it('preserves legacy scope limits without granting explicit access, including an authoritative empty list', () => {
  const settings = { ...paused, mode: null }
  expect(resolveMemoryPolicy(settings, local)).toMatchObject({
    automaticScopes: ['global'], recallPolicy: [{ scope: 'global', origins: ['legacy', 'automatic'] }],
    candidateScopes: [], canRequestRemember: false, canRequestForget: false,
  })
  expect(resolveMemoryPolicy({ ...settings, effectiveScopes: [] }, local)).toMatchObject(closed)
})

it('splits automatic scopes, explicit reads and authorized confirmation options', () => {
  expect(resolveMemoryPolicy(paused, local)).toMatchObject({
    automaticScopes: [], candidateScopes: ['session', 'global'], canRequestRemember: true, canRequestForget: true,
    recallPolicy: [{ scope: 'session', origins: ['explicit'] }, { scope: 'global', origins: ['explicit'] }],
  })
  const settings = { enabled: true, mode: 'auto' as const, effectiveScopes: ['session' as const] }
  expect(resolveMemoryPolicy(settings, { ...local, confirmation: { ...confirmation, forget: false, writableScopes: ['global'] } })).toMatchObject({
    automaticScopes: ['session'], candidateScopes: ['global'], canRequestRemember: true, canRequestForget: false,
    recallPolicy: [{ scope: 'session', origins: ['legacy', 'automatic', 'explicit'] }, { scope: 'global', origins: ['explicit'] }],
  })
  expect(resolveMemoryPolicy({ ...settings, effectiveScopes: ['global','session'] }, local).automaticScopes).toEqual(['session','global'])
  for (const option of [undefined, { ...confirmation, memoryPolicyVersion: 2 as 1 }, { ...confirmation, writableScopes: [] }]) {
    expect(resolveMemoryPolicy(settings, { ...local, confirmation: option })).toMatchObject({ candidateScopes: [], canRequestForget: false, canRequestRemember: false })
  }
})

it('requires trusted identity, existing access and explicit sharing before a tenant admin can propose global changes', () => {
  const actor = { tenantId: 'tenant', method: 'jwt' as const, userId: 'actor', roles: ['tenant-admin'] }
  const shared = { ...local, actor, sharedGlobalConfirmed: true }
  for (const roles of [['admin'], ['tenant-admin']]) {
    expect(resolveMemoryPolicy(paused, { ...shared, actor: { ...actor, roles } }).candidateScopes).toEqual(['session', 'global'])
  }
  const viewer = resolveMemoryPolicy(paused, { ...shared, actor: { ...actor, roles: [] } })
  expect(viewer.recallPolicy.map(rule => rule.scope)).toEqual(['session', 'global'])
  expect(viewer.candidateScopes).toEqual(['session'])
  for (const access of [{ ...shared, sharedGlobalConfirmed: false }, { ...shared, readableScopes: ['session' as const] }]) {
    const result = resolveMemoryPolicy({ ...paused, mode: 'auto' }, access)
    expect(result).toMatchObject({ automaticScopes: [], recallPolicy: [{ scope: 'session', origins: ['explicit'] }], candidateScopes: ['session'] })
  }
  for (const access of [undefined, { ...shared, actor: { ...actor, userId: undefined } }, { ...shared, tenantId: 'other' },
    { ...shared, actor: { ...actor, method: 'none' as const } }, { ...shared, sessionId: '' },
    { ...shared, tenantId: 'default', actor: { ...actor, tenantId: 'default' } }]) {
    expect(resolveMemoryPolicy(paused, access)).toMatchObject(closed)
  }
})

it('never grants reads or proposes changes when the mode, snapshot or current server disallows them', () => {
  expect(resolveMemoryPolicy({ ...paused, mode: 'off' }, local)).toMatchObject(closed)
  expect(resolveMemoryPolicy({ ...paused, enabled: false }, local)).toMatchObject(closed)
  vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
  expect(resolveMemoryPolicy(paused, local)).toMatchObject({ ...closed, enabled: false, mode: 'explicit' })
})
