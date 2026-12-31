/**
 * Real isolated Electron E2E regression for P2 (Steps 1-3):
 * 1) Turn->Item dual-track streaming: pre-tool narration folds into collapsible ProcessSection,
 *    long multi-chunk final answer renders cleanly in the main reply area.
 * 2) Sandbox-blocked command (exitCode 0 ConstrainedLanguage) -> approval prompt -> user approves ->
 *    elevated host retry links into one expandable `.work-escalation-chain` card.
 * 3) Real Markdown transcript export via selection toolbar preserves chronological order and
 *    explicitly marks sandbox block, host elevation, and linked retry lineage.
 * 4) Interrupted turn continuation preserves a single turn, separates resumed prose cleanly,
 *    and survives full page reload.
 *
 * Uses a synthetic authenticated HTTP/SSE fixture and isolated `.e2e-tmp/` profile
 * (zero production DB touches, zero LLM calls, zero prompt cache impact).
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { createServer, type ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { RootRun } from '../src/shared/root-run'
import type { ChatSsePayload } from '../src/shared/ipc'
import type { CommandJobSnapshot } from '../src/shared/command-job'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { canonicalAdmissionJson } from '../src/main/next-turn-admission-protocol'

const root = resolve(__dirname, '..')
const fixtureRoot = join(root, '.e2e-tmp')
const token = 'p2-turn-item-e2e-token'
const modelId = 'p2-e2e-model'
const workspaceRoot = '/remote/p2-e2e'
const namespace = { id: 'p2-e2e-db', generation: 'one' }

const errors: string[] = []
const history: EngineHistoryRow[] = []
const projection: ChatSsePayload[] = []
const roots: RootRun[] = []
const continuationReceipts = new Map<string, { receipt: Record<string, unknown>; run: RootRun }>()

let current: RootRun | undefined
let activeStream: ServerResponse | undefined
let sequence = 0
let turnSeq = 0
let attempt = 1
let app: ElectronApplication | undefined
let page: Page
let fixture = ''
let originalClipboard: { text: string; html: string; rtf: string; imageDataUrl: string } | undefined

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const streamId = (): string => `p2-stream-${turnSeq}-${attempt}`

function publish(payload: ChatSsePayload): void {
  sequence++
  if (payload.run) {
    const index = projection.findIndex(item => item.run)
    if (index >= 0) projection[index] = payload
    else projection.push(payload)
  } else {
    projection.push(payload)
  }
  if (activeStream && !activeStream.destroyed && !activeStream.writableEnded) {
    activeStream.write(`id: ${streamId()}:${sequence}\ndata: ${JSON.stringify(payload)}\n\n`)
  }
}

function setRun(patch: Partial<RootRun>): RootRun {
  if (!current) throw new Error('Missing current run')
  current = { ...current, ...patch, version: current.version + 1, updatedAt: Date.now() }
  const idx = roots.findIndex(run => run.runId === current!.runId)
  if (idx >= 0) roots[idx] = current
  else roots.push(current)
  const accepted = [...continuationReceipts.values()].find(item => item.run.attemptId === current!.attemptId)
  if (accepted) accepted.run = current
  return current
}

const blockedCommandArgs = ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Drawing; Write-Output 4x3']
const escalationReasonText = 'PowerShell ConstrainedLanguage 阻止了 System.Drawing，需要宿主提权执行裁切'
const longAnswerChunks = [
  'P2_FINAL_ANSWER：已按 **4:3 比例**完成两张图片的裁切与校验。',
  '\n\n详细核对结果：\n- 图 1（长城暮色）：`1364×1023`（精确 4:3）',
  '\n- 图 2（桂林山水）：`1364×1023`（精确 4:3）',
  '\n- 沙箱拦截与宿主提权记录已折叠归档在上方过程链路中。'
]

function makeBlockedJob(sessionId: string, runId: string, turnId: string): CommandJobSnapshot {
  return {
    schemaVersion: 1,
    jobId: 'job-p2-blocked-1',
    sessionId,
    ownerSessionId: sessionId,
    runId,
    turnId,
    toolCallId: 'cmd-blocked-1',
    version: 2,
    status: 'failed',
    command: 'powershell.exe',
    args: blockedCommandArgs,
    cwd: workspaceRoot,
    background: false,
    exitCode: 0,
    signal: null,
    createdAt: Date.now() - 2000,
    updatedAt: Date.now() - 1000,
    finishedAt: Date.now() - 1000,
    cursor: 1,
    earliestCursor: 0,
    sandbox: {
      requestedMode: 'workspace-write',
      effectiveMode: 'workspace-write',
      enforced: true,
      mechanism: 'windows-appcontainer',
      blocked: true,
      blockedCategory: 'language_mode'
    }
  }
}

function makeElevatedJob(sessionId: string, runId: string, turnId: string): CommandJobSnapshot {
  return {
    schemaVersion: 1,
    jobId: 'job-p2-host-2',
    sessionId,
    ownerSessionId: sessionId,
    runId,
    turnId,
    toolCallId: 'cmd-retry-2',
    version: 2,
    status: 'succeeded',
    command: 'powershell.exe',
    args: blockedCommandArgs,
    cwd: workspaceRoot,
    background: false,
    exitCode: 0,
    signal: null,
    createdAt: Date.now() - 500,
    updatedAt: Date.now(),
    finishedAt: Date.now(),
    cursor: 1,
    earliestCursor: 0,
    sandbox: {
      requestedMode: 'none',
      effectiveMode: 'none',
      enforced: false,
      mechanism: 'none'
    }
  }
}

async function emitTurn1UntilApproval(sessionId: string): Promise<void> {
  if (!current) throw new Error('Missing turn 1 run')
  const { runId, turnId } = current
  const blockedJob = makeBlockedJob(sessionId, runId, turnId)

  // Step 0: reasoning + pre-tool narration reclassified by Turn->Item
  publish({ turnItem: { itemId: `${turnId}:w0:i0:reasoning`, turnId, kind: 'reasoning', phase: 'started', role: 'process' } })
  publish({ thinking: '先尝试用 PowerShell 裁切两张原图为精确 4:3。' })
  publish({ turnItem: { itemId: `${turnId}:w0:i0:text`, turnId, kind: 'answer', phase: 'started' } })
  publish({ content: 'P2_NARRATION_STEP1：原图已就绪，现在开始裁切为精确 4:3：' })
  publish({ turnItem: { itemId: `${turnId}:w0:i0:reasoning`, turnId, kind: 'reasoning', phase: 'completed', role: 'process' } })
  publish({ turnItem: { itemId: `${turnId}:w0:i0:text`, turnId, kind: 'narration', phase: 'completed', role: 'process' } })

  // Blocked command tool call (exitCode 0 but ConstrainedLanguage sandbox blocked)
  const blockedArgsObj = { command: 'powershell.exe', args: blockedCommandArgs }
  history.push({
    id: 'asst-p2-blocked-call',
    role: 'assistant',
    content: 'P2_NARRATION_STEP1：原图已就绪，现在开始裁切为精确 4:3：',
    reasoningContent: '先尝试用 PowerShell 裁切两张原图为精确 4:3。',
    toolCall: { id: 'cmd-blocked-1', name: 'execute_cmd', args: blockedArgsObj },
    toolCallId: 'cmd-blocked-1',
    conversationId: turnId,
    createdAt: Date.now(),
    metadata: { rootRunId: runId, turnId, turnItemId: `${turnId}:w0:i0:text`, turnItemKind: 'narration' }
  })
  publish({ toolStart: { toolCallId: 'cmd-blocked-1', name: 'execute_cmd', args: blockedArgsObj } })
  publish({ commandJob: blockedJob })
  history.push({
    id: 'tool-p2-blocked-result',
    role: 'tool',
    toolCallId: 'cmd-blocked-1',
    toolName: 'execute_cmd',
    content: '无法定义新类型。约束模式不支持此操作。',
    success: false,
    conversationId: turnId,
    createdAt: Date.now(),
    metadata: { rootRunId: runId, turnId, success: false, commandJob: blockedJob }
  })
  publish({ toolEnd: { id: 'cmd-blocked-1', name: 'execute_cmd', output: '无法定义新类型。约束模式不支持此操作。', success: false, metadata: { commandJob: blockedJob }, finishedAt: Date.now() } })

  // Step 1: intermediate thinking + narration + unsandboxed retry waiting for user approval
  publish({ turnItem: { itemId: `${turnId}:w0:i1:reasoning`, turnId, kind: 'reasoning', phase: 'started', role: 'process' } })
  publish({ thinking: '沙箱 ConstrainedLanguage 拦截了 Add-Type，改为申请宿主提权执行同一脚本。' })
  publish({ turnItem: { itemId: `${turnId}:w0:i1:text`, turnId, kind: 'answer', phase: 'started' } })
  publish({ content: 'P2_NARRATION_STEP2：裁切脚本被沙箱拦截，申请在宿主环境执行一次：' })
  publish({ turnItem: { itemId: `${turnId}:w0:i1:reasoning`, turnId, kind: 'reasoning', phase: 'completed', role: 'process' } })
  publish({ turnItem: { itemId: `${turnId}:w0:i1:text`, turnId, kind: 'narration', phase: 'completed', role: 'process' } })

  const retryArgsObj = { command: 'powershell.exe', args: blockedCommandArgs, unsandboxed: true, escalationReason: escalationReasonText }
  history.push({
    id: 'asst-p2-retry-call',
    role: 'assistant',
    content: 'P2_NARRATION_STEP2：裁切脚本被沙箱拦截，申请在宿主环境执行一次：',
    reasoningContent: '沙箱 ConstrainedLanguage 拦截了 Add-Type，改为申请宿主提权执行同一脚本。',
    toolCall: { id: 'cmd-retry-2', name: 'execute_cmd', args: retryArgsObj },
    toolCallId: 'cmd-retry-2',
    conversationId: turnId,
    createdAt: Date.now(),
    metadata: { rootRunId: runId, turnId, turnItemId: `${turnId}:w0:i1:text`, turnItemKind: 'narration' }
  })
  publish({ toolStart: { toolCallId: 'cmd-retry-2', name: 'execute_cmd', args: retryArgsObj } })
  publish({ ask_user: { toolCallId: 'cmd-retry-2', question: escalationReasonText, options: ['approved', 'rejected'] } })
  publish({ permissionRequest: { requestId: 'cmd-retry-2', toolCallId: 'cmd-retry-2', toolName: 'execute_cmd', args: retryArgsObj, description: escalationReasonText } })
  publish({
    run: setRun({
      status: 'waiting',
      pending: [{
        requestId: 'p2-approval-req',
        toolCallId: 'cmd-retry-2',
        kind: 'permission',
        status: 'pending',
        toolName: 'execute_cmd',
        args: retryArgsObj,
        description: escalationReasonText,
        createdAt: Date.now()
      }]
    })
  })
  activeStream?.end('data: [DONE]\n\n')
  activeStream = undefined
}

async function resumeTurn1AfterApproval(): Promise<void> {
  if (!current) throw new Error('Missing turn 1 run on resume')
  const { sessionId, runId, turnId, assistantMessageId } = current
  const elevatedJob = makeElevatedJob(sessionId, runId, turnId)

  publish({
    run: setRun({
      status: 'running',
      pending: current.pending.map(item => ({ ...item, status: 'answered', answer: { decision: 'allow' }, answeredAt: Date.now() }))
    })
  })
  publish({ commandJob: elevatedJob })
  history.push({
    id: 'tool-p2-retry-result',
    role: 'tool',
    toolCallId: 'cmd-retry-2',
    toolName: 'execute_cmd',
    content: 'crop=1364x1023 OK',
    success: true,
    conversationId: turnId,
    createdAt: Date.now(),
    metadata: { rootRunId: runId, turnId, success: true, commandJob: elevatedJob }
  })
  publish({ toolEnd: { id: 'cmd-retry-2', name: 'execute_cmd', output: 'crop=1364x1023 OK', success: true, metadata: { commandJob: elevatedJob }, finishedAt: Date.now() } })

  // Step 2: long multi-chunk streaming final answer
  publish({ turnItem: { itemId: `${turnId}:w0:i2:text`, turnId, kind: 'answer', phase: 'started' } })
  for (const chunk of longAnswerChunks) {
    publish({ content: chunk })
    await new Promise(resolveDelay => setTimeout(resolveDelay, 20))
  }
  publish({ turnItem: { itemId: `${turnId}:w0:i2:text`, turnId, kind: 'answer', phase: 'completed', role: 'answer' } })

  const fullAnswer = longAnswerChunks.join('')
  const now = Date.now()
  const finalResult = {
    schemaVersion: 1 as const,
    sessionId,
    turnId,
    runId,
    assistantMessageId,
    text: fullAnswer,
    publishedAt: now,
    items: []
  }
  history.push({
    id: assistantMessageId,
    role: 'assistant',
    content: fullAnswer,
    conversationId: turnId,
    createdAt: now,
    modelId,
    metadata: { rootRunId: runId, turnId, turnItemId: `${turnId}:w0:i2:text`, turnItemKind: 'answer', finalResult }
  })
  publish({ finalResult })
  publish({ run: setRun({ status: 'succeeded', finishedAt: now }) })
  activeStream?.end('data: [DONE]\n\n')
  activeStream = undefined
}

const server = createServer((request, response) => {
  void (async () => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    const sessionId = url.searchParams.get('sessionId') ?? ''
    response.setHeader('content-type', 'application/json')
    if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) {
      throw new Error(`Unauthenticated ${path}`)
    }
    let raw = ''
    for await (const part of request) raw += part.toString()
    const parsed: unknown = raw ? JSON.parse(raw) : {}
    const input = record(parsed) ? parsed : {}

    if (path === '/api/v1/chat/admission/context') {
      const matching = current?.sessionId === sessionId ? current : null
      response.end(envelope({
        protocolVersion: 1,
        tenantId: 'p2-tenant',
        sessionId,
        namespace,
        transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 },
        root: matching,
        predecessor: matching ? { runId: matching.runId, attemptId: matching.attemptId, version: matching.version } : null
      }))
      return
    }

    if (path === '/api/v1/chat/continuation/receipt') {
      const accepted = continuationReceipts.get(String(input.requestKey))
      response.end(envelope(accepted
        ? { protocolVersion: 1, status: 'accepted', ...accepted }
        : { protocolVersion: 1, status: 'absent', namespace, sessionId: input.sessionId, requestKey: input.requestKey }))
      return
    }

    if (path === '/api/v1/chat/tool-response' && request.method === 'POST') {
      response.end(envelope({ accepted: true }))
      void resumeTurn1AfterApproval()
      return
    }

    if (path === '/api/v1/chat/cancel' && current) {
      publish({ run: setRun({ status: 'cancelled', finishedAt: Date.now(), stopReason: 'User stopped' }) })
      activeStream?.end('data: [DONE]\n\n')
      activeStream = undefined
      response.end(envelope({ sessionId: current.sessionId, runId: current.runId, cancelled: true, settled: true }))
      return
    }

    if (path === '/api/v1/chat' && request.method === 'POST') {
      if (record(input.toolResponse)) {
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        activeStream = response
        await resumeTurn1AfterApproval()
        return
      }
      if (record(input.continuation)) {
        if (!current) throw new Error('Missing continued root')
        const { requestKey, bodyDigest, ...selector } = input.continuation
        const digest = createHash('sha256').update(canonicalAdmissionJson({
          selector,
          transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 },
          body: { sessionId: current.sessionId }
        })).digest('hex')
        if (digest !== bodyDigest) throw new Error('Continuation digest mismatch')
        const previousAttemptId = current.attemptId!
        attempt++
        sequence = 0
        projection.length = 0
        const now = Date.now()
        const nextId = `p2-assistant-${turnSeq}-att-${attempt}`
        const receipt = {
          ...input.continuation,
          sessionId: current.sessionId,
          rootRunId: current.runId,
          turnId: current.turnId,
          userMessageId: current.userMessageId,
          assistantMessageId: nextId,
          assistantIdentityKind: 'continuation-segment' as const,
          assistantAnchorId: `p2-assistant-${turnSeq}-att-1`,
          attemptId: `attempt-${attempt}`,
          previousAttemptId,
          rootVersion: current.version + 1,
          rootSequence: current.seq,
          acceptedAt: now
        }
        current = setRun({
          assistantMessageId: nextId,
          attemptId: `attempt-${attempt}`,
          status: 'running',
          error: undefined,
          stopReason: undefined,
          startedAt: now,
          finishedAt: undefined,
          continuationReceipt: receipt as RootRun['continuationReceipt']
        })
        continuationReceipts.set(String(requestKey), { receipt, run: current })
        const resumedText = 'P2_RESUMED_PART2：中断续跑后的补充结论。'
        history.push({
          id: nextId,
          role: 'assistant',
          content: resumedText,
          conversationId: current.turnId,
          createdAt: now,
          modelId,
          metadata: {
            rootRunId: current.runId,
            turnId: current.turnId,
            attemptId: current.attemptId,
            assistantSegmentId: nextId,
            turnItemId: `${current.turnId}:w0:i1:text`,
            turnItemKind: 'answer'
          }
        })
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        activeStream = response
        publish({ run: current })
        publish({ assistantSegment: { runId: current.runId, turnId: current.turnId, attemptId: current.attemptId!, messageId: nextId, createdAt: now } })
        publish({ turnItem: { itemId: `${current.turnId}:w0:i1:text`, turnId: current.turnId, kind: 'answer', phase: 'started' } })
        publish({ content: resumedText })
        publish({ turnItem: { itemId: `${current.turnId}:w0:i1:text`, turnId: current.turnId, kind: 'answer', phase: 'completed', role: 'answer' } })
        const finalResult = {
          schemaVersion: 1 as const,
          sessionId: current.sessionId,
          turnId: current.turnId,
          runId: current.runId,
          assistantMessageId: nextId,
          text: `P2_INTERRUPTED_PART1：中断前已输出的第一段。\n\n${resumedText}`,
          publishedAt: Date.now(),
          items: []
        }
        publish({ finalResult })
        publish({ run: setRun({ status: 'succeeded', finishedAt: Date.now() }) })
        activeStream.end('data: [DONE]\n\n')
        activeStream = undefined
        return
      }

      turnSeq++
      attempt = 1
      sequence = 0
      projection.length = 0
      const now = Date.now()
      const sid = String(input.sessionId)
      const runId = `p2-run-${turnSeq}`
      const turnId = `p2-turn-${turnSeq}`
      const userId = `p2-user-${turnSeq}`
      const assistantId = `p2-assistant-${turnSeq}-att-1`
      current = {
        schemaVersion: 1,
        runId,
        attemptId: 'attempt-1',
        sessionId: sid,
        turnId,
        userMessageId: userId,
        assistantMessageId: assistantId,
        version: 1,
        seq: turnSeq,
        status: 'running',
        modelId,
        requestConfig: { thinkingMode: false },
        workspacePaths: [workspaceRoot],
        pending: [],
        createdAt: now,
        updatedAt: now,
        startedAt: now
      }
      roots.push(current)
      history.push({
        id: userId,
        role: 'user',
        content: String(input.message),
        conversationId: turnId,
        createdAt: now,
        metadata: { rootRunId: runId, turnId }
      })
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      activeStream = response
      publish({ run: current })
      publish({ userMessage: history.at(-1) })

      if (turnSeq === 1) {
        await emitTurn1UntilApproval(sid)
      } else {
        // Turn 2: stream first half then stay running until user clicks Stop
        history.push({
          id: assistantId,
          role: 'assistant',
          content: 'P2_INTERRUPTED_PART1：中断前已输出的第一段。',
          conversationId: turnId,
          createdAt: now,
          modelId,
          metadata: { rootRunId: runId, turnId, attemptId: 'attempt-1', assistantSegmentId: assistantId }
        })
        publish({ assistantSegment: { runId, turnId, attemptId: 'attempt-1', messageId: assistantId, createdAt: now } })
        publish({ turnItem: { itemId: `${turnId}:w0:i0:text`, turnId, kind: 'answer', phase: 'started' } })
        publish({ content: 'P2_INTERRUPTED_PART1：中断前已输出的第一段。' })
      }
      return
    }

    if (path === '/api/v1/chat/stream') {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      activeStream = response
      response.write(': attached\n\n')
      return
    }

    const matching = current?.sessionId === sessionId ? current : undefined
    if (path === '/api/v1/conversation/display') {
      const rows = matching ? history : []
      const users = rows.filter(row => row.role === 'user')
      response.end(envelope({
        schemaVersion: 1,
        grouping: 'root',
        turns: users.map(row => ({ userMessageId: row.id, conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })),
        messages: rows,
        loadedTurnIds: users.map(row => row.id),
        revision: `p2-${current?.version ?? 0}-${rows.length}`,
        mutationRevision: 'stable',
        backend: 'jsonl',
        completeness: 'complete'
      }))
      return
    }

    if (['/api/v1/cron/capabilities', '/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request'].includes(path)) {
      response.writeHead(404).end(envelope(null))
      return
    }

    const data = path === '/health' ? { status: 'ok' }
      : path === '/meta' ? { version: '2.2.16', buildId: `sha256:${'a'.repeat(64)}`, protocolVersion: 1, toolProfiles: ['general'], subagentSchemaVersion: 1, instanceId: 'p2-e2e-fixture' }
      : path === '/api/v1/models' ? [{ id: modelId, modelId, provider: 'openai', displayName: 'P2 测试模型', isEnabled: true, capabilities: { toolCalling: true, contextWindow: 200000 } }]
      : path === '/api/v1/chat/snapshot' ? {
          schemaVersion: 1,
          sessionId,
          source: matching ? 'live' : 'persisted',
          eventId: matching ? `${streamId()}:${sequence}` : null,
          finished: matching?.status !== 'running',
          projection: matching ? projection : [],
          history: matching ? history : [],
          run: matching,
          runs: matching ? roots : [],
          subagentRuns: [],
          todos: [],
          changes: [],
          commandJobs: []
        }
      : path === '/api/v1/chat/status' ? { running: matching?.status === 'running', finished: matching?.status !== 'running', run: matching, lastEventId: matching ? `${streamId()}:${sequence}` : null }
      : path === '/api/v1/chat/runs' ? { runs: matching ? roots : [] }
      : path === '/api/v1/conversation/history' || path === '/api/v1/conversation/archive' ? (matching ? history : [])
      : path === '/api/v1/conversation/sessions' ? []
      : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
      : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
      : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
      : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: true, agentId: null, metadata: null, agent: null }
      : path === '/api/v1/security/mode' ? { mode: 'safe', sessionId }
      : path === '/api/v1/memory/settings' ? { memoryScope: 'session', effectiveScope: 'session', enabled: false, sessionId }
      : path === '/api/v1/workspace/directory' ? { root: workspaceRoot, entries: [] }
      : path === '/api/v1/workspace/bind' ? { workspaceRoot }
      : []
    response.end(envelope(data))
  })().catch(error => {
    errors.push(String(error))
    if (!response.headersSent) response.writeHead(500)
    response.end(String(error))
  })
})

const conversation = () => page.locator('.work-view').getByRole('region', { name: '协作对话', exact: true })
const normalize = (value: string): string => value.replace(/\r\n/g, '\n')

test.beforeAll(async () => {
  await new Promise<void>((done, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', done)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture port')
  mkdirSync(fixtureRoot, { recursive: true })
  fixture = mkdtempSync(join(fixtureRoot, 'p2-e2e-profile-'))
  writeFileSync(join(fixture, 'settings.json'), JSON.stringify({
    engineMode: 'remote',
    remoteBaseUrl: `http://127.0.0.1:${address.port}`,
    remoteWorkspaceRoot: workspaceRoot,
    autoStartEngine: true,
    lastSessionId: '',
    lastFolder: '',
    lastModelId: modelId,
    thinkingMode: 'off',
    appearance: 'light'
  }))
  const env: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]])
  )
  for (const key of Object.keys(env)) {
    if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY', 'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL'].includes(key.toUpperCase())) {
      delete env[key]
    }
  }
  env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token
  env.AETHER_GLOBAL_DIR = join(fixture, 'global')
  app = await electron.launch({
    args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`],
    cwd: root,
    env
  })
  originalClipboard = await app.evaluate(({ clipboard }) => {
    const image = clipboard.readImage()
    return {
      text: clipboard.readText(),
      html: clipboard.readHTML(),
      rtf: clipboard.readRTF(),
      imageDataUrl: image.isEmpty() ? '' : image.toDataURL()
    }
  })
  page = await app.firstWindow()
  page.on('pageerror', error => errors.push(error.message))
  page.on('crash', () => errors.push('Renderer crashed'))
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    win.setContentSize(1440, 900)
    win.show()
    win.focus()
  })
  await expect(page.locator('.status-bar')).toContainText('引擎就绪', { timeout: 90_000 })
})

test.afterAll(async () => {
  try {
    if (app && originalClipboard) {
      await app.evaluate(({ clipboard, nativeImage }, saved) => {
        clipboard.write({
          text: saved.text,
          html: saved.html,
          rtf: saved.rtf,
          image: saved.imageDataUrl ? nativeImage.createFromDataURL(saved.imageDataUrl) : undefined
        })
      }, originalClipboard)
    }
    await app?.close()
  } finally {
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
    if (fixture) {
      const target = resolve(fixture)
      if (dirname(target) !== fixtureRoot || !basename(target).startsWith('p2-e2e-profile-')) {
        throw new Error('Unsafe test cleanup')
      }
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
})

test('P2 端到端：审批恢复、长流式过程旁白折叠、沙箱拦截提权链路、时间线导出与中断续跑', async ({}, info) => {
  const work = page.locator('.work-view')
  await work.getByRole('button', { name: '新任务', exact: true }).click()
  await work.getByRole('textbox', { name: '任务目标', exact: true }).fill('生成并裁切两张 4:3 图片')
  await work.getByRole('button', { name: '开始任务', exact: true }).click()

  // 1) Approval card appears after sandbox block + unsandboxed retry request
  const approveButton = page.getByRole('button', { name: /允许|批准/ }).first()
  await expect(approveButton).toBeVisible({ timeout: 20_000 })
  await approveButton.click()

  // 2) Long multi-chunk final answer renders cleanly; pre-tool narration stays collapsed inside process
  await expect(conversation()).toContainText('P2_FINAL_ANSWER', { timeout: 20_000 })
  await expect(conversation()).toContainText('图 2（桂林山水）')
  const firstTurn = conversation().locator('.work-conversation-turn').first()
  await expect(firstTurn.locator('.work-message__answer')).not.toContainText('P2_NARRATION_STEP1')
  await expect(firstTurn.locator('.work-message__answer')).not.toContainText('P2_NARRATION_STEP2')

  // 3) Expand outer process panel & inner ProcessSection -> verify linked `.work-escalation-chain` card
  const outerProcessToggle = firstTurn.getByRole('button', { name: /查看记录|过程/ }).first()
  if ((await outerProcessToggle.getAttribute('aria-expanded')) !== 'true') {
    await outerProcessToggle.click()
  }
  const innerStageToggle = firstTurn.getByRole('button', { name: /展开阶段过程/ }).first()
  if (await innerStageToggle.isVisible()) {
    await innerStageToggle.click()
  }
  const chain = firstTurn.locator('.work-escalation-chain')
  await expect(chain).toBeVisible({ timeout: 10_000 })
  await expect(chain).toContainText('被沙箱拦截')
  await expect(chain).toContainText('宿主提权 · 已完成')
  await chain.locator('.work-escalation-chain__header').click()
  await expect(chain.locator('.work-escalation-chain__body')).toContainText('OS 沙箱拦截（language_mode）')
  await expect(chain.locator('.work-escalation-chain__body')).toContainText(escalationReasonText)
  await page.screenshot({ path: info.outputPath('p2-escalation-chain-expanded.png') })

  // 4) Export/Copy chronological Markdown via real UI toolbar -> verify clipboard content
  await work.getByRole('button', { name: '任务更多操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '复制/导出对话', exact: true }).click()
  const toolbar = conversation().getByRole('toolbar', { name: '对话选择工具栏', exact: true })
  await expect(toolbar).toBeVisible()
  await app!.evaluate(({ clipboard }) => clipboard.writeText('P2_EXPORT_SENTINEL'))
  await toolbar.getByRole('button', { name: '复制', exact: true }).click()
  await expect.poll(async () => normalize(await app!.evaluate(({ clipboard }) => clipboard.readText()))).toContain('P2_FINAL_ANSWER')
  const exportedMd = normalize(await app!.evaluate(({ clipboard }) => clipboard.readText()))
  expect(exportedMd).toContain('被沙箱拦截')
  expect(exportedMd).toContain('宿主提权执行')
  expect(exportedMd).toContain('job-p2-blocked-1')
  expect(exportedMd.indexOf('P2_NARRATION_STEP1')).toBeLessThan(exportedMd.indexOf('P2_NARRATION_STEP2'))
  expect(exportedMd.indexOf('P2_NARRATION_STEP2')).toBeLessThan(exportedMd.indexOf('P2_FINAL_ANSWER'))

  // 5) Turn 2: Interrupt mid-stream -> Continue -> verify clean separation & reload persistence
  const input = conversation().getByRole('textbox', { name: '继续对话', exact: true })
  await input.fill('测试中断续跑分段')
  await conversation().locator('.input-composer .work-send').click()
  await expect(conversation()).toContainText('P2_INTERRUPTED_PART1', { timeout: 15_000 })
  await conversation().getByRole('button', { name: '停止任务', exact: true }).click()
  const continueBtn = conversation().locator('.input-composer .input-composer__continue')
  await expect(continueBtn).toBeVisible({ timeout: 15_000 })
  await continueBtn.click()
  await expect(conversation()).toContainText('P2_RESUMED_PART2', { timeout: 15_000 })
  await expect(conversation().locator('.work-conversation-turn')).toHaveCount(2)
  // Reload page and confirm resumed turn remains intact without duplicate user rows
  await page.reload()
  await expect(conversation()).toContainText('P2_FINAL_ANSWER', { timeout: 20_000 })
  await expect(conversation()).toContainText('P2_RESUMED_PART2')
  await expect(conversation().locator('.work-conversation-turn')).toHaveCount(2)
  expect(errors).toEqual([])
})
