import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAgentContext, type ConversationHistory } from '../../../core/agent-context/index.js'
import { logger } from '../../../observability/index.js'
import { ToolRegistry } from '../../../core/tool-registry/index.js'
import { executeToolBatch } from '../../../core/agent-loop/tool-batch.js'
import { publicPending } from '../../../core/stream-pipeline/public-pending.js'
import { buildRuntimeCapabilitiesContext, buildRuntimeMemoryPolicyForPolicy } from '../../../core/runtime-capabilities.js'
import { buildMemoryPolicyGuidance, MEMORY_CLOSED_GUIDANCE, MEMORY_REFERENCE_GUIDANCE } from '../../../core/memory-request-context.js'
import { runOSMSelfCheck } from '../../../core/osm.js'
import { closeMemoryDb, getMemoryDb, initMemoryDb } from '../../../storage/memory/db.js'
import { MEMORY_SCHEMA } from '../../../storage/memory/schema.js'
import { SQLiteMemoryManager } from '../../../storage/memory/memory-manager.js'
import { setMemoryPolicyPreferences } from '../../../storage/memory/settings.js'
import { trackMemoryExtraction } from '../../../storage/memory/extraction-coordinator.js'
import { createMemoryTools } from '../../../tools/memory/memory-tool.js'
import { createToolRegistry } from '../../../tools/registry-factory.js'
import { resolveRequestMemoryPolicy, MEMORY_POLICY_VERSION } from '../policy.js'
import {
  commitMemoryChange,
  isApprovedMemoryChangeChoice,
  prepareForgetChange,
  prepareRememberChange,
  projectPublicMemoryChange,
  resolveMemoryChangeChoice,
  type MemoryChangePendingAction,
} from '../explicit-service.js'

const tenantId = 'tenant-explicit-s04'
const sessionId = 'session-explicit-s04'

let tmpDir: string
const manager = new SQLiteMemoryManager()

function makePolicy(mode: 'off' | 'explicit' | 'auto', opts?: {
  writableScopes?: readonly ('session' | 'global')[]
  automaticScopes?: readonly ('session' | 'global')[]
  withConfirmation?: boolean
  sharedAdmin?: boolean
}) {
  const autoScopes = opts?.automaticScopes ?? (mode === 'auto' ? ['session'] : [])
  const settings = {
    mode,
    globalEnabled: autoScopes.includes('global'),
    sessionDefaultEnabled: autoScopes.includes('session'),
    enabled: true,
    sessionOverride: null,
    sessionEnabled: autoScopes.includes('session'),
    effectiveScope: (autoScopes.includes('session') ? 'session' : autoScopes.includes('global') ? 'global' : 'off') as 'off' | 'session' | 'global',
    effectiveScopes: [...autoScopes],
  }
  return resolveRequestMemoryPolicy(settings, {
    tenantId,
    sessionId,
    desktopOwned: opts?.sharedAdmin === undefined,
    ...(opts?.sharedAdmin !== undefined ? { auth: { tenantId, userId: 'u1', roles: opts.sharedAdmin ? ['admin'] : ['viewer'] } as any } : {}),
    ...(opts?.withConfirmation !== false
      ? { confirmation: { memoryPolicyVersion: MEMORY_POLICY_VERSION, remember: true, forget: true, writableScopes: opts?.writableScopes ?? ['session', 'global'] } }
      : {}),
  })
}

function makeCtx(policy: ReturnType<typeof makePolicy>) {
  const tools = new ToolRegistry()
  for (const tool of createMemoryTools()) tools.register(tool)
  const history = {} as ConversationHistory
  const ctx = createAgentContext({
    tenantId,
    sessionId,
    tools,
    history,
    logger,
    memoryScope: policy.automaticScopes[0] ?? 'off',
    memoryScopes: policy.automaticScopes,
    memoryPolicy: policy,
    rootRunId: 'run-mem-1',
  })
  ctx.currentToolCallId = 'tc-mem-1'
  return ctx
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-explicit-s04-'))
  vi.stubEnv('DATA_DIR', path.join(tmpDir, 'agent.db'))
  vi.stubEnv('AUTH_ENABLED', 'false')
  await initMemoryDb(MEMORY_SCHEMA)
})

afterEach(async () => {
  await closeMemoryDb()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('stage 04 explicit memory change service & confirmation protocol', () => {
  it('prepares sealed memory_change confirmation, commits atomically with idempotent receipt, and skips Guardian', async () => {
    await setMemoryPolicyPreferences(tenantId, { mode: 'explicit' })
    const policy = makePolicy('explicit')
    const ctx = makeCtx(policy)

    // Tool batch pauses for user confirmation and NEVER invokes Guardian
    const guardianReviewer = vi.fn()
    ctx.guardianReviewer = guardianReviewer
    const batch = await executeToolBatch(
      [{ call: { id: 'tc-rem-1', name: 'remember', args: { content: 'Always format tables as Markdown', type: 'preference', tags: ['style'] } }, messageId: 'm1' }],
      ctx,
    )
    expect(guardianReviewer).not.toHaveBeenCalled()
    expect(batch.pending).toBeDefined()
    expect(batch.pending?.kind).toBe('permission')
    expect(batch.pending?.pendingAction?.type).toBe('memory_change')
    expect(batch.pending?.pendingAction?.guardianEligible).toBe(false)
    expect(batch.pending?.options).toEqual(['remember:session', 'remember:global', 'cancel'])

    // Public pending strips private pendingAction while projecting bounded display summary
    const pub = publicPending(batch.pending!)
    expect((pub as any).pendingAction).toBeUndefined()
    expect(pub.memoryChange).toMatchObject({
      action: 'remember',
      summary: 'Always format tables as Markdown',
      options: expect.arrayContaining([
        expect.objectContaining({ id: 'remember:session', scope: 'session' }),
        expect.objectContaining({ id: 'remember:global', scope: 'global' }),
        expect.objectContaining({ id: 'cancel', action: 'cancel' }),
      ]),
    })
    expect((pub.memoryChange as any).operationId).toBeUndefined()

    // Confirm for global scope -> commits explicit node with decay_rate = 0 + receipt in memory_operations
    const action = batch.pending!.pendingAction as MemoryChangePendingAction
    expect(isApprovedMemoryChangeChoice(action, 'remember:global')).toBe(true)
    expect(isApprovedMemoryChangeChoice(action, 'cancel')).toBe(false)
    expect(resolveMemoryChangeChoice(action, 'forged')).toBeUndefined()

    const committed = await commitMemoryChange(action, 'remember:global', ctx)
    expect(committed.success).toBe(true)
    const mutation = committed.metadata?.memoryMutation as any
    expect(mutation).toMatchObject({
      action: 'remember',
      summary: 'Always format tables as Markdown',
      scope: 'global',
      origin: 'explicit',
      revision: 1,
      operationId: action.operationId,
    })

    // Idempotent replay with the same operationId returns exact receipt without creating a duplicate row
    const replayed = await commitMemoryChange(action, 'remember:global', ctx)
    expect(replayed.success).toBe(true)
    expect((replayed.metadata?.memoryMutation as any).id).toBe(mutation.id)
    expect((replayed.metadata?.memoryMutation as any).idempotent).toBe(true)
    expect(await manager.countNodes({}, { tenantId, scope: 'global', sessionId: '', origins: ['explicit'] })).toBe(1)

    // Verify memory_operations table holds receipt with zero prose content
    const opRows = await getMemoryDb().execute({
      sql: 'SELECT action, node_id, scope, origin, revision FROM memory_operations WHERE tenant_id = ? AND operation_id = ?',
      args: [tenantId, action.operationId],
    })
    expect(opRows.rows).toHaveLength(1)
    expect(opRows.rows[0]).toMatchObject({ action: 'remember', node_id: mutation.id, scope: 'global', origin: 'explicit', revision: 1 })
  })

  it('handles explicit correction (before/after), revision conflict, deletion coordination, and forget by keyword without batch delete', async () => {
    await setMemoryPolicyPreferences(tenantId, { mode: 'explicit' })
    const policy = makePolicy('explicit')
    const ctx = makeCtx(policy)

    // Seed an existing legacy node in session scope
    const legacy = await manager.createNode({ type: 'preference', summary: 'Use tabs for indent' }, { tenantId, scope: 'session', sessionId })

    // Correction prepares before/after confirmation
    const prepUpdate = await prepareRememberChange({ content: 'Use 2 spaces for indent', type: 'preference', tags: ['indent'], targetId: legacy.id }, ctx)
    expect(prepUpdate.needsConfirmation).toBe(true)
    const updateAction = prepUpdate.pendingAction as MemoryChangePendingAction
    expect(projectPublicMemoryChange(updateAction)).toMatchObject({
      action: 'update',
      previousSummary: 'Use tabs for indent',
      summary: 'Use 2 spaces for indent',
    })

    // Track in-flight extraction to verify old value exclusion on correction!
    const tracker = trackMemoryExtraction({ tenantId, scope: 'session', sessionId })
    try {
      const updated = await commitMemoryChange(updateAction, updateAction.choices[0], ctx)
      expect(updated.success).toBe(true)
      expect(updated.metadata?.memoryMutation).toMatchObject({
        action: 'update',
        id: legacy.id,
        summary: 'Use 2 spaces for indent',
        previousSummary: 'Use tabs for indent',
        origin: 'explicit',
        revision: 2,
      })
      expect(tracker.snapshot().exclusions).toContainEqual({ action: 'forget', summary: 'Use tabs for indent' })
    } finally {
      tracker.close()
    }

    // Stale revision conflict refuses silently overwriting
    const stalePrep = await prepareForgetChange({ id: legacy.id }, ctx)
    expect(stalePrep.needsConfirmation).toBe(true)
    await manager.updateNode(legacy.id, { summary: 'Use 4 spaces for indent' }, { tenantId, scope: 'session', sessionId, origins: ['explicit'] })
    const conflict = await commitMemoryChange(stalePrep.pendingAction, (stalePrep.pendingAction as MemoryChangePendingAction).choices[0], ctx)
    expect(conflict.success).toBe(false)
    expect(conflict.error).toBe('MEMORY_REVISION_CONFLICT')

    // Multi-match forget by keyword returns individual candidate options (never silent batch delete)
    await manager.createExplicitNode({ type: 'fact', summary: 'Project alpha uses spaces' }, { tenantId, scope: 'session', sessionId })
    const multiForget = await prepareForgetChange({ keyword: 'spaces' }, ctx)
    expect(multiForget.needsConfirmation).toBe(true)
    const multiAction = multiForget.pendingAction as MemoryChangePendingAction
    expect(multiAction.options.filter(o => o.action === 'forget')).toHaveLength(2)

    // Delete only the chosen single item
    const chosenOption = multiAction.options.find(o => o.targetId === legacy.id)!
    const deleted = await commitMemoryChange(multiAction, chosenOption.id, ctx)
    expect(deleted.success).toBe(true)
    expect(await manager.getNode(legacy.id, { tenantId, scope: 'session', sessionId, origins: ['explicit'] })).toBeNull()
    expect(await manager.countNodes({}, { tenantId, scope: 'session', sessionId, origins: ['explicit'] })).toBe(1)

    // Non-existent forget returns truthful error without claiming deleted
    const missing = await prepareForgetChange({ keyword: 'non-existent-xyz' }, ctx)
    expect(missing.success).toBe(false)
    expect(missing.error).toBe('MEMORY_NOT_FOUND')
  })

  it('rejects expired, cancelled, policy-revoked, and unnegotiated direct writes', async () => {
    await setMemoryPolicyPreferences(tenantId, { mode: 'explicit' })
    const policy = makePolicy('explicit')
    const ctx = makeCtx(policy)

    // Expired confirmation rejected
    const prep = await prepareRememberChange({ content: 'Temp rule', type: 'fact', tags: ['t'] }, ctx)
    const expiredAction = { ...(prep.pendingAction as MemoryChangePendingAction), expiresAt: Date.now() - 1000 }
    const expiredRes = await commitMemoryChange(expiredAction, expiredAction.choices[0], ctx)
    expect(expiredRes.success).toBe(false)
    expect(expiredRes.error).toBe('MEMORY_CHANGE_EXPIRED')

    // Cancel choice performs no write and has no memoryMutation
    const cancelRes = await commitMemoryChange(prep.pendingAction, 'cancel', ctx)
    expect(cancelRes.success).toBe(false)
    expect(cancelRes.metadata?.memoryMutation).toBeUndefined()

    // Mode switched to off between prepare and commit -> rejected
    await setMemoryPolicyPreferences(tenantId, { mode: 'off' })
    const revokedRes = await commitMemoryChange(prep.pendingAction, (prep.pendingAction as MemoryChangePendingAction).choices[0], ctx)
    expect(revokedRes.success).toBe(false)
    expect(revokedRes.error).toBe('MEMORY_POLICY_CHANGED')

    // Client without v1 confirmation negotiation cannot directly write in explicit mode
    await setMemoryPolicyPreferences(tenantId, { mode: 'explicit' })
    const noConfirmPolicy = makePolicy('explicit', { withConfirmation: false })
    const noConfirmCtx = makeCtx(noConfirmPolicy)
    const directAttempt = await createMemoryTools()[0].execute({ content: 'Sneak write', type: 'fact', tags: ['x'] }, noConfirmCtx)
    expect(directAttempt.success).toBe(false)
    expect(directAttempt.error).toBe('MEMORY_CONFIRMATION_UNAVAILABLE')
  })

  it('registers memory tools selectively per policy capability, passes OSM self-check, and reports truthful runtime capabilities', async () => {
    // Explicit mode with confirmation: remember, recall, list_memories, forget registered; link_memories NOT registered!
    const explicitPolicy = makePolicy('explicit')
    const explicitReg = await createToolRegistry({ toolProfile: 'general', allowedMcpServers: [], memoryPolicy: explicitPolicy })
    expect(explicitReg.registry.has('remember')).toBe(true)
    expect(explicitReg.registry.has('recall')).toBe(true)
    expect(explicitReg.registry.has('list_memories')).toBe(true)
    expect(explicitReg.registry.has('forget')).toBe(true)
    expect(explicitReg.registry.has('link_memories')).toBe(false)
    expect(runOSMSelfCheck(explicitReg.registry, { expectedMemoryTools: new Set(['remember', 'recall']) }).missingInRegistry).toEqual([])

    // Explicit mode without confirmation (read-only client): recall/list_memories ONLY
    const roPolicy = makePolicy('explicit', { withConfirmation: false })
    const roReg = await createToolRegistry({ toolProfile: 'general', allowedMcpServers: [], memoryPolicy: roPolicy })
    expect(roReg.registry.has('recall')).toBe(true)
    expect(roReg.registry.has('list_memories')).toBe(true)
    expect(roReg.registry.has('remember')).toBe(false)
    expect(roReg.registry.has('forget')).toBe(false)
    expect(roReg.registry.has('link_memories')).toBe(false)
    expect(runOSMSelfCheck(roReg.registry, { expectedMemoryTools: new Set(['recall']) }).missingInRegistry).toEqual([])

    // Off mode: zero memory tools registered
    const offPolicy = makePolicy('off')
    const offReg = await createToolRegistry({ toolProfile: 'general', allowedMcpServers: [], memoryPolicy: offPolicy })
    for (const name of ['remember', 'recall', 'list_memories', 'forget', 'link_memories']) {
      expect(offReg.registry.has(name)).toBe(false)
    }

    // Guidance & runtime capability prompts stay truthful while keeping static system prefix stable
    expect(buildMemoryPolicyGuidance([], offPolicy)).toBe(MEMORY_CLOSED_GUIDANCE)
    expect(buildMemoryPolicyGuidance([], explicitPolicy)).toBe(MEMORY_REFERENCE_GUIDANCE)
    expect(buildRuntimeMemoryPolicyForPolicy([], explicitPolicy)).toContain('Explicit-only memory mode')
    expect(buildRuntimeMemoryPolicyForPolicy([], offPolicy)).toContain('Long-term memory is off')
    const runtimeCtx = buildRuntimeCapabilitiesContext(makeCtx(explicitPolicy))
    expect(runtimeCtx).toContain('"memoryMode":"explicit"')
    expect(runtimeCtx).toContain('memoryMutation receipt')
  })
})
