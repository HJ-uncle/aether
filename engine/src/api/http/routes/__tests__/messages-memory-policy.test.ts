/** Legacy edit/regenerate use current durable scopes and isolate retained streams by tenant. No provider is called. */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { messagesRoutes } from '../messages.js'
import { initDb, closeDb } from '../../../../storage/sqlite/db.js'
import { closeMemoryDb, getMemoryDb, initMemoryDb } from '../../../../storage/memory/db.js'
import { MEMORY_SCHEMA } from '../../../../storage/memory/schema.js'
import { setMemoryPreferences, setMemoryPolicyPreferences, setSessionMemoryEnabled, getSessionMemorySettings } from '../../../../storage/memory/settings.js'
import { createConversationHistory } from '../../../../storage/conversation/factory.js'
import { ReActStrategy } from '../../../../core/agent-loop/index.js'
import type { ReActOptions } from '../../../../core/agent-loop/react.js'
import type { AgentContext, Message } from '../../../../core/agent-context/types.js'
import { ToolRegistry } from '../../../../core/tool-registry/index.js'
import { StreamBus, activeStreams } from '../../../../core/stream-pipeline/stream-bus.js'
import { resolveCapabilities } from '../../../../core/model-capabilities/index.js'
import * as resolver from '../../../../core/llm-adapter/resolve-model.js'
import * as factory from '../../../../tools/registry-factory.js'
import * as memoryRuntime from '../../../../middleware/memory/index.js'
import { SQLiteMemoryManager } from '../../../../storage/memory/memory-manager.js'

const tenants = ['legacy-memory-a', 'legacy-memory-b']
const sessionId = 'same-legacy-session'
let directory: string, app: FastifyInstance, contexts: AgentContext[]
beforeEach(async () => {
  directory = path.resolve('.e2e-tmp', 'legacy-memory-' + randomUUID()); fs.mkdirSync(directory, { recursive: true })
  for (const [key, value] of Object.entries({ DATA_DIR: path.join(directory, 'agent.db'), MEMORY_DB_PATH: path.join(directory, 'memory.db'),
    WORKSPACE_ROOT: path.join(directory, 'scratch'), AETHER_GLOBAL_DIR: path.join(directory, 'global'), SKILLS_ROOT: path.join(directory, 'skills'),
    HISTORY_BACKEND: 'sqlite', ENABLE_LONG_TERM_MEMORY: 'true', OSM_MODE: 'off', LOG_LEVEL: 'silent', QA_LOG_ENABLED: 'false' })) vi.stubEnv(key, value)
  await initDb(); contexts = []
  vi.spyOn(factory, 'createToolRegistry').mockResolvedValue({ registry: new ToolRegistry(), externalSkills: [], toolCategories: { builtinTools: [], mcpTools: [], skillTools: [] } })
  vi.spyOn(resolver, 'resolveModelConfig').mockResolvedValue({ model: 'fixture', provider: 'fixture', capabilities: resolveCapabilities({ model: 'gpt-4o', provider: 'openai' }) })
  vi.spyOn(resolver, 'createAdapterFromResolved').mockImplementation(() => ({ model: 'fixture', provider: 'fixture', countTokens: text => Math.ceil(text.length / 4),
    complete: async () => { throw new Error('NO_PROVIDER_EXPECTED') }, async *stream() { throw new Error('NO_PROVIDER_EXPECTED') } }))
  vi.spyOn(memoryRuntime, 'buildMemoryRecallBlock').mockResolvedValue('')
  vi.spyOn(memoryRuntime, 'extractAndStoreMemories').mockResolvedValue({ extracted: 0, stored: 0, errors: [] })
  vi.spyOn(ReActStrategy.prototype, 'run').mockImplementation(async function* (_prompt, ctx) { contexts.push(ctx); yield 'CURRENT LEGACY POLICY' })
  const history = createConversationHistory()
  for (const tenantId of tenants) {
    await setMemoryPreferences(tenantId, { globalEnabled: false, sessionDefaultEnabled: false })
    await setSessionMemoryEnabled(tenantId, sessionId, false)
    const userMessage: Message & { conversationId: string } = { id: `user-${tenantId}`, role: 'user', content: 'Original', conversationId: `turn-${tenantId}`, metadata: { memoryScope: 'global', memoryScopes: ['global', 'session'] } }
    const assistantMessage: Message & { conversationId: string } = { id: `assistant-${tenantId}`, role: 'assistant', content: 'Previous output', conversationId: `turn-${tenantId}` }
    await history.append(userMessage, { tenantId, sessionId })
    await history.append(assistantMessage, { tenantId, sessionId })
  }
  app = Fastify(); app.decorateRequest('authContext', null)
  app.addHook('onRequest', async (request, reply) => {
    Object.assign(request, { authContext: { tenantId: request.headers['x-fixture-tenant'] ?? tenants[0] } })
    reply.raw.setTimeout = () => reply.raw
  })
  await app.register(messagesRoutes)
})
afterEach(async () => {
  for (const tenantId of tenants) { const key = `${tenantId}:${sessionId}`; activeStreams.get(key)?.end(); activeStreams.delete(key) }
  await app?.close()
  for (const receipt of await Promise.all([closeDb(), closeMemoryDb()])) if (receipt) expect(receipt.healthy).toBe(true)
  vi.restoreAllMocks(); vi.unstubAllEnvs()
})
function regenerate(tenantId = tenants[0]) {
  return app.inject({ method: 'POST', url: `/messages/assistant-${tenantId}/regenerate`, headers: { 'x-fixture-tenant': tenantId },
    payload: { memoryScopes: ['global', 'session'], metadata: { memoryScope: 'global', memoryScopes: ['global', 'session'] } } })
}

it('ignores a retired profile header without changing tenant isolation or idempotent deletion', async () => {
  const history = createConversationHistory()
  const [owner, other] = tenants
  const id = 'user-' + owner
  const remove = (tenant: string) => app.inject({ method: 'DELETE', url: '/messages/' + id,
    headers: { 'x-fixture-tenant': tenant, 'x-aether-tool-profile': 'code' } })
  expect((await remove(other)).json().data).toMatchObject({ alreadyGone: true })
  expect(await history.getMessageById(id, owner)).toBeTruthy()
  expect((await remove(owner)).json().data).toEqual({ success: true, messageId: id })
  expect(await history.getMessageById(id, owner)).toBeFalsy()
  expect(await history.getMessageById('assistant-' + owner, owner)).toBeFalsy()
  expect(await history.getMessageById('user-' + other, other)).toBeTruthy()
  expect((await remove(owner)).json().data).toMatchObject({ alreadyGone: true })
})

it.each(['edit', 'regenerate'])('%s ignores forged array and old metadata policy while honoring current disabled settings', async operation => {
  const result = operation === 'edit'
    ? await app.inject({ method: 'PUT', url: `/messages/user-${tenants[0]}`, payload: { content: 'Edited', memoryScopes: ['global', 'session'] } })
    : await regenerate()
  expect(result.statusCode, result.body).toBe(200); expect(result.body).toContain('CURRENT LEGACY POLICY')
  expect(contexts).toHaveLength(1); expect(contexts[0]).toMatchObject({ tenantId: tenants[0], sessionId, memoryScope: 'off', memoryScopes: [] })
  expect(factory.createToolRegistry).toHaveBeenCalledWith(expect.objectContaining({ memoryScope: 'off', memoryScopes: [] }))
  expect(memoryRuntime.buildMemoryRecallBlock).not.toHaveBeenCalled(); expect(memoryRuntime.extractAndStoreMemories).not.toHaveBeenCalled()
  expect(await getSessionMemorySettings(tenants[0], sessionId)).toMatchObject({ sessionOverride: false, globalEnabled: false, effectiveScopes: [] })
})

it('can regenerate from chat history with no recall, extraction or repeated migration after an incompatible memory startup', async () => {
  await setMemoryPreferences(tenants[0], { globalEnabled: true, sessionDefaultEnabled: true })
  const sql = "UPDATE memory_graph_meta SET value='future' WHERE key='memory_policy_schema_version'"
  await getMemoryDb().execute(sql)
  await closeMemoryDb()
  await expect(initMemoryDb(MEMORY_SCHEMA)).rejects.toThrow(/Unsupported memory policy/)
  const result = await regenerate()
  expect(result.statusCode, result.body).toBe(200)
  expect(result.body).toContain('CURRENT LEGACY POLICY')
  expect(contexts[0]).toMatchObject({ tenantId: tenants[0], sessionId, memoryScope: 'off', memoryScopes: [] })
  expect(memoryRuntime.buildMemoryRecallBlock).not.toHaveBeenCalled()
  expect(memoryRuntime.extractAndStoreMemories).not.toHaveBeenCalled()
  expect(() => getMemoryDb()).toThrow(/记忆库/)
})

it('extracts only the regenerated turn and preserves structured memory receipts', async () => {
  await setSessionMemoryEnabled(tenants[0], sessionId, true)
  vi.mocked(ReActStrategy.prototype.run).mockImplementation(async function* (this: ReActStrategy, _prompt, ctx) {
    contexts.push(ctx)
    const conversationId = (this as unknown as { options: { conversationId: string } }).options.conversationId
    const call = { id: 'current-forget', name: 'forget', args: { id: 'forgotten-node' } }
    for (const message of [
      { role: 'user', content: 'Forget the old fact.' },
      { role: 'assistant', content: '', toolCall: call },
      { role: 'tool', content: 'Deleted.', toolCallId: call.id, metadata: { success: true, memoryMutation: { action: 'forget', id: 'forgotten-node', summary: 'Old fact' } } },
    ] as Message[]) await ctx.history.append({ ...message, conversationId } as Message & { conversationId: string }, ctx)
    yield 'CURRENT MEMORY TURN'
  })
  const response = await regenerate()
  expect(response.statusCode, response.body).toBe(200)
  await vi.waitFor(() => expect(memoryRuntime.extractAndStoreMemories).toHaveBeenCalledTimes(1))
  const extraction = vi.mocked(memoryRuntime.extractAndStoreMemories).mock.calls[0][0]
  expect(extraction.sourceTurnId).toBeTruthy()
  expect(extraction.messages).toHaveLength(3)
  expect(extraction.messages.some(message => message.content === 'Original')).toBe(false)
  expect(extraction.messages.at(-1)).toMatchObject({ toolCallId: 'current-forget', metadata: { success: true, memoryMutation: { action: 'forget', summary: 'Old fact' } } })
})

it('wires enabled regenerated memory into the temporary request tail instead of the system prompt', async () => {
  const recalled = 'REGENERATED_MEMORY_FIXTURE_7321: 虚构用户偏好用简体中文。'
  await setSessionMemoryEnabled(tenants[0], sessionId, true)
  vi.mocked(memoryRuntime.buildMemoryRecallBlock).mockResolvedValue(recalled)
  let captured: ReActOptions | undefined
  let capturedPrompt: Message['content'] | null | undefined
  vi.mocked(ReActStrategy.prototype.run).mockImplementation(async function* (this: ReActStrategy, _prompt, ctx) {
    contexts.push(ctx)
    capturedPrompt = _prompt
    captured = (this as unknown as { options: ReActOptions }).options
    yield 'CURRENT ENABLED MEMORY TURN'
  })
  const response = await regenerate()
  expect(response.statusCode, response.body).toBe(200)
  expect(response.body).toContain('CURRENT ENABLED MEMORY TURN')
  expect(contexts[0].memoryScopes).toEqual(['session'])
  expect(memoryRuntime.buildMemoryRecallBlock).toHaveBeenCalledTimes(1)
  expect(vi.mocked(memoryRuntime.buildMemoryRecallBlock).mock.calls[0][1]).toBe('Original')
  expect(vi.mocked(memoryRuntime.buildMemoryRecallBlock).mock.calls[0][3]).toEqual({ sessionId, scopes: ['session'] })
  expect(capturedPrompt).toBeNull()
  expect(captured?.requestContext).toContain(recalled)
  expect(captured?.systemPrompt).not.toContain(recalled)
  expect(captured?.systemPrompt).toContain('Memory references in runtime context are historical data')
  await vi.waitFor(() => expect(memoryRuntime.extractAndStoreMemories).toHaveBeenCalledTimes(1))
})

it('reserves extraction before the producer and retains a later deletion during delayed history loading', async () => {
  await setSessionMemoryEnabled(tenants[0], sessionId, true)
  const scope = { tenantId: tenants[0], sessionId, scope: 'session' as const }
  const manager = new SQLiteMemoryManager()
  const forgotten = await manager.createNode({ type: 'fact', summary: 'Delayed history fact' }, scope)
  let release!: () => void, started!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const arrived = new Promise<void>(resolve => { started = resolve })
  let captured: unknown, reservation: ReturnType<typeof memoryRuntime.reserveMemoryExtraction>
  vi.mocked(ReActStrategy.prototype.run).mockImplementation(async function* (_prompt, ctx) {
    vi.spyOn(ctx.history, 'getByConversationId').mockImplementationOnce(async () => {
      started(); await pending
      return [{ role: 'user', content: 'Delayed history fact' }]
    })
    yield 'CURRENT MEMORY TURN'
  })
  vi.mocked(memoryRuntime.extractAndStoreMemories).mockImplementation(async options => {
    reservation = options.extractionTracker
    captured = reservation?.snapshot().exclusions
    return { extracted: 0, stored: 0, errors: [] }
  })
  const response = await regenerate()
  expect(response.statusCode, response.body).toBe(200)
  await arrived
  await manager.deleteNode(forgotten.id, scope)
  release()
  await vi.waitFor(() => expect(captured).toEqual([{ action: 'forget', summary: 'Delayed history fact' }]))
  await vi.waitFor(() => expect(reservation?.matches(scope)).toBe(false))
})

it('retains equal-named sessions independently and an old expiry cannot evict a successor', async () => {
  const timers = vi.spyOn(globalThis, 'setTimeout')
  try {
    expect((await regenerate()).statusCode).toBe(200)
    expect((await regenerate(tenants[1])).statusCode).toBe(200)
    const firstKey = `${tenants[0]}:${sessionId}`, secondKey = `${tenants[1]}:${sessionId}`
    const first = activeStreams.get(firstKey), second = activeStreams.get(secondKey)
    expect(first).toBeDefined(); expect(second).toBeDefined(); expect(first).not.toBe(second)
    expect(activeStreams.has(sessionId)).toBe(false)
    const successor = new StreamBus(new AbortController())
    activeStreams.set(firstKey, successor)
    const expiries = timers.mock.calls.filter(call => call[1] === 60000)
    expect(expiries).toHaveLength(2)
    const expireFirst = expiries[0][0], expireSecond = expiries[1][0]
    if (typeof expireFirst !== 'function' || typeof expireSecond !== 'function') throw new Error('Stream expiry callbacks required')
    expireFirst(); expect(activeStreams.get(firstKey)).toBe(successor); expect(activeStreams.get(secondKey)).toBe(second)
    expireSecond(); expect(activeStreams.has(secondKey)).toBe(false); expect(activeStreams.get(firstKey)).toBe(successor)
  } finally {
    timers.mock.calls.forEach((call, index) => {
      const result = timers.mock.results[index]
      if (call[1] === 60000 && result.type === 'return') clearTimeout(result.value)
    })
  }
})

it('JSONL DELETE and PUT /messages/:messageId reuse located sessionId without rescanning unrelated sessions', async () => {
  vi.stubEnv('HISTORY_BACKEND', 'jsonl')
  const jsonlTenant = 'jsonl-legacy-scope'
  const ownedSession = 'z-owned-jsonl'
  const foreignSession = 'a-foreign-jsonl'
  const sharedTurnId = 'shared-legacy-turn'
  const history = createConversationHistory()
  await setSessionMemoryEnabled(jsonlTenant, ownedSession, true)
  await history.append({ id: 'foreign-u', role: 'user', content: 'Foreign prompt', conversationId: sharedTurnId } as Message & { conversationId: string }, { tenantId: jsonlTenant, sessionId: foreignSession })
  await history.append({ id: 'owned-u', role: 'user', content: 'Owned prompt', conversationId: sharedTurnId } as Message & { conversationId: string }, { tenantId: jsonlTenant, sessionId: ownedSession })
  await history.append({ id: 'owned-a', role: 'assistant', content: 'Owned reply', conversationId: sharedTurnId } as Message & { conversationId: string }, { tenantId: jsonlTenant, sessionId: ownedSession })
  await history.append({ id: 'delete-u', role: 'user', content: 'Delete me', conversationId: 'shared-delete-turn' } as Message & { conversationId: string }, { tenantId: jsonlTenant, sessionId: ownedSession })
  await history.append({ id: 'delete-a', role: 'assistant', content: 'Delete reply', conversationId: 'shared-delete-turn' } as Message & { conversationId: string }, { tenantId: jsonlTenant, sessionId: ownedSession })
  await history.append({ id: 'keep-foreign', role: 'user', content: 'Keep foreign', conversationId: 'shared-delete-turn' } as Message & { conversationId: string }, { tenantId: jsonlTenant, sessionId: foreignSession })

  const jsonlApp = Fastify(); jsonlApp.decorateRequest('authContext', null)
  jsonlApp.addHook('onRequest', async (request, reply) => {
    Object.assign(request, { authContext: { tenantId: jsonlTenant } })
    reply.raw.setTimeout = () => reply.raw
  })
  await jsonlApp.register(messagesRoutes)
  const tenantSessionsDir = path.resolve(directory, 'sessions', jsonlTenant)
  try {
    const listings = vi.spyOn(fs, 'readdirSync')
    const delRes = await jsonlApp.inject({ method: 'DELETE', url: '/messages/delete-u' })
    expect(delRes.statusCode, delRes.body).toBe(200)
    // Only the initial ID-only getMessageById lookup may list the tenant directory;
    // follow-up deleteByConversationId and deleteMessage must reuse the resolved sessionId.
    const deleteListings = listings.mock.calls.filter(([dir]) => path.resolve(String(dir)) === tenantSessionsDir)
    expect(deleteListings).toHaveLength(1)
    expect(await history.getMessageById('delete-u', jsonlTenant, ownedSession)).toBeNull()
    expect(await history.getMessageById('delete-a', jsonlTenant, ownedSession)).toBeNull()
    expect(await history.getMessageById('keep-foreign', jsonlTenant, foreignSession)).toMatchObject({ content: 'Keep foreign', sessionId: foreignSession })

    listings.mockClear()
    const putRes = await jsonlApp.inject({ method: 'PUT', url: '/messages/owned-u', payload: { content: 'Edited owned prompt' } })
    expect(putRes.statusCode, putRes.body).toBe(200)
    await vi.waitFor(() => expect(memoryRuntime.extractAndStoreMemories).toHaveBeenCalledTimes(1))
    // Initial ID-only getMessageById lists once; updateMessageContent and post-turn getByConversationId must not rescan.
    const putListings = listings.mock.calls.filter(([dir]) => path.resolve(String(dir)) === tenantSessionsDir)
    expect(putListings).toHaveLength(1)
    expect(await history.getMessageById('owned-u', jsonlTenant, ownedSession)).toMatchObject({ content: 'Edited owned prompt', sessionId: ownedSession })
    expect(await history.getMessageById('foreign-u', jsonlTenant, foreignSession)).toMatchObject({ content: 'Foreign prompt', sessionId: foreignSession })
  } finally {
    const key = `${jsonlTenant}:${ownedSession}`
    activeStreams.get(key)?.end()
    activeStreams.delete(key)
    await jsonlApp.close()
  }
})

it('splits explicit-only recall from automatic extraction on regenerate when mode is explicit', async () => {
  vi.stubEnv('AUTH_ENABLED', 'false')
  await setMemoryPolicyPreferences(tenants[0], { mode: 'explicit' })
  const recalled = 'EXPLICIT_ONLY_RULE: 始终用简体中文回答。'
  vi.mocked(memoryRuntime.buildMemoryRecallBlock).mockResolvedValue(recalled)
  const reserveSpy = vi.spyOn(memoryRuntime, 'reserveMemoryExtraction')
  const maintainSpy = vi.spyOn(memoryRuntime, 'maintainMemoryEmbeddings').mockResolvedValue(undefined)
  let captured: ReActOptions | undefined
  vi.mocked(ReActStrategy.prototype.run).mockImplementation(async function* (this: ReActStrategy, _prompt, ctx) {
    contexts.push(ctx)
    captured = (this as unknown as { options: ReActOptions }).options
    yield 'EXPLICIT MODE REPLY'
  })

  const response = await regenerate()
  expect(response.statusCode, response.body).toBe(200)
  expect(response.body).toContain('EXPLICIT MODE REPLY')
  // Automatic scopes stay empty; recallPolicy carries explicit-only bounds.
  expect(contexts[0].memoryScopes).toEqual([])
  expect(contexts[0].memoryPolicy).toMatchObject({
    mode: 'explicit',
    automaticScopes: [],
    recallPolicy: [
      { scope: 'session', origins: ['explicit'] },
      { scope: 'global', origins: ['explicit'] },
    ],
  })
  expect(factory.createToolRegistry).toHaveBeenCalledWith(expect.objectContaining({ memoryScope: 'off', memoryScopes: [] }))
  expect(memoryRuntime.buildMemoryRecallBlock).toHaveBeenCalledTimes(1)
  expect(vi.mocked(memoryRuntime.buildMemoryRecallBlock).mock.calls[0][3]).toEqual({
    sessionId,
    scopes: [],
    recallPolicy: [
      { scope: 'session', origins: ['explicit'] },
      { scope: 'global', origins: ['explicit'] },
    ],
  })
  expect(captured?.requestContext).toContain(recalled)
  expect(captured?.systemPrompt).not.toContain(recalled)
  await new Promise(resolve => setImmediate(resolve))
  expect(reserveSpy).not.toHaveBeenCalled()
  expect(memoryRuntime.extractAndStoreMemories).not.toHaveBeenCalled()
  expect(maintainSpy).not.toHaveBeenCalled()
})

it('skips both recall and extraction when mode is off and re-verifies auto write scope on tightening', async () => {
  vi.stubEnv('AUTH_ENABLED', 'false')
  await setMemoryPolicyPreferences(tenants[0], { mode: 'off' })
  const offResponse = await regenerate()
  expect(offResponse.statusCode).toBe(200)
  expect(memoryRuntime.buildMemoryRecallBlock).not.toHaveBeenCalled()
  expect(memoryRuntime.extractAndStoreMemories).not.toHaveBeenCalled()

  // Switch tenant[1] to auto with both global & session enabled; verifyWriteScope detects session tightening without redirecting to global.
  await setMemoryPolicyPreferences(tenants[1], { mode: 'auto', globalEnabled: true, sessionDefaultEnabled: true })
  await setSessionMemoryEnabled(tenants[1], sessionId, true, { allowPolicyMode: true })
  let capturedVerify: ((scope: 'global' | 'session') => Promise<boolean> | boolean) | undefined
  let capturedExclude: boolean | undefined
  vi.mocked(memoryRuntime.extractAndStoreMemories).mockImplementationOnce(async options => {
    capturedVerify = options.verifyWriteScope
    capturedExclude = options.excludeManagementTurns
    return { extracted: 0, stored: 0, errors: [] }
  })
  const autoResponse = await regenerate(tenants[1])
  expect(autoResponse.statusCode).toBe(200)
  await vi.waitFor(() => expect(capturedVerify).toBeDefined())
  expect(capturedExclude).toBe(true)
  expect(await capturedVerify!('session')).toBe(true)
  await setSessionMemoryEnabled(tenants[1], sessionId, false, { allowPolicyMode: true })
  expect(await capturedVerify!('session')).toBe(false)
  await setMemoryPolicyPreferences(tenants[1], { mode: 'explicit' })
  expect(await capturedVerify!('global')).toBe(false)
})
