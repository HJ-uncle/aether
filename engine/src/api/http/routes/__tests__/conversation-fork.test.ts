import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalSqliteProcessClient } from '../../../../storage/sqlite/local-process-client.js'
import * as database from '../../../../storage/sqlite/db.js'
import { rootRunStore } from '../../../../storage/root-runs/index.js'
import { createConversationHistory } from '../../../../storage/conversation/factory.js'
import { conversationRoutes } from '../conversation.js'
import type { Message } from '../../../../core/agent-context/types.js'
import { pino } from 'pino'
import { createAgentContext } from '../../../../core/agent-context/factory.js'
import { ToolRegistry } from '../../../../core/tool-registry/index.js'
import { ExecutionOwners } from '../../../../core/collaboration/execution-owner.js'
import { CollaborationRuntime } from '../../../../core/collaboration/runtime.js'
import { CollaborationStore } from '../../../../core/collaboration/store.js'
import { SessionStore } from '../../../../storage/session/index.js'
import { forkLineageStore } from '../../../../storage/session/fork-lineage.js'
import { ensureSessionToolkitsSchema, getSessionToolkits, persistSessionToolkits } from '../../../../storage/session/toolkits.js'
import { clearSecurityMode, getExplicitSecurityMode, setSecurityMode } from '../../../../security/policy-engine.js'
import { finalResults } from '../../../../storage/results/index.js'
import { sessionMediaAssets } from '../../../../storage/media-assets/index.js'
import { WorkspaceManager, workspaceManager } from '../../../../workspace/index.js'
import type { FinalResult } from '../../../../core/final-result.js'
import { closeMemoryDb, initMemoryDb } from '../../../../storage/memory/db.js'
import { MEMORY_SCHEMA } from '../../../../storage/memory/schema.js'
import { SQLiteMemoryManager } from '../../../../storage/memory/memory-manager.js'
import { getSessionMemorySettings, setMemoryPolicyPreferences, setSessionMemoryEnabled } from '../../../../storage/memory/settings.js'

const mocks = vi.hoisted(() => ({
  abort: vi.fn(),
  stop: vi.fn(),
  cancelChildren: vi.fn(),
  listChildren: vi.fn(),
  listChildSessions: vi.fn(),
  deleteChildren: vi.fn(),
  deleteAllChildren: vi.fn(),
}))

vi.mock('../chat.js', () => ({ abortActiveChat: mocks.abort, stopOwnedSession: mocks.stop }))
vi.mock('../subagent.js', () => ({ subagentRoutes: async () => {} }))
vi.mock('../../../../core/subagent/runner.js', () => ({
  getSubagentRunner: () => ({ cancelRunsForParent: mocks.cancelChildren }),
}))
vi.mock('../../../../core/subagent/store.js', () => ({
  getSubagentStore: () => ({
    listRunsForParent: mocks.listChildren,
    listHeadersForParentTools: async () => [],
    listChildSessionIds: mocks.listChildSessions,
    deleteRuns: mocks.deleteChildren,
    deleteRunsForParent: mocks.deleteAllChildren,
  }),
}))
vi.mock('../../../../core/subagent/projection.js', () => ({ projectPendingSubagents: async () => {} }))

const tenantId = 'fork-tenant'

async function ensureConversationsTable(db: LocalSqliteProcessClient) {
  await db.execute(`CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    conversation_id TEXT,
    message_id TEXT,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    reasoning_content TEXT,
    tool_call_id TEXT,
    tool_call_name TEXT,
    tool_name TEXT,
    tool_args TEXT,
    tokens INTEGER DEFAULT 0,
    token_usage TEXT,
    model_id TEXT,
    metadata TEXT,
    created_at INTEGER DEFAULT (unixepoch())
  )`)
}

describe.each(['jsonl', 'sqlite'] as const)('POST /conversation/fork (%s backend)', backend => {
  let fixture: string
  let db: LocalSqliteProcessClient
  let app: FastifyInstance
  let history: ReturnType<typeof createConversationHistory>
  let sourceSessionId: string
  const boundSessions: string[] = []

  beforeEach(async () => {
    sourceSessionId = `source-${randomUUID()}`
    fs.mkdirSync('.e2e-tmp', { recursive: true })
    fixture = fs.mkdtempSync(path.resolve(`.e2e-tmp/conversation-fork-${backend}-`))
    vi.stubEnv('DATA_DIR', path.join(fixture, 'agent.db'))
    vi.stubEnv('WORKSPACE_ROOT', path.join(fixture, 'workspaces'))
    vi.stubEnv('AETHER_DESKTOP_OWNED', '1')
    vi.stubEnv('AUTH_ENABLED', 'false')
    vi.stubEnv('HISTORY_BACKEND', backend)
    // Keep session scratch (and therefore attachment copies) inside this fixture so every case is isolated and cleaned up.
    const isolatedScratch = new WorkspaceManager(path.join(fixture, 'scratch-workspaces'))
    vi.spyOn(workspaceManager, 'getScratchDirectory').mockImplementation(context => isolatedScratch.getScratchDirectory(context))
    db = new LocalSqliteProcessClient({ url: `file:${path.join(fixture, 'agent.db').replace(/\\/g, '/')}` })
    vi.spyOn(database, 'getDb').mockImplementation(() => db)
    await ensureConversationsTable(db)
    for (const mock of Object.values(mocks)) mock.mockReset()
    mocks.listChildren.mockResolvedValue([])
    mocks.listChildSessions.mockResolvedValue([])
    mocks.deleteChildren.mockResolvedValue(undefined)
    mocks.deleteAllChildren.mockResolvedValue(undefined)
    mocks.cancelChildren.mockResolvedValue(undefined)
    history = createConversationHistory()
    app = Fastify()
    app.decorateRequest('authContext', null)
    app.addHook('onRequest', async request => {
      Object.assign(request, { authContext: { tenantId } })
    })
    await app.register(conversationRoutes)
    boundSessions.length = 0
  })

  afterEach(async () => {
    for (const sessionId of boundSessions) {
      clearSecurityMode(tenantId, sessionId)
      try { workspaceManager.clearBinding({ tenantId, sessionId }) } catch { /* ignore */ }
    }
    clearSecurityMode(tenantId, sourceSessionId)
    try { workspaceManager.clearBinding({ tenantId, sessionId: sourceSessionId }) } catch { /* ignore */ }
    await app?.close()
    await closeMemoryDb()
    if (db) expect((await db.closeWithReceipt()).healthy).toBe(true)
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    fs.rmSync(fixture, { recursive: true, force: true })
  })

  async function appendMsg(msg: Message & { conversationId?: string }, sid = sourceSessionId) {
    await history.append(msg, { tenantId, sessionId: sid })
  }

  function scratchFile(sessionId: string, relativePath: string) {
    return path.join(workspaceManager.getScratchDirectory({ tenantId, sessionId }), relativePath)
  }

  function writeScratchFile(sessionId: string, relativePath: string, bytes: Buffer | string) {
    const file = scratchFile(sessionId, relativePath)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, bytes)
    return file
  }

  function downloadLink(sessionId: string, relativePath: string) {
    const query = new URLSearchParams({ sessionId, path: relativePath }).toString()
    return `/api/v1/workspace/file/download?${query}`
  }

  function markdownLinks(content: string) {
    return new Map([...content.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)].map(match => [match[1], match[2]]))
  }

  function expectDownloadLink(href: string | undefined, expectedSessionId: string, expectedPath: string) {
    expect(href).toBeDefined()
    const url = new URL(href!, 'http://fixture.invalid')
    expect(url.pathname).toBe('/api/v1/workspace/file/download')
    expect(url.searchParams.get('sessionId')).toBe(expectedSessionId)
    expect(url.searchParams.get('path')).toBe(expectedPath)
  }

  async function seedCompletedTurn(opts: {
    sessionId?: string
    userText: string
    assistantText: string
    withTool?: boolean
    modelId?: string
    createdAt?: number
    userAttachments?: Array<{ name: string; type?: string }>
    beforeAnswer?: (run: { runId: string; turnId: string }) => Promise<void>
  }) {
    const sid = opts.sessionId ?? sourceSessionId
    const baseTime = opts.createdAt ?? Date.now()
    const run = await rootRunStore.create(tenantId, sid, opts.modelId ?? 'gpt-4.1', [], {
      model: opts.modelId ?? 'gpt-4.1',
      thinkingMode: 'medium',
      toolkits: ['agent-management'],
    })
    await appendMsg({
      id: run.userMessageId,
      role: 'user',
      content: opts.userText,
      modelInputContent: `provider:${opts.userText}`,
      tokens: 10,
      createdAt: baseTime,
      conversationId: run.turnId,
      metadata: {
        rootRunId: run.runId,
        turnId: run.turnId,
        ...(opts.userAttachments ? { attachments: opts.userAttachments } : {}),
      },
    }, sid)

    let toolCallId: string | undefined
    if (opts.withTool) {
      toolCallId = `call_${randomUUID().slice(0, 8)}`
      await appendMsg({
        id: randomUUID(),
        role: 'assistant',
        content: '',
        reasoningContent: 'thinking before tool',
        toolCall: { id: toolCallId, name: 'read_file', args: { path: 'README.md' }, thoughtSignature: 'sig-xyz' },
        tokens: 12,
        createdAt: baseTime + 10,
        conversationId: run.turnId,
        modelId: opts.modelId ?? 'gpt-4.1',
        metadata: { rootRunId: run.runId, turnId: run.turnId, attemptId: run.attemptId, assistantSegmentId: run.assistantMessageId },
      }, sid)
      await appendMsg({
        id: `tool-result:${run.runId}:${toolCallId}`,
        role: 'tool',
        toolCallId,
        toolName: 'read_file',
        content: 'README contents',
        tokens: 15,
        createdAt: baseTime + 20,
        conversationId: run.turnId,
        metadata: { rootRunId: run.runId, turnId: run.turnId, success: true },
      }, sid)
    }

    await opts.beforeAnswer?.(run)
    await appendMsg({
      id: run.assistantMessageId,
      role: 'assistant',
      content: opts.assistantText,
      reasoningContent: 'final thought',
      tokens: 20,
      usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
      createdAt: baseTime + 30,
      conversationId: run.turnId,
      modelId: opts.modelId ?? 'gpt-4.1',
      metadata: { rootRunId: run.runId, turnId: run.turnId, attemptId: run.attemptId, assistantSegmentId: run.assistantMessageId },
    }, sid)

    const finished = await rootRunStore.update(tenantId, run.runId, {
      status: 'succeeded',
      actualModelId: opts.modelId ?? 'gpt-4.1',
      finishedAt: baseTime + 35,
    })
    return { run: finished!, toolCallId }
  }

  it('forks a mid-conversation turn with tool calls, preserves provider fields, remaps all IDs, and leaves source untouched', async () => {
    const t1 = await seedCompletedTurn({ userText: 'turn 1 question', assistantText: 'turn 1 answer', withTool: true, createdAt: 1_700_000_000_000 })
    const t2 = await seedCompletedTurn({ userText: 'turn 2 question', assistantText: 'turn 2 answer', createdAt: 1_700_000_001_000 })
    const t3 = await seedCompletedTurn({ userText: 'turn 3 question', assistantText: 'turn 3 answer', createdAt: 1_700_000_002_000 })
    // Bind source metadata: agent binding, toolkits, security mode, workspace
    const sessionStore = new SessionStore()
    await sessionStore.bindAgent(sourceSessionId, tenantId, 'agent-alpha', { customTag: 'v1' })
    await ensureSessionToolkitsSchema(db)
    await persistSessionToolkits(db, tenantId, sourceSessionId, { toolkits: ['agent-management', 'automation'] })
    setSecurityMode(tenantId, sourceSessionId, 'full-access')
    const projectDir = path.join(fixture, 'project-a')
    fs.mkdirSync(projectDir, { recursive: true })
    workspaceManager.bind({ tenantId, sessionId: sourceSessionId }, projectDir)

    const targetSessionId = `work-${randomUUID()}`
    boundSessions.push(targetSessionId)

    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: {
        sourceSessionId,
        targetSessionId,
        anchorMessageId: t2.run.assistantMessageId,
        anchorTurnId: t2.run.turnId,
        anchorRunId: t2.run.runId,
      },
    })
    expect(res.statusCode).toBe(201)
    const body = res.json()
    expect(body.code).toBe(200)
    expect(body.data.sessionId).toBe(targetSessionId)
    expect(body.data.sourceSessionId).toBe(sourceSessionId)
    expect(body.data.copiedMessages).toBe(6) // turn1: user + toolCall + tool + assistant (4) + turn2: user + assistant (2)
    expect(body.data.copiedRuns).toBe(2)
    expect(body.data.compacted).toBe(false)
    expect(body.data.anchor.assistantMessageId).toBe(t2.run.assistantMessageId)
    expect(body.data.anchor.mappedAssistantMessageId).not.toBe(t2.run.assistantMessageId)
    expect(body.data.anchor.mappedTurnId).not.toBe(t2.run.turnId)
    expect(body.data.anchor.mappedRunId).not.toBe(t2.run.runId)
    expect(body.data.workspaceRoot).toBeTruthy()
    expect(body.data.modelId).toBe('gpt-4.1')

    // Verify forked history contents & ID isolation
    const sourceHistory = await history.getFullHistory({ tenantId, sessionId: sourceSessionId })
    const forkedHistory = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
    expect(sourceHistory).toHaveLength(8) // t1(4) + t2(2) + t3(2) untouched
    expect(forkedHistory).toHaveLength(6)
    expect(forkedHistory.some(m => typeof m.content === 'string' && m.content.includes('turn 3'))).toBe(false)

    // Verify provider-specific fields preserved
    expect(forkedHistory[0].modelInputContent).toBe('provider:turn 1 question')
    expect(forkedHistory[1].toolCall?.thoughtSignature).toBe('sig-xyz')
    expect(forkedHistory[1].reasoningContent).toBe('thinking before tool')
    // Paired toolCall.id and toolCallId remapped identically and distinct from source
    expect(forkedHistory[1].toolCall?.id).toBeTruthy()
    expect(forkedHistory[1].toolCall?.id).not.toBe(t1.toolCallId)
    expect(forkedHistory[2].toolCallId).toBe(forkedHistory[1].toolCall?.id)

    // Every message ID and conversationId is disjoint from source
    const sourceMsgIds = new Set(sourceHistory.map(m => m.id))
    for (const msg of forkedHistory) {
      expect(sourceMsgIds.has(msg.id)).toBe(false)
    }

    // Verify root runs cloned and isolated
    const forkedRuns = await rootRunStore.list(tenantId, targetSessionId)
    expect(forkedRuns).toHaveLength(2)
    expect(forkedRuns[0].runId).not.toBe(t1.run.runId)
    expect(forkedRuns[1].runId).toBe(body.data.anchor.mappedRunId)
    expect(forkedRuns[1].assistantMessageId).toBe(body.data.anchor.mappedAssistantMessageId)
    expect(forkedRuns[1].turnId).toBe(body.data.anchor.mappedTurnId)

    // Verify copied metadata
    const targetBinding = await sessionStore.getBinding(targetSessionId, tenantId)
    expect(targetBinding).toEqual({ agentId: 'agent-alpha', metadata: { customTag: 'v1' } })
    expect(await getSessionToolkits(tenantId, targetSessionId, db)).toEqual(['agent-management', 'automation'])
    expect(getExplicitSecurityMode(tenantId, targetSessionId)).toBe('full-access')
    expect(workspaceManager.getBoundDirectory({ tenantId, sessionId: targetSessionId })).toBe(
      workspaceManager.getBoundDirectory({ tenantId, sessionId: sourceSessionId }),
    )

    // Deleting source session must not affect forked session
    const delRes = await app.inject({ method: 'DELETE', url: `/conversation/history?sessionId=${encodeURIComponent(sourceSessionId)}` })
    expect(delRes.statusCode).toBe(200)
    const forkedAfterSourceDelete = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
    expect(forkedAfterSourceDelete).toHaveLength(6)
    expect((await rootRunStore.list(tenantId, targetSessionId))).toHaveLength(2)
  })

  it('keeps peer identity across forks and repairs UUID receipts without promoting pasted envelopes', async () => {
    const createdAt = Date.now()
    const envelope = '[对等 Agent 消息]\n{"sender":"child:a","invocation":"inv-a","messageId":"mail"}\n\n收到'
    const receipt = { version: 1, messageId: 'mail', rootRunId: 'ancestor', recipientInvocationRunId: 'rootinv:r' }
    const modern = { ...receipt, source: 'peer-agent', kind: 'peer_message', senderParticipantId: 'child:a',
      senderInvocationRunId: 'inv-a', recipientParticipantId: 'root:ancestor' }
    const { run } = await seedCompletedTurn({ userText: envelope, assistantText: 'done', createdAt,
      beforeAnswer: async ({ runId, turnId }) => {
        const scope = { rootRunId: runId, turnId }
        const frames = [
          { id: 'peer:original', metadata: { ...scope, collaborationDelivery: { ...modern, rootRunId: runId, recipientParticipantId: `root:${runId}` } } },
          { id: randomUUID(), metadata: { collaborationDelivery: receipt } },
          { id: randomUUID(), metadata: { ...scope, collaborationDelivery: { ...receipt, messageId: 'different' } } },
          { id: randomUUID(), metadata: { ...scope, collaborationDelivery: { ...receipt, source: 'user-controller' } } },
          { id: randomUUID(), metadata: { ...scope, collaborationDelivery: { ...receipt, recipientInvocationRunId: '' } } },
          { id: randomUUID(), metadata: { ...scope, collaborationDelivery: { ...receipt, extra: true } } },
          { id: randomUUID(), metadata: { ...scope, collaborationDelivery: { ...modern, senderInvocationRunId: 'inv-b' } } },
          { id: randomUUID(), metadata: { ...scope, collaborationDelivery: { ...modern, recipientParticipantId: '' } } },
          { id: randomUUID(), metadata: { ...scope, collaborationDelivery: modern } },
          { id: randomUUID(), metadata: { ...scope, collaborationDelivery: { ...modern, recipientParticipantId: 'root:other' } } },
          { id: randomUUID(), content: envelope.replace('child:a', 'root:a'), metadata: { ...scope, collaborationDelivery: { ...modern, senderParticipantId: 'root:a' } } },
        ]
        for (const [i, frame] of frames.entries()) {
          await appendMsg({ content: envelope, ...frame, role: 'user', conversationId: turnId, createdAt: createdAt + i + 1 })
        }
      } })
    const origins = async (sessionId: string) => (await history.getDisplayHistory!({ tenantId, sessionId })).turns.map(turn => turn.origin)
    const expected = ['human', 'peer', 'peer', 'human', 'human', 'human', 'human', 'human', 'human', 'peer', 'human', 'human']
    expect(await origins(sourceSessionId)).toEqual(expected)
    let previous = sourceSessionId, anchorMessageId = run.assistantMessageId
    for (const targetSessionId of [randomUUID(), randomUUID()]) {
      const res = await app.inject({ method: 'POST', url: '/conversation/fork',
        payload: { sourceSessionId: previous, targetSessionId, anchorMessageId } })
      expect(res.statusCode).toBe(201)
      const { mappedRunId, mappedAssistantMessageId } = res.json().data.anchor
      const rows = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
      const source = await history.getFullHistory({ tenantId, sessionId: previous })
      expect(await origins(targetSessionId)).toEqual(expected)
      expect(rows.filter(row => row.id?.startsWith('peer:'))).toEqual([rows[1], rows[2], rows[9]])
      for (const i of [1, 2, 9]) {
        expect(rows[i].id).not.toBe(source[i].id)
        expect(rows[i].content).toBe(envelope)
        expect(rows[i].metadata.rootRunId).toBe(mappedRunId)
        expect(rows[i].metadata.collaborationDelivery).toEqual(i === 2
          ? { ...receipt, rootRunId: mappedRunId }
          : { ...modern, rootRunId: mappedRunId, recipientParticipantId: `root:${mappedRunId}` })
      }
      expect(rows[4].metadata.collaborationDelivery).toEqual({ ...receipt, source: 'user-controller' })
      expect(rows[10].metadata.collaborationDelivery).toEqual({ ...modern, recipientParticipantId: 'root:other' })
      previous = targetSessionId
      anchorMessageId = mappedAssistantMessageId
    }
    expect((await history.getFullHistory({ tenantId, sessionId: sourceSessionId }))[2].metadata.collaborationDelivery).toEqual(receipt)
  })

  it('allows forking an earlier completed turn while a later turn in source is still running', async () => {
    const t1 = await seedCompletedTurn({ userText: 'first', assistantText: 'first done', createdAt: 1_700_000_000_000 })
    // Create an active running turn in source
    const activeRun = await rootRunStore.create(tenantId, sourceSessionId, 'gpt-4.1', [], { model: 'gpt-4.1' })
    await appendMsg({
      id: activeRun.userMessageId,
      role: 'user',
      content: 'in progress prompt',
      createdAt: 1_700_000_005_000,
      conversationId: activeRun.turnId,
    })

    const targetSessionId = `work-${randomUUID()}`
    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: {
        sourceSessionId,
        targetSessionId,
        anchorMessageId: t1.run.assistantMessageId,
      },
    })
    expect(res.statusCode).toBe(201)
    expect(res.json().data.copiedMessages).toBe(2)
    expect(res.json().data.copiedRuns).toBe(1)

    // Source active run remains running and untouched
    const sourceRuns = await rootRunStore.list(tenantId, sourceSessionId)
    expect(sourceRuns.find(r => r.runId === activeRun.runId)?.status).toBe('running')
    expect(mocks.stop).not.toHaveBeenCalled()
  })

  it('rejects unfinished, failed, non-assistant, conflicting, missing, and duplicate target requests', async () => {
    const t1 = await seedCompletedTurn({ userText: 'ok', assistantText: 'done', createdAt: 1_700_000_000_000 })
    const failedRun = await rootRunStore.create(tenantId, sourceSessionId, 'gpt-4.1', [], { model: 'gpt-4.1' })
    await appendMsg({ id: failedRun.userMessageId, role: 'user', content: 'fail me', createdAt: 1_700_000_001_000, conversationId: failedRun.turnId })
    await appendMsg({ id: failedRun.assistantMessageId, role: 'assistant', content: 'partial', createdAt: 1_700_000_001_010, conversationId: failedRun.turnId })
    await rootRunStore.update(tenantId, failedRun.runId, { status: 'failed' })

    // Missing anchor fields -> 400
    expect((await app.inject({ method: 'POST', url: '/conversation/fork', payload: { sourceSessionId } })).statusCode).toBe(400)
    // User message anchor -> 400
    expect((await app.inject({ method: 'POST', url: '/conversation/fork', payload: { sourceSessionId, anchorMessageId: t1.run.userMessageId } })).statusCode).toBe(400)
    // Conflicting anchorMessageId & anchorRunId -> 400
    expect((await app.inject({ method: 'POST', url: '/conversation/fork', payload: { sourceSessionId, anchorMessageId: t1.run.assistantMessageId, anchorRunId: failedRun.runId } })).statusCode).toBe(400)
    // Failed anchor -> 409
    expect((await app.inject({ method: 'POST', url: '/conversation/fork', payload: { sourceSessionId, anchorMessageId: failedRun.assistantMessageId } })).statusCode).toBe(409)
    // Unknown source -> 404
    expect((await app.inject({ method: 'POST', url: '/conversation/fork', payload: { sourceSessionId: 'nope', anchorMessageId: 'x' } })).statusCode).toBe(404)
    // Existing target -> 409
    const existingTarget = `work-${randomUUID()}`
    await seedCompletedTurn({ sessionId: existingTarget, userText: 'occupied', assistantText: 'occupied', createdAt: 1_700_000_002_000 })
    expect((await app.inject({ method: 'POST', url: '/conversation/fork', payload: { sourceSessionId, targetSessionId: existingTarget, anchorMessageId: t1.run.assistantMessageId } })).statusCode).toBe(409)
  })

  it('handles compaction boundaries: allows both pre-compaction (from archive) and post-compaction (with summary) anchors', async () => {
    const t1 = await seedCompletedTurn({ userText: 'old turn 1', assistantText: 'old reply 1', createdAt: 1_700_000_000_000 })
    const t2 = await seedCompletedTurn({ userText: 'old turn 2', assistantText: 'old reply 2', createdAt: 1_700_000_001_000 })
    const t3 = await seedCompletedTurn({ userText: 'recent turn 3', assistantText: 'recent reply 3', createdAt: 1_700_000_002_000 })
    await seedCompletedTurn({ userText: 'recent turn 4', assistantText: 'recent reply 4', createdAt: 1_700_000_003_000 })

    await history.compress(
      { tenantId, sessionId: sourceSessionId },
      async () => 'Compacted earlier turns summary',
      4, // keep last 4 messages (t3 + t4), summarize t1 + t2
    )

    // Pre-compaction anchor: JSONL retains full append-only archive so it forks cleanly;
    // SQLite physically purges summarized rows during compress() so it still rejects with 409.
    const preTargetSessionId = `work-${randomUUID()}`
    const preRes = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: {
        sourceSessionId,
        targetSessionId: preTargetSessionId,
        anchorMessageId: t1.run.assistantMessageId,
      },
    })
    if (backend === 'jsonl') {
      expect(preRes.statusCode).toBe(201)
      expect(preRes.json().data.compacted).toBe(false)
      const preHistory = await history.getFullHistory({ tenantId, sessionId: preTargetSessionId })
      expect(preHistory.map(m => ({ role: m.role, content: m.content }))).toEqual([
        { role: 'user', content: 'old turn 1' },
        { role: 'assistant', content: 'old reply 1' },
      ])

      // Pre-compaction anchor by anchorRunId only also succeeds from archive up to t2
      const preRunTargetSessionId = `work-${randomUUID()}`
      const preRunRes = await app.inject({
        method: 'POST',
        url: '/conversation/fork',
        payload: {
          sourceSessionId,
          targetSessionId: preRunTargetSessionId,
          anchorRunId: t2.run.runId,
        },
      })
      expect(preRunRes.statusCode).toBe(201)
      expect(preRunRes.json().data.compacted).toBe(false)
      const preRunHistory = await history.getFullHistory({ tenantId, sessionId: preRunTargetSessionId })
      expect(preRunHistory.map(m => ({ role: m.role, content: m.content }))).toEqual([
        { role: 'user', content: 'old turn 1' },
        { role: 'assistant', content: 'old reply 1' },
        { role: 'user', content: 'old turn 2' },
        { role: 'assistant', content: 'old reply 2' },
      ])
    } else {
      expect(preRes.statusCode).toBe(409)
      expect(preRes.json().data?.code).toBe('ANCHOR_BEFORE_COMPACTION')
    }

    // Post-compaction anchor succeeds and preserves the summary system message
    const targetSessionId = `work-${randomUUID()}`
    const postRes = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: {
        sourceSessionId,
        targetSessionId,
        anchorMessageId: t3.run.assistantMessageId,
      },
    })
    expect(postRes.statusCode).toBe(201)
    expect(postRes.json().data.compacted).toBe(true)
    const forkedHistory = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
    expect(forkedHistory[0].role).toBe('system')
    expect(forkedHistory[0].metadata?.isCompactSummary).toBe(true)
    expect(String(forkedHistory[0].content)).toContain('Compacted earlier turns summary')
    expect(forkedHistory.some(m => m.content === 'recent reply 3')).toBe(true)
    expect(forkedHistory.some(m => m.content === 'recent reply 4')).toBe(false)
  })

  if (backend === 'jsonl') {
    it('keeps compact model context separate from full archive, media and links through repeated forks', async () => {
      const name = '.ae/attachments/early.txt'
      writeScratchFile(sourceSessionId, name, 'original bytes')
      const media = await sessionMediaAssets.ingestBuffer(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'), {
        tenantId, sessionId: sourceSessionId, kind: 'image', role: 'generated', name: 'source.png', mimeType: 'image/png',
      })
      const attachment = { name, type: 'text/plain', mediaAssetId: media.assetId }
      await seedCompletedTurn({ userText: `first [file](${downloadLink(sourceSessionId, name)})`, assistantText: 'first answer', userAttachments: [attachment], withTool: true })
      const second = await seedCompletedTurn({ userText: 'second', assistantText: 'second answer' })
      await seedCompletedTurn({ userText: 'later', assistantText: 'later answer' })
      await history.compress({ tenantId, sessionId: sourceSessionId }, async () => 'earlier summary', 4)
      let parent = sourceSessionId, anchor = second.run.assistantMessageId
      for (let i = 0; i < 2; i++) {
        const response = await app.inject({ method: 'POST', url: '/conversation/fork', payload: { sourceSessionId: parent, anchorMessageId: anchor } })
        expect(response.statusCode, response.body).toBe(201)
        const data = response.json().data
        expect(data).toMatchObject({ inheritedTurnCount: 2, copiedRuns: 2, compacted: true })
        const ctx = { tenantId, sessionId: data.sessionId }
        const projection = await history.getFullHistory(ctx)
        expect(projection.map(m => m.content)).toEqual(['【历史上下文摘要】earlier summary', 'second', 'second answer'])
        const archive = (await history.getArchive!(ctx)).messages
        expect(archive.map(m => m.content)).toEqual([`first [file](${downloadLink(data.sessionId, name)})`, '', 'README contents', 'first answer', 'second', 'second answer'])
        expect(archive[0].modelInputContent).toBe(`provider:${archive[0].content}`)
        expect(archive[1].toolCall?.id).toBe(archive[2].toolCallId)
        expect(fs.readFileSync(scratchFile(data.sessionId, name), 'utf8')).toBe('original bytes')
        const [file] = archive[0].metadata!.attachments as Array<{ mediaAssetId: string }>
        expect(file.mediaAssetId).not.toBe(media.assetId)
        expect(await sessionMediaAssets.getById(tenantId, data.sessionId, file.mediaAssetId)).toMatchObject({ sha256: media.sha256 })
        const display = await app.inject(`/conversation/display?sessionId=${data.sessionId}&initialDisplay=1&limit=1`)
        expect(display.statusCode, display.body).toBe(200)
        expect(display.json().data.turns).toHaveLength(2)
        parent = data.sessionId
        anchor = data.anchor.mappedAssistantMessageId
      }
    })

    it('keeps micro-cleared tool results readable in the archive but not in the model projection', async () => {
      const turn = await seedCompletedTurn({ userText: 'read', assistantText: 'done', withTool: true })
      await history.microCompactToolResults!({ tenantId, sessionId: sourceSessionId }, { keepRecent: 0 })
      const response = await app.inject({ method: 'POST', url: '/conversation/fork', payload: { sourceSessionId, anchorRunId: turn.run.runId } })
      expect(response.statusCode, response.body).toBe(201)
      const ctx = { tenantId, sessionId: response.json().data.sessionId }
      expect((await history.getFullHistory(ctx))[2].content).toBe('[tool result cleared]')
      expect((await history.getArchive!(ctx)).messages[2].content).toBe('README contents')
    })

    async function legacyBranch() {
      const name = '.ae/attachments/missing.txt'
      writeScratchFile(sourceSessionId, name, 'inherited bytes')
      await seedCompletedTurn({ userText: `first [file](${downloadLink(sourceSessionId, name)})`, assistantText: 'first answer', withTool: true, userAttachments: [{ name }] })
      const second = await seedCompletedTurn({ userText: 'second', assistantText: 'second answer' })
      await seedCompletedTurn({ userText: 'after anchor', assistantText: 'not inherited' })
      const sessionId = `work-${randomUUID()}`
      const ctx = { tenantId, sessionId }
      const source = await history.getFullHistory({ tenantId, sessionId: sourceSessionId })
      const mappedTurnId = randomUUID(), mappedAssistantMessageId = randomUUID(), mappedRunId = randomUUID()
      const suffix = source.slice(4, 6).map(m => ({ ...m, id: m.role === 'user' ? randomUUID() : mappedAssistantMessageId,
        conversationId: mappedTurnId, metadata: { turnId: mappedTurnId, rootRunId: mappedRunId } }))
      await history.writeForkedSession!(ctx, [{ role: 'system', content: 'legacy summary', metadata: { isCompactSummary: true } }, ...suffix])
      await forkLineageStore.record(tenantId, { sessionId, sourceSessionId, sourceTurnId: second.run.turnId, sourceRunId: second.run.runId,
        sourceAssistantMessageId: second.run.assistantMessageId, mappedTurnId, mappedRunId, mappedAssistantMessageId,
        inheritedSeqWatermark: 3, inheritedTurnCount: 1, forkedAt: Date.now() })
      const tail = await seedCompletedTurn({ sessionId, userText: 'branch follow-up', assistantText: 'branch result' })
      return { ctx, sessionId, name, tail, mappedAssistantMessageId }
    }

    it('repairs a legacy fork once on concurrent reopens, preserving its new run, anchor, IDs and projection', async () => {
      const { ctx, sessionId, name, tail, mappedAssistantMessageId } = await legacyBranch()
      const before = await history.getFullHistory(ctx)
      const displays = await Promise.all([1, 2].map(() => app.inject(`/conversation/display?sessionId=${sessionId}&limit=10`)))
      for (const display of displays) {
        expect(display.statusCode, display.body).toBe(200)
        expect(display.json().data.turns).toHaveLength(3)
      }
      const archive = (await history.getArchive!(ctx)).messages
      expect(archive.map(m => m.content)).toEqual([`first [file](${downloadLink(sessionId, name)})`, '', 'README contents', 'first answer', 'second', 'second answer', 'branch follow-up', 'branch result'])
      expect(archive[5].id).toBe(mappedAssistantMessageId)
      expect(archive[7].id).toBe(tail.run.assistantMessageId)
      expect(fs.readFileSync(scratchFile(sessionId, name), 'utf8')).toBe('inherited bytes')
      const model = (messages: Message[]) => messages.map(({ id, role, content }) => ({ id, role, content }))
      expect(model(await history.getFullHistory(ctx))).toEqual(model(before))
      expect((await rootRunStore.latest(tenantId, sessionId))!.runId).toBe(tail.run.runId)
      expect(await forkLineageStore.getOrigin(tenantId, sessionId)).toMatchObject({ inheritedTurnCount: 2, inheritedSeqWatermark: 7 })
      expect(await forkLineageStore.pendingArchive(tenantId, sessionId)).toBeNull()
      const result = await app.inject({ method: 'POST', url: '/conversation/fork', payload: { sourceSessionId: sessionId, anchorMessageId: archive[3].id } })
      expect(result.statusCode, result.body).toBe(201)
      expect(result.json().data.inheritedTurnCount).toBe(1)
    })

    it('repairs early assistant-only forks using the existing run and user identity', async () => {
      const old = await seedCompletedTurn({ userText: 'before', assistantText: 'early answer' })
      const split = await seedCompletedTurn({ userText: 'split prompt', assistantText: 'split result', withTool: true })
      const sessionId = `work-${randomUUID()}`, ctx = { tenantId, sessionId }
      const mapped = await rootRunStore.create(tenantId, sessionId, 'fixture', [], {})
      await rootRunStore.update(tenantId, mapped.runId, { status: 'succeeded' })
      const source = (await history.getFullHistory({ tenantId, sessionId: sourceSessionId })).at(-1)!
      await history.writeForkedSession!(ctx, [
        { role: 'system', content: 'summary before result', metadata: { isCompactSummary: true } },
        { ...source, id: mapped.assistantMessageId, conversationId: mapped.turnId, metadata: { rootRunId: mapped.runId, turnId: mapped.turnId } },
      ])
      await forkLineageStore.record(tenantId, { sessionId, sourceSessionId, sourceTurnId: split.run.turnId, sourceRunId: split.run.runId,
        sourceAssistantMessageId: split.run.assistantMessageId, mappedTurnId: mapped.turnId, mappedRunId: mapped.runId,
        mappedAssistantMessageId: mapped.assistantMessageId, inheritedSeqWatermark: 2, inheritedTurnCount: 0, forkedAt: Date.now() })
      const response = await app.inject(`/conversation/display?sessionId=${sessionId}&limit=10`)
      expect(response.json().data.turns).toHaveLength(2)
      const archive = (await history.getArchive!(ctx)).messages
      expect(archive.map(m => m.content)).toEqual(['before', 'early answer', 'split prompt', '', 'README contents', 'split result'])
      expect(archive[0].id).not.toBe(old.run.userMessageId)
      expect(archive[2].id).toBe(mapped.userMessageId)
      expect(archive.slice(2).every(msg => msg.metadata?.rootRunId === mapped.runId)).toBe(true)
      expect(await rootRunStore.list(tenantId, sessionId)).toHaveLength(2)
      expect((await history.getFullHistory(ctx)).map(m => m.content)).toEqual(['【历史上下文摘要】summary before result', 'split result'])
    })

    it('finishes interrupted bookkeeping without duplicating the prefix or copied runs', async () => {
      const { sessionId } = await legacyBranch()
      vi.spyOn(forkLineageStore, 'completeArchive').mockRejectedValueOnce(new Error('interrupted'))
      const first = await app.inject(`/conversation/display?sessionId=${sessionId}`)
      expect(first.json().data.turns).toHaveLength(3)
      expect(await forkLineageStore.pendingArchive(tenantId, sessionId)).not.toBeNull()
      const retry = await app.inject(`/conversation/display?sessionId=${sessionId}`)
      expect(retry.json().data.turns).toHaveLength(3)
      expect(await forkLineageStore.pendingArchive(tenantId, sessionId)).toBeNull()
      expect(await forkLineageStore.getOrigin(tenantId, sessionId)).toMatchObject({ inheritedTurnCount: 2, inheritedSeqWatermark: 7 })
      expect(await rootRunStore.list(tenantId, sessionId)).toHaveLength(2)
    })

    it('leaves an unverifiable legacy branch alone when its source is missing', async () => {
      const { ctx, sessionId, name } = await legacyBranch()
      const before = await history.getArchive!(ctx)
      await history.clear({ tenantId, sessionId: sourceSessionId })
      const response = await app.inject(`/conversation/display?sessionId=${sessionId}`)
      expect(response.statusCode, response.body).toBe(200)
      expect((await history.getArchive!(ctx)).messages).toEqual(before.messages)
      expect(fs.existsSync(scratchFile(sessionId, name))).toBe(false)
    })

    it('does not overwrite an existing attachment or lose later work when old-branch repair fails', async () => {
      const { ctx, sessionId, name } = await legacyBranch()
      const own = writeScratchFile(sessionId, name, 'branch bytes')
      const before = (await history.getArchive!(ctx)).messages
      const response = await app.inject(`/conversation/display?sessionId=${sessionId}`)
      expect(response.statusCode).toBe(200)
      expect((await history.getArchive!(ctx)).messages).toEqual(before)
      expect(fs.readFileSync(own, 'utf8')).toBe('branch bytes')
      expect(await rootRunStore.list(tenantId, sessionId)).toHaveLength(1)
      expect(await forkLineageStore.pendingArchive(tenantId, sessionId)).not.toBeNull()
      fs.writeFileSync(own, 'inherited bytes')
      const retry = await app.inject(`/conversation/archive?sessionId=${sessionId}`)
      expect(retry.statusCode, retry.body).toBe(200)
      expect((await history.getArchive!(ctx)).messages).toHaveLength(8)
    })
  }

  it('clones final results and session media assets so forked session can authorize and read deliverables', async () => {
    const pngBytes = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      Buffer.from('fake-png-payload-bytes'),
    ])
    const uploaded = await sessionMediaAssets.ingestBuffer(pngBytes, {
      tenantId,
      sessionId: sourceSessionId,
      kind: 'image',
      role: 'generated',
      name: 'diagram.png',
      mimeType: 'image/png',
    })
    const run = await rootRunStore.create(tenantId, sourceSessionId, 'gpt-4.1', [], { model: 'gpt-4.1' })
    const sourceAssetId = randomUUID()
    const finalResult: FinalResult = {
      schemaVersion: 1,
      sessionId: sourceSessionId,
      turnId: run.turnId,
      runId: run.runId,
      assistantMessageId: run.assistantMessageId,
      text: 'Here is the deliverable',
      items: [{
        id: sourceAssetId,
        assetId: sourceAssetId,
        name: 'diagram.png',
        path: 'diagram.png',
        mimeType: 'image/png',
        size: pngBytes.length,
        sha256: createHash('sha256').update(pngBytes).digest('hex'),
        kind: 'image',
        mediaAssetId: uploaded.assetId,
      }],
      publishedAt: Date.now(),
    }
    await appendMsg({ id: run.userMessageId, role: 'user', content: 'make a diagram', createdAt: 1_700_000_000_000, conversationId: run.turnId })
    await appendMsg({
      id: run.assistantMessageId,
      role: 'assistant',
      content: 'Here is the deliverable',
      createdAt: 1_700_000_000_010,
      conversationId: run.turnId,
      metadata: { rootRunId: run.runId, turnId: run.turnId, attemptId: run.attemptId, finalResult },
    })
    const storedRun = await rootRunStore.get(tenantId, run.runId)
    await finalResults.insertClonedManifest(tenantId, sourceSessionId, run.runId, run.turnId, storedRun!.attemptId, finalResult)
    await rootRunStore.update(tenantId, run.runId, { status: 'succeeded' })

    const targetSessionId = `work-${randomUUID()}`
    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: run.assistantMessageId },
    })
    expect(res.statusCode).toBe(201)

    const forkedHistory = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
    const assistant = forkedHistory.find(m => m.role === 'assistant')!
    const clonedFinal = assistant.metadata?.finalResult as FinalResult
    expect(clonedFinal.sessionId).toBe(targetSessionId)
    expect(clonedFinal.runId).toBe(res.json().data.anchor.mappedRunId)
    expect(clonedFinal.items[0].assetId).not.toBe(sourceAssetId)
    expect(clonedFinal.items[0].mediaAssetId).not.toBe(uploaded.assetId)

    const readBack = await finalResults.readAsset(tenantId, targetSessionId, clonedFinal.runId, clonedFinal.items[0].assetId, history)
    expect(Buffer.from(readBack.content, 'base64').equals(pngBytes)).toBe(true)
  })

  it('keeps a published storyboard and its confirmed sources local through two successive forks', async () => {
    const workspace = path.join(fixture, 'storyboard')
    fs.mkdirSync(workspace)
    workspaceManager.bind({ tenantId, sessionId: sourceSessionId }, workspace)
    const run = await rootRunStore.create(tenantId, sourceSessionId, 'image', [workspace], {})
    const { SubagentStore } = await vi.importActual<typeof import('../../../../core/subagent/store.js')>('../../../../core/subagent/store.js')
    const owners = new ExecutionOwners(db, new CollaborationRuntime(new CollaborationStore(db), new SubagentStore(db)))
    const controller = new AbortController()
    const stored = (await rootRunStore.get(tenantId, run.runId))!
    const owner = await owners.admitRoot({ tenantId, rootRunId: run.runId, rootAttemptId: stored.attemptId, controller })
    const ctx = createAgentContext({
      tenantId, sessionId: sourceSessionId, workspacePaths: [workspace], projectRoot: workspace,
      scratchDir: scratchFile(sourceSessionId, ''), tools: new ToolRegistry(), history, logger: pino({ level: 'silent' }),
      executionOwner: owner, signal: controller.signal, rootRunId: run.runId, turnId: run.turnId,
      conversationId: run.turnId, assistantMessageId: run.assistantMessageId,
    })
    // Identical bytes are intentional: only explicit locators can distinguish the three images.
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z9Y8AAAAASUVORK5CYII=', 'base64')
    const attachmentId = randomUUID()
    const sourceAttachment = { messageId: run.userMessageId, attachmentId }
    const original = { name: '.ae/attachments/ref.png', type: 'image/png', attachmentId }
    writeScratchFile(sourceSessionId, original.name, bytes)
    await appendMsg({
      id: run.userMessageId, role: 'user', content: 'draw two frames', conversationId: run.turnId,
      metadata: { rootRunId: run.runId, turnId: run.turnId, attachments: [original] },
    })
    const plan = [{ prompt: 'opening' }, { prompt: 'continuation', useLastImage: true }]
    const firstPath = path.join(workspace, 'first.png')
    const secondPath = path.join(workspace, 'second.png')
    fs.writeFileSync(firstPath, bytes)
    fs.writeFileSync(secondPath, bytes)
    await rootRunStore.reserveImageFrames(owner, 'draw', plan, 1, [{ sourceAttachment }])
    const first = await finalResults.appendGeneratedImage(ctx, { path: firstPath }, { index: 1, prompt: plan[0].prompt }, [
      { name: 'ref.png', bytes, mimeType: 'image/png', sourceAttachment },
    ])
    const sourceImage = { runId: run.runId, assetId: first.items[0].assetId }
    await rootRunStore.setImageFrame(owner, 1, 'succeeded', sourceImage.assetId)
    await rootRunStore.setImageFrame(owner, 2, 'running', undefined, undefined, [{ sourceImage }])
    const second = await finalResults.appendGeneratedImage(ctx, { path: secondPath }, { index: 2, prompt: plan[1].prompt }, [
      { name: 'first.png', bytes, mimeType: 'image/png', sourceImage },
    ])
    await rootRunStore.setImageFrame(owner, 2, 'succeeded', second.items[1].assetId)
    const published = (await finalResults.prepare(ctx, 'done', run.assistantMessageId, 'generated-image'))!
    await appendMsg({
      id: run.assistantMessageId, role: 'assistant', content: 'done', conversationId: run.turnId,
      metadata: { rootRunId: run.runId, turnId: run.turnId, attemptId: stored.attemptId, finalResult: published },
    })
    await rootRunStore.finishOwned(owner, { status: 'succeeded', stopReason: 'completed' })
    const foreign = { runId: randomUUID(), assetId: sourceImage.assetId }
    const missing = { runId: run.runId, assetId: randomUUID() }
    const userAttachments = [
      { name: 'first.png', sourceImage }, { name: 'ref.png', sourceAttachment },
      { name: 'foreign.png', sourceImage: foreign }, { name: 'missing.png', sourceImage: missing },
    ]
    const followup = await seedCompletedTurn({ userText: 'review', assistantText: 'reviewed', userAttachments })
    let anchorMessageId = followup.run.assistantMessageId
    let from = sourceSessionId
    const seen = new Set([run.runId, run.userMessageId, ...published.items.map(i => i.assetId), ...published.imageInputs!.map(i => i.assetId)])
    for (let i = 0; i < 2; i++) {
      const sessionId = `work-${randomUUID()}`
      boundSessions.push(sessionId)
      const response = await app.inject({ method: 'POST', url: '/conversation/fork', payload: { sourceSessionId: from, targetSessionId: sessionId, anchorMessageId } })
      expect(response.statusCode).toBe(201)
      const [user, answer, review, last] = await history.getFullHistory({ tenantId, sessionId })
      const result = answer.metadata?.finalResult as FinalResult
      const [opening, continuation] = result.items
      const [reference, previous] = result.imageInputs!
      const mappedImage = { runId: result.runId, assetId: opening.assetId }
      const mappedAttachment = { messageId: user.id, attachmentId }
      for (const id of [result.runId, user.id!, opening.assetId, continuation.assetId, reference.assetId, previous.assetId]) {
        expect(id).toBeTruthy()
        expect(seen.has(id)).toBe(false)
        seen.add(id)
      }
      expect(reference.sourceAttachment).toEqual(mappedAttachment)
      expect(previous.sourceImage).toEqual(mappedImage)
      expect(opening.imageFrame?.inputAssetIds).toEqual([reference.assetId])
      expect(continuation.imageFrame?.inputAssetIds).toEqual([previous.assetId])
      expect(review.metadata?.attachments).toEqual([
        { name: 'first.png', sourceImage: mappedImage }, { name: 'ref.png', sourceAttachment: mappedAttachment },
        { name: 'foreign.png', sourceImage: foreign }, { name: 'missing.png', sourceImage: missing },
      ])
      const cloned = await rootRunStore.get(tenantId, result.runId)
      expect(cloned?.imageBatch?.frames).toEqual([
        { ...plan[0], index: 1, state: 'succeeded', submission: 'submitted', assetId: opening.assetId, confirmedInputs: [{ sourceAttachment: mappedAttachment }] },
        { ...plan[1], index: 2, state: 'succeeded', submission: 'submitted', assetId: continuation.assetId, confirmedInputs: [{ sourceImage: mappedImage }] },
      ])
      for (const item of [opening, continuation, reference, previous]) {
        const asset = await finalResults.readAsset(tenantId, sessionId, result.runId, item.assetId, history)
        expect(asset.content).toBe(bytes.toString('base64'))
      }
      await expect(finalResults.readAsset(tenantId, sessionId, result.runId, sourceImage.assetId, history)).rejects.toThrow('no longer in this conversation')
      await expect(finalResults.readAsset(tenantId, sessionId, sourceImage.runId, sourceImage.assetId, history)).rejects.toThrow('not available')
      from = sessionId
      anchorMessageId = last.id!
    }
    expect((await rootRunStore.get(tenantId, run.runId))?.imageBatch?.frames[1].confirmedInputs).toEqual([{ sourceImage }])
    expect((await history.getMessageById(run.assistantMessageId, tenantId, sourceSessionId))?.metadata?.finalResult).toEqual(published)
  })

  it('supports idempotent requestKey replay and rejects mismatched reuse', async () => {
    const t1 = await seedCompletedTurn({ userText: 'hello', assistantText: 'world', createdAt: 1_700_000_000_000 })
    const targetSessionId = `work-${randomUUID()}`
    const requestKey = `fork-key-${randomUUID()}`

    const first = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: t1.run.assistantMessageId, requestKey },
    })
    expect(first.statusCode).toBe(201)

    const second = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: t1.run.assistantMessageId, requestKey },
    })
    expect(second.statusCode).toBe(200)
    expect(second.json().data).toEqual(first.json().data)

    const conflict = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId: `work-${randomUUID()}`, anchorMessageId: t1.run.assistantMessageId, requestKey },
    })
    expect(conflict.statusCode).toBe(409)
  })

  it('rolls back partial writes cleanly if persisting runs fails midway', async () => {
    const t1 = await seedCompletedTurn({ userText: 'hello', assistantText: 'world', createdAt: 1_700_000_000_000 })
    const targetSessionId = `work-${randomUUID()}`
    const spy = vi.spyOn(rootRunStore, 'insertClonedRuns').mockRejectedValueOnce(new Error('simulated run write failure'))

    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: t1.run.assistantMessageId },
    })
    expect(res.statusCode).toBe(500)
    spy.mockRestore()

    expect(await history.getFullHistory({ tenantId, sessionId: targetSessionId })).toHaveLength(0)
    expect(await rootRunStore.list(tenantId, targetSessionId)).toHaveLength(0)
    expect(await forkLineageStore.getOrigin(tenantId, targetSessionId)).toBeNull()
  })

  it('persists fork lineage, enriches GET /conversation/sessions, and preserves grandchild provenance on middle-node deletion', async () => {
    const t1 = await seedCompletedTurn({ userText: 'root prompt', assistantText: 'root answer', createdAt: 1_700_000_000_000 })
    const branchB = `work-branch-b-${randomUUID()}`
    const branchC = `work-branch-c-${randomUUID()}`

    const resB = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: {
        sourceSessionId,
        targetSessionId: branchB,
        sourceTitle: '原始根会话',
        anchorMessageId: t1.run.assistantMessageId,
      },
    })
    expect(resB.statusCode).toBe(201)
    const bodyB = resB.json().data
    expect(typeof bodyB.forkedAt).toBe('number')
    expect(bodyB.forkedAt).toBeGreaterThan(0)

    const originB = await forkLineageStore.getOrigin(tenantId, branchB)
    expect(originB).toMatchObject({
      sourceSessionId,
      sourceTitle: '原始根会话',
      sourceTurnId: t1.run.turnId,
      sourceRunId: t1.run.runId,
      sourceAssistantMessageId: t1.run.assistantMessageId,
      mappedTurnId: bodyB.anchor.mappedTurnId,
      mappedRunId: bodyB.anchor.mappedRunId,
      mappedAssistantMessageId: bodyB.anchor.mappedAssistantMessageId,
      forkedAt: bodyB.forkedAt,
    })

    // Fork C from B (multi-level A -> B -> C)
    const resC = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: {
        sourceSessionId: branchB,
        targetSessionId: branchC,
        sourceTitle: '原始根会话 (分支)',
        anchorMessageId: bodyB.anchor.mappedAssistantMessageId,
      },
    })
    expect(resC.statusCode).toBe(201)

    const list1 = await app.inject({ method: 'GET', url: '/conversation/sessions?pageSize=50' })
    expect(list1.statusCode).toBe(200)
    const items1 = list1.json().data as Array<Record<string, unknown>>
    const itemA = items1.find(item => item.sessionId === sourceSessionId)
    const itemB = items1.find(item => item.sessionId === branchB)
    const itemC = items1.find(item => item.sessionId === branchC)
    expect(itemA?.forkCount).toBe(1)
    expect(itemB?.forkCount).toBe(1)
    expect(itemB?.forkOrigin).toMatchObject({ sourceSessionId, sourceTitle: '原始根会话', sourceExists: true })
    expect(itemC?.forkOrigin).toMatchObject({ sourceSessionId: branchB, sourceTitle: '原始根会话 (分支)', sourceExists: true })

    // Delete middle node B: B's inbound edge is removed, A's forkCount drops, but C keeps its provenance with sourceExists=false
    const delB = await app.inject({ method: 'DELETE', url: `/sessions/${encodeURIComponent(branchB)}?keepWorkspace=true` })
    expect(delB.statusCode).toBe(200)
    expect(await forkLineageStore.getOrigin(tenantId, branchB)).toBeNull()
    expect(await forkLineageStore.getOrigin(tenantId, branchC)).toMatchObject({
      sourceSessionId: branchB,
      sourceTitle: '原始根会话 (分支)',
    })

    const list2 = await app.inject({ method: 'GET', url: '/conversation/sessions?pageSize=50' })
    const items2 = list2.json().data as Array<Record<string, unknown>>
    const itemA2 = items2.find(item => item.sessionId === sourceSessionId)
    const itemC2 = items2.find(item => item.sessionId === branchC)
    expect(itemA2?.forkCount).toBeUndefined()
    expect(itemC2?.forkOrigin).toMatchObject({ sourceSessionId: branchB, sourceTitle: '原始根会话 (分支)', sourceExists: false })
  })

  it('copies referenced .ae/attachments files into branch scratch and rewrites inherited download links', async () => {
    const textPath = '.ae/attachments/plan.txt'
    const binaryPath = '.ae/attachments/nested/diagram.png'
    const textBytes = Buffer.from('forked attachment bytes\n', 'utf8')
    const binaryBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x7f, 0x80, 0xff])
    writeScratchFile(sourceSessionId, textPath, textBytes)
    writeScratchFile(sourceSessionId, binaryPath, binaryBytes)

    const originalUserText = `请查看 [文字附件](${downloadLink(sourceSessionId, textPath)})`
    const originalAssistantText = `已生成说明 [结构图](${downloadLink(sourceSessionId, binaryPath)})`
    const t1 = await seedCompletedTurn({
      userText: originalUserText,
      assistantText: originalAssistantText,
      userAttachments: [
        { name: textPath, type: 'text/plain' },
        { name: binaryPath, type: 'image/png' },
      ],
      createdAt: 1_700_000_000_000,
    })

    const targetSessionId = `work-${randomUUID()}`
    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: t1.run.assistantMessageId },
    })
    expect(res.statusCode).toBe(201)

    const copiedText = scratchFile(targetSessionId, textPath)
    const copiedBinary = scratchFile(targetSessionId, binaryPath)
    expect(fs.existsSync(copiedText)).toBe(true)
    expect(fs.existsSync(copiedBinary)).toBe(true)
    expect(fs.readFileSync(copiedText).equals(textBytes)).toBe(true)
    expect(fs.readFileSync(copiedBinary).equals(binaryBytes)).toBe(true)
    expect(fs.readFileSync(scratchFile(sourceSessionId, textPath)).equals(textBytes)).toBe(true)
    expect(fs.readFileSync(scratchFile(sourceSessionId, binaryPath)).equals(binaryBytes)).toBe(true)

    const sourceHistory = await history.getFullHistory({ tenantId, sessionId: sourceSessionId })
    expect(sourceHistory.map(m => m.content)).toEqual([originalUserText, originalAssistantText])

    const forkedHistory = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
    const forkedUser = forkedHistory.find(m => m.role === 'user')!
    const forkedAssistant = forkedHistory.find(m => m.role === 'assistant')!
    expect(forkedUser.metadata?.attachments).toEqual([
      { name: textPath, type: 'text/plain' },
      { name: binaryPath, type: 'image/png' },
    ])
    expectDownloadLink(markdownLinks(String(forkedUser.content)).get('文字附件'), targetSessionId, textPath)
    expectDownloadLink(markdownLinks(String(forkedAssistant.content)).get('结构图'), targetSessionId, binaryPath)
  })

  it('does not copy or rewrite unreferenced source attachments', async () => {
    const referencedPath = '.ae/attachments/referenced.txt'
    const orphanPath = '.ae/attachments/orphan.txt'
    const orphanBytes = Buffer.from('orphan attachment bytes', 'utf8')
    writeScratchFile(sourceSessionId, referencedPath, Buffer.from('referenced bytes', 'utf8'))
    writeScratchFile(sourceSessionId, orphanPath, orphanBytes)

    const orphanLink = downloadLink(sourceSessionId, orphanPath)
    const originalUserText = `已引用 [引用附件](${downloadLink(sourceSessionId, referencedPath)}) 未引用 [未引用附件](${orphanLink})`
    const originalAssistantText = `未引用直链 [孤立附件](${orphanLink})`
    const t1 = await seedCompletedTurn({
      userText: originalUserText,
      assistantText: originalAssistantText,
      userAttachments: [{ name: referencedPath, type: 'text/plain' }],
      createdAt: 1_700_000_000_000,
    })

    const targetSessionId = `work-${randomUUID()}`
    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: t1.run.assistantMessageId },
    })
    expect(res.statusCode).toBe(201)

    expect(fs.existsSync(scratchFile(targetSessionId, referencedPath))).toBe(true)
    expect(fs.existsSync(scratchFile(targetSessionId, orphanPath))).toBe(false)
    expect(fs.existsSync(scratchFile(sourceSessionId, orphanPath))).toBe(true)
    expect(fs.readFileSync(scratchFile(sourceSessionId, orphanPath)).equals(orphanBytes)).toBe(true)

    const forkedHistory = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
    const userLinks = markdownLinks(String(forkedHistory.find(m => m.role === 'user')!.content))
    expectDownloadLink(userLinks.get('引用附件'), targetSessionId, referencedPath)
    expect(userLinks.get('未引用附件')).toBe(orphanLink)
    const assistantLinks = markdownLinks(String(forkedHistory.find(m => m.role === 'assistant')!.content))
    expect(assistantLinks.get('孤立附件')).toBe(orphanLink)

    const sourceHistory = await history.getFullHistory({ tenantId, sessionId: sourceSessionId })
    expect(sourceHistory.map(m => m.content)).toEqual([originalUserText, originalAssistantText])
  })

  it('does not copy attachments referenced only after the fork point', async () => {
    const beforePath = '.ae/attachments/before.txt'
    const afterPath = '.ae/attachments/after.txt'
    const beforeBytes = Buffer.from('before branch bytes', 'utf8')
    const afterBytes = Buffer.from('after branch bytes', 'utf8')
    writeScratchFile(sourceSessionId, beforePath, beforeBytes)
    writeScratchFile(sourceSessionId, afterPath, afterBytes)

    const t1 = await seedCompletedTurn({
      userText: `分支前 [分支前附件](${downloadLink(sourceSessionId, beforePath)})`,
      assistantText: 'first answer',
      userAttachments: [{ name: beforePath, type: 'text/plain' }],
      createdAt: 1_700_000_000_000,
    })
    const t2 = await seedCompletedTurn({
      userText: `分支后 [分支后附件](${downloadLink(sourceSessionId, afterPath)})`,
      assistantText: 'second answer',
      userAttachments: [{ name: afterPath, type: 'text/plain' }],
      createdAt: 1_700_000_001_000,
    })

    const targetSessionId = `work-${randomUUID()}`
    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: t1.run.assistantMessageId },
    })
    expect(res.statusCode).toBe(201)
    expect(res.json().data.copiedMessages).toBe(2)

    expect(fs.readFileSync(scratchFile(targetSessionId, beforePath)).equals(beforeBytes)).toBe(true)
    expect(fs.existsSync(scratchFile(targetSessionId, afterPath))).toBe(false)
    expect(fs.existsSync(scratchFile(sourceSessionId, afterPath))).toBe(true)
    expect(fs.readFileSync(scratchFile(sourceSessionId, afterPath)).equals(afterBytes)).toBe(true)

    const forkedHistory = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
    expect(forkedHistory).toHaveLength(2)
    expect(String(forkedHistory[0].content)).not.toContain('分支后')
    expectDownloadLink(markdownLinks(String(forkedHistory[0].content)).get('分支前附件'), targetSessionId, beforePath)

    const sourceHistory = await history.getFullHistory({ tenantId, sessionId: sourceSessionId })
    expect(sourceHistory).toHaveLength(4)
    expect(sourceHistory.find(m => m.id === t2.run.userMessageId)?.content).toBe(
      `分支后 [分支后附件](${downloadLink(sourceSessionId, afterPath)})`,
    )
  })

  it('leaves third-party and foreign-session download links unchanged', async () => {
    const inheritedPath = '.ae/attachments/shared.txt'
    const inheritedBytes = Buffer.from('shared inherited bytes', 'utf8')
    writeScratchFile(sourceSessionId, inheritedPath, inheritedBytes)

    const foreignSessionId = `foreign-${randomUUID()}`
    const sourceLink = downloadLink(sourceSessionId, inheritedPath)
    const foreignLink = downloadLink(foreignSessionId, inheritedPath)
    const externalLink = `https://third-party.example/files/report?sessionId=${sourceSessionId}&path=${encodeURIComponent(inheritedPath)}`
    const plainExternalLink = 'https://docs.example.org/guide?tab=fork#links'
    const originalUserText = [
      `[继承附件](${sourceLink})`,
      `[第三方下载](${externalLink})`,
      `[其他会话附件](${foreignLink})`,
      `[外部文档](${plainExternalLink})`,
    ].join(' ')
    const t1 = await seedCompletedTurn({
      userText: originalUserText,
      assistantText: 'links preserved',
      userAttachments: [{ name: inheritedPath, type: 'text/plain' }],
      createdAt: 1_700_000_000_000,
    })

    const targetSessionId = `work-${randomUUID()}`
    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: t1.run.assistantMessageId },
    })
    expect(res.statusCode).toBe(201)

    expect(fs.readFileSync(scratchFile(targetSessionId, inheritedPath)).equals(inheritedBytes)).toBe(true)
    const forkedHistory = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
    const links = markdownLinks(String(forkedHistory.find(m => m.role === 'user')!.content))
    expectDownloadLink(links.get('继承附件'), targetSessionId, inheritedPath)
    expect(links.get('第三方下载')).toBe(externalLink)
    expect(links.get('其他会话附件')).toBe(foreignLink)
    expect(links.get('外部文档')).toBe(plainExternalLink)

    const sourceHistory = await history.getFullHistory({ tenantId, sessionId: sourceSessionId })
    expect(sourceHistory.find(m => m.id === t1.run.userMessageId)?.content).toBe(originalUserText)
  })

  it('preserves turn-atomic history and display output when compaction splits a turn mid-flight', async () => {
    await seedCompletedTurn({ userText: 'turn 1 question', assistantText: 'turn 1 answer', createdAt: 1_700_000_000_000 })
    const secondCallId = `call_${randomUUID().slice(0, 8)}`
    const t2 = await seedCompletedTurn({
      userText: 'turn 2 multi-tool question',
      assistantText: 'turn 2 final report',
      withTool: true,
      createdAt: 1_700_000_001_000,
      beforeAnswer: async (run) => {
        await appendMsg({
          id: randomUUID(),
          role: 'assistant',
          content: '',
          toolCall: { id: secondCallId, name: 'read_file', args: { path: 'NOTES.md' } },
          tokens: 12,
          createdAt: 1_700_000_001_025,
          conversationId: run.turnId,
          modelId: 'gpt-4.1',
          metadata: { rootRunId: run.runId, turnId: run.turnId },
        })
        await appendMsg({
          id: `tool-result:${run.runId}:${secondCallId}`,
          role: 'tool',
          toolCallId: secondCallId,
          toolName: 'read_file',
          content: 'NOTES contents',
          tokens: 15,
          createdAt: 1_700_000_001_028,
          conversationId: run.turnId,
          metadata: { rootRunId: run.runId, turnId: run.turnId, success: true },
        })
      },
    })

    // Split right in the middle of turn 2: [u1, a1, u2, a2_tc1, t2_tr1 | a2_tc2, t2_tr2, a2_final]
    // In JSONL, also append t3 before compressing to verify a later turn's compaction splitting t2.
    const t3 = backend === 'jsonl'
      ? await seedCompletedTurn({ userText: 'turn 3 question', assistantText: 'turn 3 answer', createdAt: 1_700_000_002_000 })
      : null
    await history.compress(
      { tenantId, sessionId: sourceSessionId },
      async () => 'Summary through mid-turn 2',
      t3 ? 5 : 3,
    )
    const compactedSource = await history.getFullHistory({ tenantId, sessionId: sourceSessionId })
    expect(compactedSource[0].metadata?.isCompactSummary).toBe(true)
    expect(compactedSource[1].role).toBe('assistant')

    // 1) Fork directly from the compaction-split turn (t2)
    const splitTargetId = `work-${randomUUID()}`
    const splitRes = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: {
        sourceSessionId,
        targetSessionId: splitTargetId,
        anchorMessageId: t2.run.assistantMessageId,
      },
    })
    expect(splitRes.statusCode, splitRes.body).toBe(201)
    expect(splitRes.json().data.compacted).toBe(true)
    const splitHistory = await history.getFullHistory({ tenantId, sessionId: splitTargetId })
    expect(splitHistory[0].metadata?.isCompactSummary).toBe(true)
    expect(splitHistory.some(m => m.content === 'turn 2 final report')).toBe(true)
    expect(splitHistory.some(m => m.content === 'turn 3 question')).toBe(false)

    const splitDisplayRes = await app.inject(`/conversation/display?sessionId=${encodeURIComponent(splitTargetId)}&limit=10`)
    expect(splitDisplayRes.statusCode, splitDisplayRes.body).toBe(200)
    const splitDisplay = splitDisplayRes.json().data
    expect(splitDisplay.turns.length).toBeGreaterThanOrEqual(1)
    expect(splitDisplay.messages.some((m: Message) => m.content === 'turn 2 final report')).toBe(true)

    if (backend === 'jsonl') {
      expect(splitRes.json().data.inheritedTurnCount).toBe(2)
      expect(splitHistory.some(m => m.content === 'turn 1 answer')).toBe(false)
      expect(splitDisplay.turns).toHaveLength(2)
      expect(splitDisplay.turns[0].preview).toContain('turn 1 question')
      expect(splitDisplay.messages.some((m: Message) => m.content === 'turn 1 answer')).toBe(true)
      expect(splitHistory.some(m => m.role === 'user' && m.content === 'turn 2 multi-tool question')).toBe(true)
      expect(splitHistory.some(m => m.role === 'tool' && m.content === 'README contents')).toBe(true)
      expect(splitHistory.some(m => m.role === 'tool' && m.content === 'NOTES contents')).toBe(true)
      expect(splitDisplay.turns[1].preview).toContain('turn 2 multi-tool question')

      // 2) Fork from the following turn (t3): turn 2's post-summary report must NOT be silently dropped
      const nextTargetId = `work-${randomUUID()}`
      const nextRes = await app.inject({
        method: 'POST',
        url: '/conversation/fork',
        payload: {
          sourceSessionId,
          targetSessionId: nextTargetId,
          anchorMessageId: t3!.run.assistantMessageId,
        },
      })
      expect(nextRes.statusCode, nextRes.body).toBe(201)
      expect(nextRes.json().data.inheritedTurnCount).toBe(3)
      const nextHistory = await history.getFullHistory({ tenantId, sessionId: nextTargetId })
      expect(nextHistory[0].metadata?.isCompactSummary).toBe(true)
      expect(nextHistory.some(m => m.role === 'user' && m.content === 'turn 2 multi-tool question')).toBe(true)
      expect(nextHistory.some(m => m.content === 'turn 2 final report')).toBe(true)
      expect(nextHistory.some(m => m.role === 'user' && m.content === 'turn 3 question')).toBe(true)
      expect(nextHistory.some(m => m.content === 'turn 3 answer')).toBe(true)

      const nextDisplayRes = await app.inject(`/conversation/display?sessionId=${encodeURIComponent(nextTargetId)}&limit=10`)
      expect(nextDisplayRes.statusCode, nextDisplayRes.body).toBe(200)
      const nextDisplay = nextDisplayRes.json().data
      expect(nextDisplay.turns).toHaveLength(3)
      expect(nextDisplay.messages.some((m: Message) => m.content === 'turn 1 answer')).toBe(true)
      expect(nextDisplay.messages.some((m: Message) => m.content === 'turn 2 final report')).toBe(true)
      expect(nextDisplay.messages.some((m: Message) => m.content === 'turn 3 answer')).toBe(true)
    } else {
      // SQLite physically purged earlier rows, so the post-summary tool exchange & final answer
      // must still survive and render via the synthetic display turn fallback instead of blanking out.
      expect(splitHistory.some(m => m.role === 'tool' && m.content === 'NOTES contents')).toBe(true)
      expect(splitDisplay.turns[0].userMessageId).toMatch(/^display-orphan:/)
      expect(splitDisplay.turns[0].origin).toBe('system')
      expect(splitDisplay.completeness).toBe('sqlite_compacted')
      expect(splitDisplay.messages[0].role).toBe('user')
      expect(splitDisplay.messages[0].metadata?.syntheticDisplayTurn).toBe(true)
    }
  })

  it('aborts without overwriting a pre-existing target attachment and rolls back earlier copies', async () => {
    const firstPath = '.ae/attachments/first.txt'
    const conflictPath = '.ae/attachments/conflict.txt'
    const firstBytes = Buffer.from('first source bytes', 'utf8')
    const conflictBytes = Buffer.from('source bytes that must not win', 'utf8')
    const preExistingBytes = Buffer.from('pre-existing branch bytes', 'utf8')
    writeScratchFile(sourceSessionId, firstPath, firstBytes)
    writeScratchFile(sourceSessionId, conflictPath, conflictBytes)

    const t1 = await seedCompletedTurn({
      userText: `两个附件 [第一个](${downloadLink(sourceSessionId, firstPath)}) [第二个](${downloadLink(sourceSessionId, conflictPath)})`,
      assistantText: 'done',
      userAttachments: [
        { name: firstPath, type: 'text/plain' },
        { name: conflictPath, type: 'text/plain' },
      ],
      createdAt: 1_700_000_000_000,
    })

    const targetSessionId = `work-${randomUUID()}`
    const preExistingTarget = writeScratchFile(targetSessionId, conflictPath, preExistingBytes)

    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: t1.run.assistantMessageId },
    })
    expect(res.statusCode).toBe(500)

    expect(fs.existsSync(preExistingTarget)).toBe(true)
    expect(fs.readFileSync(preExistingTarget).equals(preExistingBytes)).toBe(true)
    expect(fs.existsSync(scratchFile(targetSessionId, firstPath))).toBe(false)
    expect(fs.existsSync(scratchFile(sourceSessionId, firstPath))).toBe(true)
    expect(fs.readFileSync(scratchFile(sourceSessionId, firstPath)).equals(firstBytes)).toBe(true)
    expect(fs.existsSync(scratchFile(sourceSessionId, conflictPath))).toBe(true)
    expect(fs.readFileSync(scratchFile(sourceSessionId, conflictPath)).equals(conflictBytes)).toBe(true)

    expect(await history.getFullHistory({ tenantId, sessionId: targetSessionId })).toHaveLength(0)
    expect(await rootRunStore.list(tenantId, targetSessionId)).toHaveLength(0)
    expect(await forkLineageStore.getOrigin(tenantId, targetSessionId)).toBeNull()
  })

  it('inherits auto-mode session override on fork, skips paused overrides in explicit/off modes, and never copies explicit memories', async () => {
    await initMemoryDb(MEMORY_SCHEMA)
    const memManager = new SQLiteMemoryManager()
    await setMemoryPolicyPreferences(tenantId, { mode: 'auto', sessionDefaultEnabled: true })
    await setSessionMemoryEnabled(tenantId, sourceSessionId, false, { allowPolicyMode: true })
    await memManager.createExplicitNode({ type: 'preference', summary: 'Source-only explicit rule' }, { tenantId, scope: 'session', sessionId: sourceSessionId })

    const t1 = await seedCompletedTurn({ userText: 'Fork with memory policy', assistantText: 'Ready', createdAt: 1_700_000_000_000 })
    const autoTarget = `fork-auto-${randomUUID()}`
    const autoRes = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId: autoTarget, anchorMessageId: t1.run.assistantMessageId },
    })
    expect(autoRes.statusCode, autoRes.body).toBe(201)
    expect((await getSessionMemorySettings(tenantId, autoTarget)).sessionOverride).toBe(false)
    expect(await memManager.countNodes({}, { tenantId, scope: 'session', sessionId: autoTarget })).toBe(0)

    // In explicit mode, paused overrides are not copied and fork still succeeds cleanly.
    await setMemoryPolicyPreferences(tenantId, { mode: 'explicit' })
    const explicitTarget = `fork-explicit-${randomUUID()}`
    const explicitRes = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId: explicitTarget, anchorMessageId: t1.run.assistantMessageId },
    })
    expect(explicitRes.statusCode, explicitRes.body).toBe(201)
    expect((await getSessionMemorySettings(tenantId, explicitTarget)).sessionOverride).toBeNull()
    expect(await memManager.countNodes({}, { tenantId, scope: 'session', sessionId: explicitTarget })).toBe(0)

    // When server disables memory, fork still succeeds without touching memory settings.
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    const disabledTarget = `fork-disabled-${randomUUID()}`
    const disabledRes = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId: disabledTarget, anchorMessageId: t1.run.assistantMessageId },
    })
    expect(disabledRes.statusCode, disabledRes.body).toBe(201)
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', undefined)
    expect((await getSessionMemorySettings(tenantId, disabledTarget)).sessionOverride).toBeNull()
  })
})
