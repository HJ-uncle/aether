/** A media job that settles after its turn ended is attached to that turn's answer exactly once. */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { pino } from 'pino'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as database from '../../sqlite/db.js'
import { LocalSqliteProcessClient } from '../../sqlite/local-process-client.js'
import { RootRunStore } from '../../root-runs/index.js'
import { JSONLConversationHistory } from '../../conversation/jsonl-history.js'
import { createAgentContext } from '../../../core/agent-context/factory.js'
import type { AgentContext } from '../../../core/agent-context/types.js'
import { ToolRegistry } from '../../../core/tool-registry/index.js'
import { SubagentStore } from '../../../core/subagent/store.js'
import { CollaborationRuntime } from '../../../core/collaboration/runtime.js'
import { CollaborationStore } from '../../../core/collaboration/store.js'
import { ExecutionOwners, type ExecutionOwner } from '../../../core/collaboration/execution-owner.js'
import { FinalResultStore } from '../index.js'
import { SessionMediaAssetStore } from '../../media-assets/index.js'
import { settleBackgroundMedia, sessionMediaDeliverable } from '../../../core/media-generation/background-delivery.js'
import { onMediaJobDelivered } from '../../../core/media-jobs/events.js'
import type { MediaJobRecord } from '../../../core/media-jobs/types.js'

let dir: string, workspace: string, db: LocalSqliteProcessClient, roots: RootRunStore
let service: ExecutionOwners, owner: ExecutionOwner, controller: AbortController, ctx: AgentContext
let history: JSONLConversationHistory, store: FinalResultStore, assets: SessionMediaAssetStore
const tenant = 'settled-media-tenant', sessionId = 'settled-media-session'
const MP4 = Buffer.from('00000018667479706d70343200000000', 'hex')

beforeEach(async () => {
  dir = path.resolve('.e2e-tmp', `settled-media-${randomUUID()}`); workspace = path.join(dir, 'workspace'); fs.mkdirSync(workspace, { recursive: true })
  vi.stubEnv('DATA_DIR', path.join(dir, 'agent.db')); vi.stubEnv('HISTORY_BACKEND', 'jsonl')
  vi.stubEnv('AETHER_HISTORY_DATA_DIR', path.join(dir, 'agent.db'))
  vi.stubEnv('AETHER_ALLOWED_WORKSPACE_ROOTS', workspace); vi.stubEnv('AETHER_WORKSPACE_BINDINGS_FILE', path.join(dir, 'bindings.json'))
  db = new LocalSqliteProcessClient({ url: 'file:' + path.join(dir, 'agent.db').replaceAll('\\\\', '/') })
  vi.spyOn(database, 'getDb').mockImplementation(() => db)
  roots = new RootRunStore(); await roots.initialize()
  service = new ExecutionOwners(db, new CollaborationRuntime(new CollaborationStore(db), new SubagentStore(db)))
  history = new JSONLConversationHistory(); store = new FinalResultStore(); assets = new SessionMediaAssetStore()
  const root = await roots.create(tenant, sessionId, 'synthetic', [workspace], { memoryScope: 'off' })
  controller = new AbortController()
  owner = await service.admitRoot({ tenantId: tenant, rootRunId: root.runId, rootAttemptId: root.attemptId!, controller })
  ctx = createAgentContext({ tenantId: tenant, sessionId, workspacePaths: [workspace], projectRoot: workspace,
    scratchDir: path.join(dir, 'scratch', sessionId), tools: new ToolRegistry(), history, logger: pino({ level: 'silent' }),
    executionOwner: owner, signal: controller.signal, rootRunId: root.runId, turnId: root.turnId,
    conversationId: root.turnId, assistantMessageId: root.assistantMessageId })
})
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  expect((await db.closeWithReceipt()).healthy).toBe(true)
  if (!dir.startsWith(path.resolve('.e2e-tmp') + path.sep)) throw new Error('Unsafe fixture cleanup')
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
})

function job(overrides: Partial<MediaJobRecord> = {}): MediaJobRecord {
  return {
    jobId: 'job-late-video', tenantId: tenant, sessionId, kind: 'video', operation: 'text-to-video', status: 'succeeded',
    idempotencyKey: `chat-video:${ctx.rootRunId!}:call-1`, requestDigest: 'digest',
    snapshot: { modelRecordId: 'm', modelId: 'v', provider: 'p', modelUpdatedAt: 0, baseUrl: 'https://fixture.invalid', protocol: 'fal-queue',
      operation: 'text-to-video', params: {}, inputs: [] },
    upstream: {}, outputAssetId: 'asset-video', attempts: [], createdAt: Date.now(), updatedAt: Date.now(), finishedAt: Date.now(),
    ...overrides,
  }
}

it('attaches a late video to the settled answer once, updates its text, and notifies the UI', async () => {
  await history.append({ id: ctx.assistantMessageId, role: 'assistant', content: '视频还在后台生成中。', conversationId: ctx.turnId,
    metadata: { rootRunId: ctx.rootRunId, turnId: ctx.turnId } }, ctx)
  await roots.finishOwned(owner, { status: 'succeeded' })
  const asset = await assets.ingestBuffer(MP4, { tenantId: tenant, sessionId, kind: 'video', role: 'generated', name: 'late.mp4', mimeType: 'video/mp4' })
  const events: unknown[] = []
  const off = onMediaJobDelivered(event => events.push(event))
  const deps = { assets, results: store }

  // The live attempt still owns delivery while the root runs.
  expect(await store.appendSettledMedia(tenant, sessionId, 'missing-run', { note: 'x' })).toEqual({ state: 'unavailable' })

  const record = job({ outputAssetId: asset.assetId })
  expect(await settleBackgroundMedia(record, deps)).toBe('attached')
  expect(await settleBackgroundMedia(record, deps)).toBe('duplicate')
  expect(await settleBackgroundMedia({ ...record, idempotencyKey: 'timeline:node-1' }, deps)).toBe('ignored')
  expect(await settleBackgroundMedia({ ...record, status: 'failed', errorMessage: '上游超时', outputAssetId: undefined }, deps)).toBe('attached')
  expect(await settleBackgroundMedia({ ...record, status: 'failed', errorMessage: '上游超时', outputAssetId: undefined }, deps)).toBe('duplicate')
  off()

  const message = await history.getMessageById(ctx.assistantMessageId!, tenant, sessionId)
  const result = message!.metadata!.finalResult as { items: Array<{ mediaJobId: string; mediaAssetId: string; path: string }>; text: string }
  expect(result.items.map(item => item.mediaJobId)).toEqual(['job-late-video'])
  expect(result.items[0].mediaAssetId).toBe(asset.assetId)
  expect(result.items[0].path).toBe(`session-media://${asset.assetId}/late.mp4`)
  expect(message!.content).toContain('视频还在后台生成中。')
  expect(message!.content).toContain('视频已在后台生成完成')
  expect(message!.content).toContain('后台生成失败：上游超时')
  expect(result.text).toBe(message!.content)
  // One event for the attached video and one for the failure note; duplicates and ignored jobs stay silent.
  expect(events).toHaveLength(2)
  expect(events[0]).toMatchObject({ status: 'attached', jobId: 'job-late-video', runId: ctx.rootRunId })
})

it('refuses to attach a job whose archived asset no longer verifies', async () => {
  await history.append({ id: ctx.assistantMessageId, role: 'assistant', content: '稍候。', conversationId: ctx.turnId }, ctx)
  await roots.finishOwned(owner, { status: 'succeeded' })
  const item = sessionMediaDeliverable(job(), { assetId: 'asset-video', name: 'late.mp4', mimeType: 'video/mp4', sizeBytes: 3,
    sha256: '0'.repeat(64), kind: 'video', role: 'generated', tenantId: tenant, sessionId, createdAt: 0 } as never)
  await expect(store.appendSettledMedia(tenant, sessionId, ctx.rootRunId!, { item, note: 'n' })).rejects.toThrow(/integrity/)
})
