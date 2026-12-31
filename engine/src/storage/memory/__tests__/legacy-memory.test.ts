import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { memoryContexts, memoryWriteScope } from '../../../middleware/memory/policy.js'
import { closeMemoryDb, getMemoryDb, initMemoryDb } from '../db.js'
import { SQLiteMemoryManager } from '../memory-manager.js'
import { MEMORY_SCHEMA } from '../schema.js'
import { getSessionMemorySettings } from '../settings.js'
import { seedLegacyMemoryDb } from './legacy-memory.fixture.js'

// vitest.setup.ts assigns a unique file-backed DATA_DIR before importing this suite.
beforeAll(async () => {
  await seedLegacyMemoryDb(getMemoryDb())
  await closeMemoryDb()
  await initMemoryDb(MEMORY_SCHEMA)
})
afterAll(async () => { await closeMemoryDb() })

describe('pre-mode database compatibility', () => {
  // Expected scopes are literal, independent of the policy functions under test.
  it.each([
    ['off',     'inherit', null,  [],                    'off'],
    ['off',     'off',     false, [],                    'off'],
    ['off',     'on',      true,  ['session'],           'session'],
    ['global',  'inherit', null,  ['global'],            'global'],
    ['global',  'off',     false, ['global'],            'global'],
    ['global',  'on',      true,  ['global', 'session'], 'session'],
    ['session', 'inherit', null,  ['session'],           'session'],
    ['session', 'off',     false, [],                    'off'],
    ['session', 'on',      true,  ['session'],           'session'],
    ['both',    'inherit', null,  ['global', 'session'], 'session'],
    ['both',    'off',     false, ['global'],            'global'],
    ['both',    'on',      true,  ['global', 'session'], 'session'],
    ['both',    'absent',  null,  ['global', 'session'], 'session'],
    ['missing', 'absent',  null,  [],                    'off'],
  ] as const)('tenant %s / override %s', async (tenantId, sessionId, sessionOverride, effectiveScopes, effectiveScope) => {
    const settings = await getSessionMemorySettings(tenantId, sessionId)
    expect(settings).toMatchObject({ enabled: true, sessionOverride, effectiveScopes, effectiveScope })
    expect(memoryWriteScope({ memoryScopes: settings.effectiveScopes, memoryScope: settings.memoryScope }))
      .toBe(effectiveScope === 'off' ? undefined : effectiveScope)
  })

  it.each([
    ['missing', 'old-global',  'global',  null,  []],
    ['missing', 'old-session', 'session', true,  ['session']],
    ['session', 'old-global',  'global',  null,  ['session']],
    ['both',    'old-off',     'off',     false, ['global']],
  ] as const)('preserves %s / %s without using the legacy selector as a grant', async (tenantId, sessionId, memoryScope, sessionOverride, effectiveScopes) => {
    const settings = await getSessionMemorySettings(tenantId, sessionId)
    expect(settings).toMatchObject({ memoryScope, sessionOverride, effectiveScopes })
    const contexts = memoryContexts({ tenantId, sessionId, memoryScope, memoryScopes: settings.effectiveScopes })
    expect(contexts.map(context => context.scope)).toEqual(effectiveScopes)
  })

  it('retains the stored preferences while the server disables all scopes', async () => {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    try {
      expect(await getSessionMemorySettings('both', 'on')).toMatchObject({
        enabled: false, globalEnabled: true, sessionDefaultEnabled: true, sessionOverride: true,
        effectiveScopes: [], effectiveScope: 'off',
      })
    } finally { vi.unstubAllEnvs() }
    expect((await getSessionMemorySettings('both', 'on')).effectiveScopes).toEqual(['global', 'session'])
  })

  it('keeps data across another startup without sharing global rows across tenants or session rows across sessions', async () => {
    await closeMemoryDb()
    await initMemoryDb(MEMORY_SCHEMA)
    const manager = new SQLiteMemoryManager()
    const visibleIds = async (tenantId: string, sessionId: string) => {
      const { effectiveScopes } = await getSessionMemorySettings(tenantId, sessionId)
      const contexts = memoryContexts({ tenantId, sessionId, memoryScopes: effectiveScopes })
      return (await manager.listNodesInContexts({}, contexts)).map(node => node.id).sort()
    }
    expect(await visibleIds('both', 'on')).toEqual(['private', 'shared'])
    expect(await visibleIds('both', 'absent')).toEqual(['shared'])
    expect(await visibleIds('global', 'on')).toEqual(['foreign'])
    expect(await visibleIds('missing', 'absent')).toEqual([])
    const { rows } = await getMemoryDb().execute("SELECT id, scope, summary, embedding_json FROM memory_nodes WHERE tenant_id = 'missing'")
    expect(rows).toMatchObject([{ id: 'old', scope: 'global', summary: 'Existing record', embedding_json: '[1,0]' }])
  })
})
