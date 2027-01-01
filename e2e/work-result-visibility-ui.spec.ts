/** Real Electron + owned HTTP/SSE: current-turn results wait for settlement,
 * while completed older turns remain visible. Covers waiting, success, failure,
 * cancellation, early published deliveries, and restoration after reload.
 * Published files and their change-review summary coexist after settlement;
 * task lists can be opened within their owning turn in any phase. Checks
 * result separators at fractional display scales in both appearances. */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { createServer, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { ChatSsePayload, EngineFileChange, EngineTodo } from '../src/shared/ipc'
import type { FinalResult } from '../src/shared/final-result'
import type { RootRun } from '../src/shared/root-run'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'

const root = resolve(__dirname, '..'), fixtureRoot = join(root, '.e2e-tmp')
const sessionId = 'work-result-visibility', title = '成果显示时机核对', token = 'result-visibility-token', modelId = 'result-visibility-model'
const workspaceRoot = '/remote/result-visibility'
const runs: RootRun[] = [], history: EngineHistoryRow[] = [], changes: EngineFileChange[] = [], projection: ChatSsePayload[] = []
const todos: EngineTodo[] = []
const errors: string[] = [], chats: Record<string, unknown>[] = [], changeReads: string[][] = []
const admissions = new Map<string, { admission: Record<string, unknown>; run: RootRun }>()
let current: RootRun, stream: ServerResponse | undefined, app: ElectronApplication | undefined, page: Page, fixture = '', storageKey = '', generation = 0
const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const active = (): boolean => ['running', 'waiting'].includes(current.status)

function appendRun(status: RootRun['status'], prompt: string): RootRun {
  const seq = runs.length + 1, at = Date.now(), id = `result-${generation}-${seq}`
  const run: RootRun = { schemaVersion: 1, runId: `${id}-root`, sessionId, turnId: `${id}-turn`,
    userMessageId: `${id}-user`, assistantMessageId: `${id}-assistant`, seq, version: 1, status, modelId,
    pending: [], workspacePaths: [workspaceRoot], createdAt: at, updatedAt: at, startedAt: at,
    ...(['running', 'waiting'].includes(status) ? {} : { finishedAt: at }) }
  // The engine stamps every segment with the root assistant identity so merged
  // replay keeps owning the final-result manifest.
  const metadata = { rootRunId: run.runId, turnId: run.turnId, assistantSegmentId: run.assistantMessageId }
  runs.push(run)
  // Mirror the engine's durable plan receipts: recovery attributes each item to
  // the turn whose successful plan_update first introduced it. Plans land before
  // the final answer, which stays the turn's last assistant row.
  const plan = [{ id: `${id}-todo-done`, step: `第 ${seq} 轮：生成文件`, status: 'done' },
    { id: `${id}-todo-active`, step: `第 ${seq} 轮：核对文件`, status: 'in_progress' }]
  history.push({ id: run.userMessageId, role: 'user', content: prompt, conversationId: run.turnId, createdAt: at, metadata },
    { id: `${id}-plan-call`, role: 'assistant', content: '', conversationId: run.turnId, createdAt: at + 1, metadata,
      toolCall: { id: `${id}-plan`, name: 'plan_update', args: { plan } } },
    { id: `${id}-plan-result`, role: 'tool', toolCallId: `${id}-plan`, content: JSON.stringify({ plan, revision: 1 }), conversationId: run.turnId, createdAt: at + 2, metadata },
    { id: run.assistantMessageId, role: 'assistant', content: `RESULT_CONTENT_${seq}`, conversationId: run.turnId, createdAt: at + 3, metadata })
  changes.push({ id: `${id}-change`, sessionId, turnId: run.turnId, runId: run.runId, path: `${workspaceRoot}/result-${seq}.txt`,
    kind: 'write', oldContent: null, newContent: `RESULT_FILE_${seq}`, isNew: true, truncated: false, status: 'pending', createdAt: at + 1 })
  // Retain a stale in-progress row at settlement: root status, not todo counts,
  // determines whether this process-only feedback should remain on screen.
  todos.push({ id: `${id}-todo-done`, title: `第 ${seq} 轮：生成文件`, status: 'done', priority: 'medium' },
    { id: `${id}-todo-active`, title: `第 ${seq} 轮：核对文件`, description: '核对交付内容与原始要求', status: 'in_progress', priority: 'medium' })
  return run
}
function closeStream(): void { stream?.end('data: [DONE]\n\n'); stream = undefined }
function publish(payload: ChatSsePayload): void {
  projection.push(payload)
  if (stream && !stream.destroyed && !stream.writableEnded) stream.write(`id: ${current.runId}:${projection.length}\ndata: ${JSON.stringify(payload)}\n\n`)
}
function transition(status: RootRun['status']): void {
  current = { ...current, status, version: current.version + 1, updatedAt: Date.now(),
    ...(['running', 'waiting'].includes(status) ? {} : { finishedAt: Date.now() }) }
  runs[runs.length - 1] = current
  for (const [key, value] of admissions) if (value.run.runId === current.runId) admissions.set(key, { ...value, run: current })
  publish({ run: current })
  if (!active()) closeStream()
}
function publishDelivery(): FinalResult {
  const result: FinalResult = { schemaVersion: 1, sessionId, runId: current.runId, turnId: current.turnId,
    assistantMessageId: current.assistantMessageId, text: '结果已准备，仍在收尾。', publishedAt: Date.now(),
    // Deliverable cards cover Office documents and media; incidental .txt assets
    // stay in the results workspace (e5123b0), so publish a real document.
    items: [{ id: `${current.runId}-item`, assetId: `${current.runId}-asset`, path: 'report.docx', name: 'report.docx',
      kind: 'file', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 6, sha256: 'a'.repeat(64) }] }
  const row = history.find(item => item.id === current.assistantMessageId)!
  row.metadata = { ...row.metadata, finalResult: result }
  publish({ finalResult: result })
  return result
}
// Only the follow-up tests hold POSTs open: the HTTP acknowledgement and the
// authoritative SSE row must be observable as separate renderer commits.
type SteerRequest = { message: string; clientMessageId: string; response: ServerResponse }
let pendingSteers: SteerRequest[] | undefined
let failNextChanges = false
function reset(): void {
  failNextChanges = false
  closeStream(); generation++; runs.length = 0; history.length = 0; changes.length = 0; projection.length = 0; todos.length = 0; admissions.clear()
  current = appendRun('succeeded', '已完成的旧轮次')
}
reset()

const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1'), path = url.pathname, id = url.searchParams.get('sessionId') ?? ''
  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) throw new Error(`Unauthenticated ${path}`)
  let raw = ''; for await (const chunk of request) raw += chunk.toString()
  const parsed: unknown = raw ? JSON.parse(raw) : {}, input = record(parsed) ? parsed : {}
  if (path === '/api/v1/chat/admission/context') {
    const owned = id === sessionId ? { ...current, attemptId: `attempt-${current.runId}` } : null
    response.end(envelope({ protocolVersion: 1, tenantId: 'visibility-tenant', sessionId: id,
      namespace: { id: 'visibility-db', generation: 'one' }, transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 },
      root: owned, predecessor: owned ? { runId: owned.runId, attemptId: owned.attemptId, version: owned.version } : null })); return
  }
  if (path === '/api/v1/chat/admission/receipt') {
    const accepted = admissions.get(String(input.requestKey))
    response.end(envelope(accepted ? { protocolVersion: 1, status: 'accepted', receipt: { ...accepted.admission, sessionId,
      rootRunId: accepted.run.runId, turnId: accepted.run.turnId, userMessageId: accepted.run.userMessageId, assistantMessageId: accepted.run.assistantMessageId },
      run: accepted.run, projection: { rootVersion: accepted.run.version, rootAttemptId: `attempt-${accepted.run.runId}`,
        user: { messageId: accepted.run.userMessageId, state: 'projected' }, assistant: { anchorMessageId: accepted.run.assistantMessageId, state: 'persisted', messageId: accepted.run.assistantMessageId } } }
      : { protocolVersion: 1, status: 'absent', namespace: input.namespace, sessionId: input.sessionId, requestKey: input.requestKey })); return
  }
  if (pendingSteers && path === `/api/v1/sessions/${sessionId}/steer` && request.method === 'POST') {
    if (!active() || input.expectedRunId !== current.runId || typeof input.message !== 'string' ||
      typeof input.clientMessageId !== 'string' || !input.clientMessageId) throw new Error(`Unexpected steer: ${raw}`)
    pendingSteers.push({ message: input.message, clientMessageId: input.clientMessageId, response })
    return
  }
  if (path === '/api/v1/chat' && request.method === 'POST') {
    if (input.sessionId !== sessionId || typeof input.message !== 'string' || active()) throw new Error('Unexpected result fixture send')
    chats.push(input); current = appendRun('running', input.message); projection.length = 0
    if (record(input.admission)) admissions.set(String(input.admission.requestKey), { admission: input.admission, run: current })
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }); stream = response
    response.once('close', () => { if (stream === response) stream = undefined })
    publish({ run: current }); publish({ userMessage: history.find(row => row.id === current.userMessageId)! }); publish({ content: `RESULT_CONTENT_${current.seq}` })
    publish({ todo: { todos: [...todos], runId: current.runId, turnId: current.turnId } })
    response.flushHeaders(); return
  }
  if (path === '/api/v1/chat/stream') {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    if (id === sessionId && active()) {
      stream = response; response.once('close', () => { if (stream === response) stream = undefined }); response.flushHeaders()
    } else response.end('data: [DONE]\n\n')
    return
  }
  if (path === '/api/v1/changes') {
    if (failNextChanges) { failNextChanges = false; response.writeHead(500); response.end(JSON.stringify({ error: 'changes unavailable' })); return }
    const rows = id === sessionId ? changes : []; changeReads.push(rows.map(item => item.runId!)); response.end(envelope(rows)); return
  }
  if (path === '/api/v1/workspace/bind') { response.end(envelope({ workspaceRoot })); return }
  const matching = id === sessionId, rows = matching ? history : []
  if (path === '/api/v1/conversation/display') {
    const users = rows.filter(row => row.role === 'user' && !row.metadata?.steer)
    response.end(envelope({ schemaVersion: 1, grouping: 'root', turns: users.map(row => ({ userMessageId: row.id,
      conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })), messages: rows, loadedTurnIds: users.map(row => row.id),
      revision: `visibility-${generation}-${rows.length}-${current.version}`, mutationRevision: `visibility-${generation}`, backend: 'jsonl', completeness: 'complete' })); return
  }
  if (path === '/api/v1/utility/chat' && request.method === 'POST') { response.end(envelope({ text: '[]' })); return }
  if (['/api/v1/cron/capabilities', '/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request'].includes(path)) {
    response.writeHead(404).end(envelope(null)); return
  }
  if (request.method === 'POST' && path === '/api/v1/codegraph/activate') { response.end(envelope({})); return }
  if (request.method !== 'GET') throw new Error(`Unexpected mutation ${request.method} ${path}`)
  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.0.0', buildId: `sha256:${'e'.repeat(64)}`, protocolVersion: 1, toolProfiles: ['general'], subagentSchemaVersion: 1, instanceId: 'result-visibility' }
    : path === '/api/v1/models' ? [{ id: modelId, modelId, provider: 'openai', displayName: '成果时机测试模型', isEnabled: true, capabilities: { toolCalling: true } }]
    : path === '/api/v1/chat/snapshot' ? { schemaVersion: 1, sessionId: id, source: matching && active() ? 'live' : 'persisted',
      eventId: matching && projection.length ? `${current.runId}:${projection.length}` : null, finished: !matching || !active(),
      history: rows, projection: matching ? projection : [], run: matching ? current : undefined, runs: matching ? runs : [], subagentRuns: [], todos: matching ? todos : [], changes: matching ? changes : [], commandJobs: [] }
    : path === '/api/v1/chat/status' ? { running: matching && active(), finished: !matching || !active(), run: matching ? current : undefined, lastEventId: null }
    : path === '/api/v1/chat/runs' ? { runs: matching ? runs : [] }
    : path === '/api/v1/conversation/history' ? rows
    : path === '/api/v1/conversation/sessions' ? [{ sessionId, title, lastAt: current.updatedAt, messageCount: history.length }]
    : path === '/api/v1/workspace/directory' ? { root: workspaceRoot, bindingEpoch: 'visibility-binding', entries: [] }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: true, agentId: null, metadata: null, agent: null }
    : path === '/api/v1/security/mode' ? { mode: 'standard', sessionId: id }
    : path === '/api/v1/memory/settings' ? { memoryScope: 'session', effectiveScope: 'session', enabled: false, sessionId: id }
    : path === '/api/v1/command-jobs' ? { jobs: [] } : []
  response.end(envelope(data))
})().catch(error => { errors.push(String(error)); if (!response.headersSent) response.writeHead(500); response.end(String(error)) }) })

const work = (): Locator => page.locator('.work-view')
const turn = (run: RootRun): Locator => work().locator(`.work-conversation-turn[data-turn-id="message:${run.userMessageId}"]`)
const card = (run: RootRun): Locator => turn(run).getByRole('region', { name: '本轮成果摘要', exact: true })
const taskList = (run: RootRun): Locator => turn(run).getByRole('region', { name: '任务清单', exact: true })
const taskLists = (): Locator => work().getByRole('region', { name: '任务清单', exact: true })
const processToggle = (run: RootRun): Locator => turn(run).locator('.work-message__process-toggle')
async function expectFirstLineAlignment(row: Locator, title: string, markers: string): Promise<void> {
  await expect.poll(() => row.evaluate((element, selectors) => {
    const text = element.querySelector(selectors.title)!
    const firstLineCenter = text.getBoundingClientRect().top + parseFloat(getComputedStyle(text).lineHeight) / 2
    const items = [...element.querySelectorAll(selectors.markers)]
    return items.length ? Math.max(...items.map(item => {
      const rect = item.getBoundingClientRect()
      return Math.abs(rect.top + rect.height / 2 - firstLineCenter)
    })) : Infinity
  }, { title, markers })).toBeLessThan(0.5)
}
async function expectTaskProcess(run: RootRun, state: 'running' | 'waiting' | 'completed' | 'settled', expanded: boolean): Promise<void> {
  const row = turn(run), toggle = processToggle(run)
  await expect(row.locator('.work-message__process-bar:has(> .work-message__process-toggle)')).toHaveAttribute('data-task-state', state)
  await expect(toggle).toBeVisible()
  await expect(toggle).toHaveAttribute('aria-expanded', String(expanded))
  await expect(row.locator('.work-message__processing')).toHaveCount(0)
  if (!expanded) {
    await expect(taskList(run)).toHaveCount(0)
    await expect(row.locator('.work-plan__raw-records')).toHaveCount(0)
  }
  if (state === 'waiting') {
    await expect(toggle).toContainText(expanded ? '收起详情' : '查看进度')
    await expect(row.locator('[data-spin]')).toHaveCount(0)
  }
  if (state === 'completed' && !expanded) await expect(toggle).toHaveText('已完成 · 查看记录')
}
async function expectHeaderSpinning(run: RootRun): Promise<void> {
  const header = turn(run).locator('.work-message__process-bar[data-task-state="running"]')
  const icon = header.locator('.work-plan__active')
  await expect(header.locator('.ui-spinner--bars')).toHaveCount(0)
  await expect(icon).toBeVisible()
  await expect.poll(() => icon.evaluate(el => {
    const style = getComputedStyle(el)
    return { name: style.animationName, state: style.animationPlayState }
  })).toEqual({ name: 'plan-working', state: 'running' })
}
async function expectHeaderQuiet(run: RootRun): Promise<void> {
  const header = turn(run).locator('.work-message__process-bar[data-task-state="running"]')
  await expect(header.locator('.work-plan__active')).toHaveCount(0)
  await expect(header.locator('.ui-spinner--bars')).toHaveCount(0)
}
async function openRunningPlan(run: RootRun): Promise<void> {
  await expectTaskProcess(run, 'running', true)
  await expect(taskList(run)).toBeVisible()
  await expectHeaderQuiet(run)
}
async function collapseRunningPlan(run: RootRun): Promise<void> {
  await expect(processToggle(run)).toHaveAttribute('aria-expanded', 'true')
  await processToggle(run).click()
  await expectTaskProcess(run, 'running', false)
  await expectHeaderSpinning(run)
}
async function begin(prompt: string): Promise<RootRun> {
  const before = chats.length
  await work().getByRole('textbox', { name: '继续对话', exact: true }).fill(prompt)
  const send = work().getByRole('button', { name: '发送', exact: true }); await expect(send).toBeEnabled(); await send.click()
  await expect.poll(() => chats.length).toBe(before + 1)
  await expect(turn(current)).toContainText(`RESULT_CONTENT_${current.seq}`)
  await expect.poll(() => changeReads.some(ids => ids.includes(current.runId))).toBe(true)
  await openRunningPlan(current)
  await expect(taskLists()).toHaveCount(1)
  return { ...current }
}

test.describe.serial('本轮成果只在运行结束后显示', () => {
  test.beforeAll(async () => {
    mkdirSync(fixtureRoot, { recursive: true }); fixture = mkdtempSync(join(fixtureRoot, 'result-visibility-profile-'))
    await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing fixture port')
    const origin = `http://127.0.0.1:${address.port}`
    storageKey = 'aether.work.state.v1:' + encodeURIComponent(engineStorageKey({ mode: 'remote', baseUrl: origin }))
    writeFileSync(join(fixture, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: origin, remoteWorkspaceRoot: workspaceRoot,
      autoStartEngine: true, lastSessionId: '', lastFolder: '', lastModelId: modelId, appearance: 'light', thinkingMode: 'off', showConversationUsage: true }))
    const env = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => value === undefined ? [] : [[key, value]]))
    for (const key of Object.keys(env)) if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AETHER_IDE_REMOTE_API_KEY', 'AETHER_IDE_REMOTE_BEARER_TOKEN', 'AETHER_IDE_REMOTE_AUTH_URL'].includes(key.toUpperCase())) delete env[key]
    env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = token; env.AETHER_GLOBAL_DIR = join(fixture, 'global')
    app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`], cwd: root, env })
    page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message)); page.on('crash', () => errors.push('Renderer crashed'))
    await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setContentSize(1440, 1000); window.show(); window.focus() })
    await expect(page.locator('.status-bar')).toContainText('引擎就绪', { timeout: 90_000 })
  })
  test.beforeEach(async ({}, info) => {
    reset()
    await page.evaluate(({ key, sessionId, title, modelId, workspaceRoot }) => {
      const state = { tasks: [{ id: sessionId, title, status: 'done', draft: '', mentions: [],
        createdAt: Date.now(), updatedAt: Date.now(), workspacePath: workspaceRoot, modelId, attachments: [], sources: [] }], activeTaskId: sessionId }
      localStorage.setItem(key, JSON.stringify(state))
      if (window.aether?.storage?.set(key, state)) window.aether.storage.flush()
      localStorage.setItem('aether.work.view.v1', JSON.stringify({ page: 'home', collapsed: false, workspace: false, tab: 'files', pane: 'conversation', ratio: 50 }))
    }, { key: storageKey, sessionId, title, modelId, workspaceRoot })
    await page.reload(); await expect(work().getByRole('heading', { name: title, exact: true })).toBeVisible()
    if (info.title.startsWith('V1 ')) await expect(turn(runs[0])).toContainText('RESULT_CONTENT_1')
    else await expect(card(runs[0])).toBeVisible()
    await expect(taskLists()).toHaveCount(0)
  })
  test.afterEach(async ({}, info) => {
    if (info.status !== info.expectedStatus && page && !page.isClosed()) {
      const path = info.outputPath('result-visibility-failure.png'); await page.screenshot({ path }); await info.attach('失败页面', { path, contentType: 'image/png' })
    }
    await info.attach('app-errors', { body: JSON.stringify({ errors, chats, changeReads }, null, 2), contentType: 'application/json' })
    expect(errors).toEqual([])
  })
  test.afterAll(async () => {
    closeStream()
    try { await app?.close() } finally {
      server.closeAllConnections(); if (server.listening) await new Promise<void>(done => server.close(() => done()))
      if (fixture) { const target = resolve(fixture); if (dirname(target) !== fixtureRoot || !basename(target).startsWith('result-visibility-profile-')) throw new Error('Unsafe result fixture cleanup')
        rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
    }
  })

  test('V1 无清单时运行过程默认展开，收起后显示当前操作，手动展开保持到完成', async () => {
    await work().getByRole('textbox', { name: '继续对话', exact: true }).fill('读取并核对内容')
    await work().getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => current.seq).toBe(2)
    const run = { ...current }, row = turn(run)
    publish({ todo: { todos: [], runId: run.runId, turnId: run.turnId } })
    const change = changes.find(item => item.runId === run.runId)!
    const tool = { id: `${run.runId}-verify`, name: 'write_file' }
    publish({ toolCall: { ...tool, args: { path: change.path, data: change.newContent } } })
    const toggle = processToggle(run)
    const headline = toggle.locator('.work-plan__headline')
    const innerStatus = row.locator('.work-process-section__running')
    await expectTaskProcess(run, 'running', true)
    await expect(innerStatus).toBeVisible()
    await expect(headline).toHaveCount(0)
    await expect(toggle).toContainText('收起详情')
    await toggle.click()
    await expectTaskProcess(run, 'running', false)
    await expect(row.locator('.work-message__process-viewport')).toHaveCount(0)
    await expect(headline).toBeVisible()
    await expect(headline).not.toContainText('正在处理任务')
    publish({ toolResult: { ...tool, success: true, output: '已保存', metadata: { changes: [{ ...change, toolCallId: tool.id }] } } })
    await expect(headline).toHaveText('正在处理任务…')
    await toggle.click()
    await expect(innerStatus).toHaveText('正在处理任务…')
    await expect(headline).toHaveCount(0)
    await toggle.click()
    publish({ content: '结果已准备，仍在收尾。' })
    await expect(row.locator('.work-message__body')).toHaveText('结果已准备，仍在收尾。')
    await toggle.click()
    await expect(row.locator('.work-message__process-viewport')).toBeVisible()
    const result = publishDelivery()
    transition('succeeded')
    await expect(row.locator('.work-message__answer')).toHaveText(result.text)
    await expectTaskProcess(run, 'completed', true)
    await expect(row.locator('.work-message__process-viewport')).toBeVisible()
    await toggle.click()
    await expectTaskProcess(run, 'completed', false)
    const fileSummary = row.locator('.work-message__process-bar > .work-message__file-summary .work-message__file-summary-trigger')
    await expect(fileSummary).toHaveText('已修改 1 个文件')
    const labelBottomOffset = await fileSummary.evaluate(button => {
      const bar = button.closest('.work-message__process-bar')!
      const textBottom = (label: Element): number => {
        const range = document.createRange()
        range.selectNodeContents(label)
        return range.getBoundingClientRect().bottom
      }
      return Math.abs(textBottom(bar.querySelector('.work-plan__headline')!) - textBottom(button.firstElementChild!))
    })
    expect(labelBottomOffset).toBeLessThan(0.5)
    await fileSummary.click()
    await expect(page.locator('.work-message__file-summary-card')).toBeVisible()
    await expect(row.locator('.work-message__process-viewport')).toHaveCount(0)
    await expect(row.locator('.work-message__answer')).toHaveText(result.text)
  })

  test('V1 折叠目标下的正文随流显示，发布后原位保留且只显示一次', async () => {
    await work().getByRole('textbox', { name: '继续对话', exact: true }).fill('核对结果并汇总')
    await work().getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => current.seq).toBe(2)
    const run = { ...current }
    const list = taskList(run)
    await openRunningPlan(run)
    const goal: EngineTodo = { id: 'verify', kind: 'goal', title: '核对结果', priority: 'medium', status: 'in_progress' }
    publish({ todo: { todos: [goal], runId: run.runId, turnId: run.turnId } })
    const tool = { id: `${run.runId}-verify`, name: 'read_file', planStepId: goal.id }
    publish({ toolCall: { ...tool, args: { path: 'report.md' } } })
    publish({ toolResult: { ...tool, success: true, output: '已核对' } })
    await expect(list.locator('[data-todo-id="verify"] > details')).not.toHaveAttribute('open')
    const header = processToggle(run)
    const expectHeaderCentered = async (action: string): Promise<void> => {
      await expect(header.getByText(action, { exact: true })).toBeVisible()
      await expect.poll(() => header.evaluate(element => {
        const centers = Array.from(element.children, child => {
          const rect = child.getBoundingClientRect()
          return rect.top + rect.height / 2
        })
        return Math.max(...centers) - Math.min(...centers)
      })).toBeLessThan(0.25)
    }
    await expectHeaderCentered('收起详情')
    await collapseRunningPlan(run)
    await expect(header).toContainText('核对结果')
    await expectHeaderCentered('查看进度')
    const body = turn(run).locator('.work-message__body')
    const answer = turn(run).locator('.work-message__answer')
    publish({ content: '结果已准备，' })
    await expect(body).toBeVisible()
    await expect(body).toHaveText('结果已准备，')
    const markdown = await body.locator('.md').elementHandle()
    publish({ content: '仍在收尾。' })
    await expect(body).toHaveText('结果已准备，仍在收尾。')
    await expect(answer).toHaveCount(0)
    const result = publishDelivery()
    await expect(body).toHaveText(result.text)
    transition('succeeded')
    await expect(answer).toHaveText(result.text)
    await expect(body).toHaveCount(0)
    expect(await answer.locator('.md').evaluate((element, original) => element === original, markdown)).toBe(true)
    await expect(turn(run).getByText(result.text, { exact: true })).toHaveCount(1)
    await expectTaskProcess(run, 'settled', false)
    await expect(processToggle(run)).toContainText('0 / 1 项目标完成')
  })

  test('V1 运行中保留最近一段说明，新工具启动不秒没，新说明替换后归回记录', async ({}, info) => {
    await work().getByRole('textbox', { name: '继续对话', exact: true }).fill('复现问题并核对会话')
    await work().getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => current.seq).toBe(2)
    const run = { ...current }, row = turn(run)
    const body = row.locator('.work-message__body')
    const records = row.locator('.work-plan__raw-records')
    const first = { id: `${run.runId}-first`, name: 'read_file' }
    publish({ toolCall: { ...first, args: { path: 'a.ts' } } })
    publish({ toolResult: { ...first, success: true, output: 'ok' } })
    const note1 = '已经复现两个问题，接下来会核对桌面会话的状态。'
    publish({ content: note1 })
    await expect(body).toContainText(note1)
    const initialBody = await body.elementHandle()
    // Next tool starts: narration must remain mounted and visible outside collapsed records.
    const next = { id: `${run.runId}-next`, name: 'grep' }
    publish({ toolCall: { ...next, args: { pattern: 'foo' } } })
    await expect(records).not.toHaveAttribute('open')
    await expect(body).toContainText(note1)
    expect(await body.evaluate((el, prev) => el === prev, initialBody)).toBe(true)
    await page.mouse.move(10, 10)
    await row.screenshot({ path: info.outputPath('narration-kept-during-tool.png'), animations: 'disabled' })
    // New narration arrives: replaces the outside slot and moves the previous one into records.
    publish({ toolResult: { ...next, success: true, output: 'done' } })
    const note2 = '桌面会话状态核对完成，准备汇总结果。'
    publish({ content: note2 })
    await expect(body).toContainText(note2)
    await expect(body).not.toContainText(note1)
    await records.locator('.work-plan__raw-summary').click()
    const section = records.locator('.work-process-section__toggle').first()
    await section.click()
    await expect(records).toContainText(note1)
    await expect(records).not.toContainText(note2)
    const final = publishDelivery()
    transition('succeeded')
    await expect(row.locator('.work-message__answer')).toHaveText(final.text)
    await expect(body).toHaveCount(0)
  })

  test('V1 一级目标统计与二级步骤进展、结果回看', async ({}, info) => {
    await work().getByRole('textbox', { name: '继续对话', exact: true }).fill('核对工作区和附件')
    await work().getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => current.seq).toBe(2)
    const run = { ...current }
    const list = taskList(run)
    await expectTaskProcess(run, 'running', true)
    const frame: EngineTodo[] = [
      { id: 'preview', kind: 'step', parentId: 'files', title: '图片预览', priority: 'medium', status: 'done', progressText: '核对原图', resultText: '刷新后仍可读' },
      { id: 'space', kind: 'goal', title: '工作区', priority: 'medium', status: 'done', resultText: '已合并重复请求' },
      { id: 'files', kind: 'goal', title: '本地附件', priority: 'high', status: 'in_progress', updatedAt: Date.now() - 12000, progressText: '正在验证发送' },
      { id: 'send', kind: 'step', parentId: 'files', title: '等待发送', priority: 'medium', status: 'in_progress', progressText: '检查取消' }
    ]
    const update = () => publish({ todo: { todos: [...frame], runId: run.runId, turnId: run.turnId } })
    update()
    await expect(processToggle(run)).toContainText('任务进度')
    await expect(processToggle(run)).not.toContainText('正在验证发送')
    await expectHeaderQuiet(run)
    await page.mouse.move(10, 10)
    await page.screenshot({ path: info.outputPath('running.png'), animations: 'disabled' })
    await collapseRunningPlan(run)
    await expect(processToggle(run)).toContainText('正在验证发送')
    await expect(processToggle(run)).not.toContainText('2 项进行中')
    await page.mouse.move(10, 10)
    await page.screenshot({ path: info.outputPath('running-collapsed.png'), animations: 'disabled' })
    await processToggle(run).click()
    await openRunningPlan(run)
    const previewTool = { id: `${run.runId}-preview`, name: 'read_file', planStepId: 'preview' }
    publish({ toolCall: { ...previewTool, args: { path: 'preview.png' } } })
    publish({ toolResult: { ...previewTool, success: true, output: '已读取原图' } })
    const toggle = turn(run).locator('.work-message__process-toggle')
    const goal = list.locator('[data-todo-id="files"]')
    await expect(goal.locator('summary').first()).toContainText('正在验证发送')
    await expect(list.locator('.work-progress-panel__todos > li > details > summary')).toHaveCount(2)
    await expectTaskProcess(run, 'running', true)
    const header = goal.locator(':scope > details > summary')
    const node = header.locator('.work-plan__icon')
    await expect(node).toHaveText('')
    await expect(node.locator('.work-plan__active')).toBeVisible()
    await expect(goal.locator('.work-plan__steps [data-spin]')).toHaveCount(0)
    const elapsed = header.locator('.work-plan__elapsed')
    await expect(elapsed).toHaveCount(0)
    await expect(header).toHaveAccessibleName(/本地附件.*正在验证发送.*进行中/)
    const activeTool = { id: `${run.runId}-send`, name: 'read_file', planStepId: 'send' }
    publish({ toolCall: { ...activeTool, args: { path: 'sending.png' } } })
    await expect(header.locator('.work-plan__preview')).toHaveText('正在验证发送')
    await expect(header).not.toContainText('sending.png')
    await expect(list.locator('[data-todo-id="space"]')).not.toContainText('sending.png')
    publish({ toolResult: { ...activeTool, success: true, output: '已读取' } })
    await expect(header.locator('.work-plan__preview')).toHaveText('正在验证发送')
    await expect(goal.getByText('图片预览')).toBeHidden()
    await goal.locator('summary').first().press('Enter')
    await expect(goal.locator('[data-todo-id="send"][data-spin]')).toHaveCount(1)
    await expect(goal.locator('[data-todo-id="preview"][data-spin]')).toHaveCount(0)
    await expect(goal.getByText('图片预览')).toBeVisible()
    await goal.locator('.work-plan__record-summary', { hasText: '工具调用' }).click()
    await expect(goal.locator('.work-plan__records').getByText('preview.png', { exact: false })).toBeVisible()
    await expect(goal.locator('.work-plan__records').getByText('sending.png', { exact: false })).toBeVisible()
    const space = list.locator('[data-todo-id="space"]')
    await expect(space).toBeVisible()
    await expect(space.locator('.work-plan__records').getByText('preview.png', { exact: false })).toHaveCount(0)
    for (const text of ['核对原图', '刷新后仍可读', '检查取消']) await expect(goal.getByText(text, { exact: false }).first()).toBeVisible()
    const question = '是否将核对结果和原图一起发送？'
    const ask = { requestId: 'confirm-send', toolCallId: 'ask-send', kind: 'ask' as const, status: 'pending' as const,
      toolName: 'ask_user', args: { question, options: ['一起发送', '只发送核对结果'] }, question }
    publish({ ask_user: { toolCallId: ask.toolCallId, requestId: ask.requestId, ...ask.args } })
    current = { ...current, pending: [ask] }
    transition('waiting')
    await expectTaskProcess(run, 'waiting', false)
    await expect(toggle).toContainText('等你补充')
    const form = work().getByRole('form', { name: '补充信息' })
    await expect(form.getByText(question, { exact: true })).toBeVisible()
    await expect(form.getByRole('button', { name: '提交回复' })).toBeInViewport()
    await page.mouse.move(10, 10)
    await page.screenshot({ path: info.outputPath('waiting.png'), animations: 'disabled' })
    await toggle.click()
    await expect(list).toBeVisible()
    await expect(goal).toHaveAttribute('data-status', 'waiting')
    await expect(goal.locator('> details > summary .work-plan__icon')).toHaveAttribute('data-kind', 'waiting')
    await expect(goal.locator('> details > summary .work-plan__state')).toHaveText('等待确认')
    await expect(goal.locator('> details > summary .work-plan__active')).toHaveCount(0)
    await expect(list.locator('[data-spin]')).toHaveCount(0)
    await expect(goal.locator('[data-todo-id="send"]')).toHaveAttribute('data-status', 'waiting')
    await expect(goal.locator('[data-todo-id="send"] .work-plan__icon')).toHaveAttribute('data-kind', 'waiting')
    const send = goal.locator('[data-todo-id="send"]')
    await expect(send.locator('.work-plan__state')).toHaveText('等待确认')
    const markers = ':scope > :is(.work-plan__icon, .work-plan__state, .work-plan__arrow)'
    await expectFirstLineAlignment(header, '.work-plan__copy', markers)
    await expectFirstLineAlignment(send, '.work-plan__step-title', markers)
    await historyShot('waiting-goal-dark')
    const themeToggle = page.getByRole('button', { name: /切换到(?:浅色|深色)主题/ })
    if (process.env.AETHER_E2E_HISTORY_SHOTS === '1' && await themeToggle.count()) {
      await themeToggle.click()
      await historyShot('waiting-goal-light')
      await themeToggle.click()
    }
    current = { ...current, pending: [{ ...ask, status: 'answered', output: '一起发送' }] }
    transition('running')
    await expect(form).toHaveCount(0)
    await expect(goal).toHaveAttribute('data-status', 'in_progress')
    await expect(goal.locator('> details > summary .work-plan__icon')).toHaveAttribute('data-kind', 'in_progress')
    await expect(goal.locator('> details > summary .work-plan__state')).toHaveCount(0)
    await expectTaskProcess(run, 'running', true)
    await header.click()
    await expect(goal.locator('[data-todo-id="send"][data-spin]')).toHaveCount(1)
    frame[2] = { ...frame[2], status: 'done', resultText: '附件验证通过' }
    frame[3] = { ...frame[3], status: 'done' }
    update()
    await expectTaskProcess(run, 'running', true)
    await expect(elapsed).toHaveCount(0)
    await expect(header.locator('.work-plan__icon svg')).toBeVisible()
    await expect(goal.locator('.work-plan__detail')).toContainText('附件验证通过')
    await expect(goal.locator('.work-plan__detail')).toContainText('正在验证发送')
    await goal.locator('summary').first().click()
    await expect(goal.locator('summary').first()).toContainText('附件验证通过')
    await collapseRunningPlan(run)
    const conclusion = '工作区与附件已核对，图片预览和附件发送均通过验证。'
    publish({ content: conclusion })
    transition('succeeded')
    await expectTaskProcess(run, 'completed', false)
    await expect(turn(run).locator('.work-message__answer')).toHaveText(conclusion)
    await page.mouse.move(10, 10)
    await page.screenshot({ path: info.outputPath('completed.png'), animations: 'disabled' })
    await toggle.click()
    await expect(toggle).toContainText('2 / 2 项目标完成')
    await list.locator('[data-todo-id="files"] > details > summary').click()
    await expect(list.getByText('图片预览')).toBeVisible()
  })

  test('V1 多目标共享请求、大列表按需展开与文件变更失败重试', async () => {
    await work().getByRole('textbox', { name: '继续对话', exact: true }).fill('验证共享缓存与大列表')
    await work().getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => current.seq).toBe(2)
    const run = { ...current }
    const list = taskList(run)
    await openRunningPlan(run)
    const frame: EngineTodo[] = [
      { id: 'g1', kind: 'goal', title: '批量处理', priority: 'high', status: 'in_progress', progressText: '执行工具中' },
      { id: 's1', kind: 'step', parentId: 'g1', title: '读取多个文件', priority: 'medium', status: 'in_progress' },
      { id: 'g2', kind: 'goal', title: '补充核对', priority: 'medium', status: 'pending' }
    ]
    publish({ todo: { todos: [...frame], runId: run.runId, turnId: run.turnId } })
    for (let i = 1; i <= 15; i++) {
      const tool = { id: `${run.runId}-t${i}`, name: `tool_${i}`, planStepId: 's1' }
      publish({ toolCall: { ...tool, args: {} } })
      publish({ toolResult: { ...tool, success: true, output: 'ok' } })
    }
    changes.push({
      id: `${run.runId}-chg-1`, sessionId, runId: run.runId, turnId: run.turnId,
      toolCallId: `${run.runId}-t1`, path: '/tmp/batch-demo.ts', displayPath: 'batch-demo.ts',
      kind: 'write', oldContent: null, newContent: 'export {}', truncated: false, status: 'pending', createdAt: Date.now()
    })
    const g1 = list.locator('[data-todo-id="g1"]')
    const g2 = list.locator('[data-todo-id="g2"]')
    failNextChanges = true
    await g1.locator('summary').first().click()
    const records = g1.locator('.work-plan__records')
    await expect(records.getByText('工具调用 · 15')).toBeVisible()
    await records.locator('.work-plan__record-summary', { hasText: '工具调用 · 15' }).click()
    await expect(records.getByRole('button', { name: '展开其余 3 条' })).toBeVisible()
    await expect(records.getByText('tool_15')).toHaveCount(0)
    await records.getByRole('button', { name: '展开其余 3 条' }).click()
    await expect(records.getByText('tool_15')).toBeVisible()
    await expect(records.getByRole('button', { name: '收起' })).toBeVisible()
    await expect(records.getByRole('button', { name: '重新加载文件变更' })).toBeVisible()
    changeReads.length = 0
    await records.getByRole('button', { name: '重新加载文件变更' }).click()
    await records.locator('.work-plan__record-summary', { hasText: '文件变更' }).click()
    await expect(records.getByText('batch-demo.ts', { exact: false })).toBeVisible()
    const readsAfterRetry = changeReads.length
    expect(readsAfterRetry).toBeGreaterThanOrEqual(1)
    await g2.locator('summary').first().click()
    await expect(g2.locator('.work-plan__detail')).toBeVisible()
    expect(changeReads.length).toBe(readsAfterRetry)
  })

  async function toggleMode(): Promise<void> {
    await page.getByRole('complementary', { name: '应用导航' }).getByRole('button', { name: '更多', exact: true }).click()
    await page.getByRole('region', { name: '更多功能' }).getByRole('button', { name: '设置', exact: true }).click()
    const settings = page.getByRole('dialog', { name: '设置', exact: true })
    await settings.getByRole('tab', { name: '对话与执行', exact: true }).click()
    await expect(settings.getByRole('switch', { name: /任务模式/ })).toHaveCount(1)
    await settings.getByRole('switch', { name: '任务模式', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect(settings).toBeHidden()
  }

  async function historyShot(name: string): Promise<void> {
    if (process.env.AETHER_E2E_HISTORY_SHOTS === '1') {
      await page.mouse.move(10, 10)
      await page.locator('.work-conversation').evaluate(async root => {
        await Promise.allSettled(root.getAnimations({ subtree: true })
          .filter(animation => animation.effect?.getComputedTiming().iterations !== Infinity)
          .map(animation => animation.finished))
      })
      await page.screenshot({ path: join(fixtureRoot, 'history-tasks', `${name}.png`), animations: 'disabled' })
    }
  }

  // Give these cases a fresh persisted turn, without changing appendRun's
  // deliberately stale plan or the snapshot seen by other tests.
  const archivedGoal = { id: 'archive', step: '归档合同', status: 'completed', kind: 'goal', resultText: '已按日期归档三份合同' } as const
  async function loadHistoryTurn(withPlan: boolean): Promise<RootRun> {
    reset()
    const run = current, call = history[1], result = history[2]
    const id = `${run.runId}-history`, name = withPlan ? 'plan_update' : 'read_file'
    // Only the successful tool result carries the authoritative completion note.
    const args = withPlan ? { plan: [{ id: archivedGoal.id, step: archivedGoal.step, kind: archivedGoal.kind, status: 'completed' }] }
      : { path: `${workspaceRoot}/archive-index.md` }
    call.toolCall = { id, name, args }
    result.toolCallId = id
    result.toolName = name
    result.success = true
    result.metadata = { ...result.metadata, success: true }
    result.content = withPlan ? JSON.stringify({ plan: [archivedGoal] }) : '合同索引：共三份合同'
    changes.length = todos.length = 0
    if (withPlan) todos.push({ id: archivedGoal.id, title: archivedGoal.step, kind: 'goal', priority: 'medium', status: 'done', resultText: archivedGoal.resultText })
    await page.reload()
    await expect(turn(run)).toContainText('RESULT_CONTENT_1')
    return run
  }

  test('V1 历史任务 · 新计划替换旧表后仍可展开上轮任务，刷新后可回看', async () => {
    const previous = await loadHistoryTurn(true)
    const toggle = processToggle(previous)
    await expectTaskProcess(previous, 'completed', false)
    // The next POST publishes and persists only the new plan. Recovery must
    // now use the old plan_update result rather than the session-wide table.
    todos.length = 0
    await work().getByRole('textbox', { name: '继续对话', exact: true }).fill('生成新一轮报告')
    await work().getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => current.seq).toBe(2)
    const next = current
    await openRunningPlan(next)
    await expect(taskList(next)).toContainText('第 2 轮：生成文件')
    await expect(taskList(next).locator('[data-todo-id="archive"]')).toHaveCount(0)
    const review = async (shot: string): Promise<void> => {
      await expectTaskProcess(previous, 'completed', false)
      await toggle.click()
      await expectTaskProcess(previous, 'completed', true)
      await expect(toggle).toContainText('已完成 1 项')
      const list = taskList(previous)
      await expect(list.locator('.work-plan__row')).toHaveCount(1)
      const row = list.locator('[data-todo-id="archive"][data-status="done"]')
      await row.locator('summary').click()
      const detail = row.locator('.work-plan__detail')
      await expect(detail).toBeVisible()
      await expect(detail).toContainText(archivedGoal.resultText)
      await expect(list).not.toContainText('第 2 轮')
      await expect(list.locator('[data-spin]')).toHaveCount(0)
      await historyShot(shot)
      await toggle.click()
      await expect(list).toHaveCount(0)
    }
    await review('plan-replaced')
    await page.reload()
    await expectTaskProcess(next, 'running', true)
    await expect(taskList(next).locator('.work-plan__row')).toHaveCount(2)
    await expect(taskList(next)).toContainText('第 2 轮：生成文件')
    await expect(taskList(next)).not.toContainText('归档合同')
    await expect(taskList(next).locator('[data-spin]')).toHaveCount(1)
    await review('plan-live-reloaded')
    await collapseRunningPlan(next)
    transition('succeeded')
    await expectTaskProcess(next, 'settled', false)
    await expect(taskList(next)).toHaveCount(0)
    await page.reload()
    await expect(turn(next)).toContainText('RESULT_CONTENT_2')
    await review('plan-reloaded')
  })

  test('V1 历史任务 · 无计划的已完成轮按需查看工具，普通模式保留原过程', async () => {
    const run = await loadHistoryTurn(false), group = turn(run)
    const toggle = group.locator('.work-message__process-toggle')
    const stage = group.locator('.work-process-section__toggle')
    const tool = group.locator(`[data-work-tool-id="${run.runId}-history"]`)
    await expectTaskProcess(run, 'completed', false)
    await expect(taskList(run)).toHaveCount(0)
    await expect(stage).toBeHidden()
    await expect(tool).toBeHidden()
    await historyShot('records-collapsed')
    const showTool = async (): Promise<void> => {
      await expect(stage.or(tool).first()).toBeVisible()
      if (await stage.isVisible() && await stage.getAttribute('aria-expanded') === 'false') await stage.click()
      await expect(tool).toBeVisible()
      await expect(tool).toContainText('archive-index.md')
    }
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await showTool()
    await historyShot('records-expanded')
    await toggle.click()
    await expect(tool).toBeHidden()
    await toggleMode()
    try {
      await expect(group.locator('.work-process-section--standalone')).toBeVisible()
      await expect(toggle).toHaveCount(0)
      await showTool()
      await historyShot('records-normal-mode')
    } finally {
      await toggleMode()
    }
  })

  for (const taskMode of [true, false]) {
    test(`V1 补充消息 · 任务模式${taskMode ? '开启' : '关闭'}：拒绝后原位重发、确认、超时与折叠回看`, async () => {
      const requests: SteerRequest[] = []
      pendingSteers = requests
      if (!taskMode) await toggleMode()
      try {
        const composer = work().getByRole('textbox', { name: '继续对话', exact: true })
        await composer.fill('核对报告并归档')
        await work().getByRole('button', { name: '发送', exact: true }).click()
        await expect.poll(() => current.seq).toBe(2)
        const run = { ...current }, group = turn(run), list = taskList(run)
        await expect(group).toContainText(`RESULT_CONTENT_${run.seq}`)
        if (taskMode) await openRunningPlan(run)
        await expect(list).toBeVisible()
        const progress = group.locator(taskMode ? '.work-progress-panel' : '.work-legacy-progress__todo-toggle')
        await expect(progress).toBeVisible()
        // A finished tool gives both views real process content to collapse. Keep
        // the answer and plan fixed while the three delivery states render.
        const tool = { id: `${run.runId}-check`, name: 'read_file' }
        publish({ toolCall: { ...tool, args: { path: 'report.md' } } })
        publish({ toolResult: { ...tool, success: true, output: '核对完成' } })
        publish({ content: '已核对报告正文。' + '\n\n正在确认报告的归档位置。'.repeat(6) })
        await expect(group).toContainText('已核对报告正文。')

        const scroll = work().locator('.work-conversation__scroll')
        const latest = work().getByRole('button', { name: '回到最新', exact: true })
        const tray = work().locator('.work-run-status-tray')
        const stop = work().locator('.input-composer').getByRole('button', { name: '停止任务', exact: true })
        const expectAtBottom = async (): Promise<void> => {
          await expect(latest).toBeHidden()
          await expect(tray).toHaveCount(0)
          await expect(stop).toHaveClass(/input-composer__stop/)
          await expect.poll(() => scroll.evaluate(el => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop))).toBeLessThanOrEqual(2)
        }
        const submit = async (text: string): Promise<void> => {
          await composer.fill(text)
          // Finish the draft tray's entrance before measuring the send itself.
          await tray.evaluate(async tray => {
            await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
            await Promise.allSettled(tray.getAnimations().map(animation => animation.finished))
          })
          await work().getByRole('button', { name: '立即补充', exact: true }).click()
        }
        const text = '归档时保留原始文件', uncertain = '附上核对日期。'.repeat(36)
        const receipt = group.locator('.work-root-followup-receipt').filter({ hasText: text })
        const bubble = receipt.locator('.message__bubble')
        const retry = receipt.getByRole('button', { name: '重新发送', exact: true })
        await submit(text)
        await expect.poll(() => requests.length).toBe(1)
        expect(requests[0].message).toBe(text)
        await expect(receipt).toHaveAttribute('data-delivery-state', 'sending')
        await expect(bubble).toBeVisible()
        const original = await receipt.elementHandle()
        const firstBox = (await bubble.boundingBox())!
        requests[0].response.writeHead(429).end(JSON.stringify({ code: 429, message: 'Too many requests' }))
        await expect(receipt).toHaveAttribute('data-delivery-state', 'failed')
        await expect(retry).toBeEnabled()
        await expect(composer).toHaveText(text)
        await expect(stop).toHaveClass(/work-run-stop/)
        expect(Math.abs((await bubble.boundingBox())!.y - firstBox.y)).toBeLessThanOrEqual(1)
        await retry.click()
        await expect.poll(() => requests.length).toBe(2)
        const { message, clientMessageId, response } = requests[1]
        expect(message).toBe(text)

        const layout = async (state: 'sending' | 'queued' | 'added') => {
          await expect(receipt).toHaveAttribute('data-delivery-state', state)
          await expect(receipt.getByRole('status')).toBeVisible()
          await expect(bubble).toBeVisible()
          await expect(progress).toBeVisible()
          await expect(group.locator(`[data-message-id="${run.userMessageId}"] ~ .work-root-followup-receipt ~ .work-message--assistant`)).toBeVisible()
          await expect(group.getByText(text, { exact: true })).toHaveCount(1)
          // Compare after paint, not the previous frame or a newly mounted copy.
          await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
          expect(await receipt.evaluate((node, first) => node === first, original)).toBe(true)
          const b = (await bubble.boundingBox())!, p = (await progress.boundingBox())!, c = (await composer.boundingBox())!
          return { bubbleX: b.x, bubbleY: b.y, progressX: p.x, progressY: p.y, composerY: c.y }
        }
        const sending = await layout('sending')
        // The receipt must stay put even when the conversation overflows the viewport.
        expect(await scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
        expect(Math.abs(sending.bubbleY - firstBox.y)).toBeLessThanOrEqual(1)
        await expect(group.getByRole('button', { name: '重新发送', exact: true })).toHaveCount(0)
        const checkPosition = async (state: 'queued' | 'added'): Promise<void> => {
          const position = await layout(state)
          for (const key of Object.keys(sending) as (keyof typeof sending)[]) {
            expect(Math.abs(position[key] - sending[key]), `${state}: ${key}`).toBeLessThanOrEqual(1)
          }
        }
        response.end(envelope({ queued: true, clientMessageId, runId: run.runId }))
        await expect(composer).toHaveText('')
        await expectAtBottom()
        await checkPosition('queued')
        const id = `${run.runId}-supplement`
        await expect(receipt).toHaveAttribute('data-message-id', /.+/)
        await expect(receipt).not.toHaveAttribute('data-message-id', id)
        const userMessage: EngineHistoryRow = { id, role: 'user', content: message, conversationId: run.turnId, createdAt: Date.now(),
          metadata: { rootRunId: run.runId, turnId: run.turnId, rootUserMessageId: run.userMessageId, steer: true, steerSource: 'user', clientMessageId } }
        history.splice(history.findIndex(row => row.id === run.assistantMessageId), 0, userMessage)
        publish({ userMessage })
        await checkPosition('added')
        await expect(receipt).toHaveAttribute('data-message-id', id)
        await expect(retry).toHaveCount(0)

        // A delivered supplement stays in the turn, not in the empty composer.
        await expectAtBottom()
        publish({ content: '\n\n正在逐项核对归档内容。'.repeat(12) })
        await expect(group).toContainText('正在逐项核对归档内容。')
        await expectAtBottom()
        for (const via of ['wheel', 'scrollbar']) {
          await scroll.hover({ position: { x: 8, y: 32 } })
          await page.mouse.wheel(0, -600)
          await expect(latest).toBeVisible()
          await expect(tray).toBeVisible()
          if (via === 'wheel') {
            // Return immediately, while the status row is still sliding in.
            await page.mouse.wheel(0, 5000)
          } else {
            const bar = page.locator('.overlay-scrollbar--y.is-visible')
            await bar.locator('.overlay-scrollbar__thumb').hover()
            const track = (await bar.boundingBox())!
            await page.mouse.down()
            try {
              await expect(bar).toHaveClass(/is-dragging/)
              await page.mouse.move(track.x + track.width / 2, track.y + track.height - 1, { steps: 6 })
            } finally { await page.mouse.up() }
          }
          await expectAtBottom()
        }

        await submit(uncertain)
        await expect.poll(() => requests.length).toBe(3)
        expect(requests[2].message).toBe(uncertain)
        const unknown = group.locator('.work-root-followup-receipt').filter({ hasText: uncertain })
        await expect(unknown).toHaveAttribute('data-delivery-state', 'sending')
        requests[2].response.writeHead(408).end(JSON.stringify({ code: 408, message: 'Request timeout' }))
        await expect(unknown).toHaveAttribute('data-delivery-state', 'unconfirmed')
        await expect(unknown.getByRole('button', { name: '重新发送', exact: true })).toHaveCount(0)
        const more = unknown.locator('.message__collapse-toggle')
        await expect(more).toHaveAttribute('aria-expanded', 'false')
        await more.click()
        await expect(more).toHaveAttribute('aria-expanded', 'true')
        await more.click()
        await expect(more).toHaveAttribute('aria-expanded', 'false')
        await expect(receipt).toHaveAttribute('data-delivery-state', 'added')

        if (taskMode) await collapseRunningPlan(run)
        transition('succeeded')
        await expect(list).toHaveCount(0)
        await expect(receipt).toHaveAttribute('data-delivery-state', 'completed')
        const toggle = group.locator('.work-message__process-toggle, .work-process-section--standalone .work-process-section__toggle')
        await expect(toggle).toHaveAttribute('aria-expanded', 'false')
        await expect(bubble).toBeVisible()
        for (const expanded of ['true', 'false']) {
          await toggle.click()
          await expect(toggle).toHaveAttribute('aria-expanded', expanded)
          await expect(bubble).toBeVisible()
          await expect(group.getByText(text, { exact: true })).toHaveCount(1)
          await expect(receipt).toHaveAttribute('data-message-id', id)
        }
        await page.reload()
        await expect(receipt).toHaveAttribute('data-delivery-state', 'completed')
        await expect(group.getByText(text, { exact: true })).toHaveCount(1)
        await expect(bubble).toBeVisible()
        expect(requests).toHaveLength(3)
        expect(runs).toHaveLength(2)
      } finally {
        pendingSteers = undefined
        for (const { response } of requests) if (!response.writableEnded) response.destroy()
        if (!taskMode) await toggleMode()
      }
    })
  }

  test('V1 关闭任务模式后运行清单独立显示在轮次底部', async () => {
    await toggleMode()
    try {
      await work().getByRole('textbox', { name: '继续对话', exact: true }).fill('核对底部清单')
      await work().getByRole('button', { name: '发送', exact: true }).click()
      await expect.poll(() => current.seq).toBe(2)
      const run = { ...current }
      await expect(page.getByRole('button', { name: '切换 Agent', exact: true })).toBeDisabled()
      await expect(turn(run).locator(':scope > .work-legacy-progress:last-child')).toBeVisible()
      await expect(taskLists()).toHaveCount(1)
      const list = taskList(run)
      const toggle = list.getByRole('button', { name: /任务清单.*1 \/ 2 已完成/ })
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await expect(list.getByLabel('当前步骤')).toHaveText('第 2 轮：核对文件')
      await expect(list.getByRole('list')).toBeHidden()
      const toggleBefore = (await toggle.boundingBox())!
      const scrollTopBefore = await page.locator('.work-conversation__scroll').evaluate(node => node.scrollTop)
      await toggle.click()
      const drawer = list.locator('.work-legacy-progress__drawer')
      await expect(drawer).toHaveAttribute('data-motion-state', 'open')
      await expect(list.getByRole('listitem')).toHaveCount(2)
      const currentStep = list.getByRole('listitem').last()
      await expect(currentStep).toContainText('核对文件')
      await expectFirstLineAlignment(currentStep, '.work-legacy-progress__todo-text',
        ':scope > :is(.work-legacy-progress__todo-icon, .work-legacy-progress__todo-status)')
      await expect(list.locator('details')).toHaveCount(0)
      await expect(list).not.toContainText('优先级：')
      // Drawer grows upward above the fixed toggle bar without shifting scroll.
      await expect.poll(async () => {
        const box = await drawer.boundingBox()
        const olBox = await list.getByRole('list').boundingBox()
        return box && olBox ? box.height >= olBox.height - 2 : false
      }).toBe(true)
      const toggleAfter = (await toggle.boundingBox())!
      const drawerBox = (await drawer.boundingBox())!
      const sectionBox = (await list.boundingBox())!
      const scrollTopAfter = await page.locator('.work-conversation__scroll').evaluate(node => node.scrollTop)
      expect(Math.abs(toggleAfter.y - toggleBefore.y)).toBeLessThanOrEqual(1)
      expect(Math.abs(drawerBox.y + drawerBox.height - (sectionBox.y + 1))).toBeLessThanOrEqual(1.5)
      expect(drawerBox.y).toBeLessThan(toggleAfter.y)
      expect(Math.abs(scrollTopAfter - scrollTopBefore)).toBeLessThanOrEqual(1)
      // Clicking inside the drawer keeps it open; clicking elsewhere closes it without stealing focus.
      await list.getByRole('listitem').first().click()
      await expect(toggle).toHaveAttribute('aria-expanded', 'true')
      await expect(list.getByRole('list')).toBeVisible()
      const composer = work().getByRole('textbox', { name: '补充要求', exact: true })
      const outside = (await composer.count()) ? composer : page.locator('.work-conversation__scroll')
      await outside.click({ position: { x: 16, y: 16 } })
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await expect(list.getByRole('list')).toBeHidden()
      if (await composer.count()) await expect(composer).toBeFocused()
      // Re-open to test Escape closing and focus restoration.
      await toggle.click()
      await expect(drawer).toHaveAttribute('data-motion-state', 'open')
      // Escape closes the drawer and restores focus to the toggle button.
      await page.keyboard.press('Escape')
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await expect(toggle).toBeFocused()
      await expect(list.getByRole('list')).toBeHidden()
      // Rapid toggle reversals settle cleanly without getting stuck hidden or mid-exit.
      await toggle.click()
      await toggle.click()
      await toggle.click()
      await expect(drawer).toHaveAttribute('data-motion-state', 'open')
      await expect(list.getByRole('list')).toBeVisible()
      // Long task lists stay capped and scroll internally above the toggle bar.
      const manyTodos: EngineTodo[] = Array.from({ length: 14 }, (_, idx) => ({
        id: `many-${idx}`,
        title: `第 ${idx + 1} 项：核对长列表滚动边界`,
        priority: 'medium',
        status: idx === 0 ? 'in_progress' : idx < 3 ? 'done' : 'pending'
      }))
      publish({ todo: { todos: manyTodos, runId: run.runId, turnId: run.turnId } })
      await expect(list.getByRole('listitem')).toHaveCount(14)
      await expect.poll(() => list.getByRole('list').evaluate(node => {
        const style = getComputedStyle(node)
        return style.overflowY === 'auto' && node.scrollHeight > node.clientHeight
      })).toBe(true)
      const updatedToggle = list.getByRole('button', { name: /任务清单.*2 \/ 14 已完成/ })
      await updatedToggle.press('Enter')
      await expect(list.getByLabel('当前步骤')).toBeVisible()
      await expect(list.getByRole('list')).toBeHidden()
      transition('succeeded')
      await expect(taskLists()).toHaveCount(0)
    } finally {
      await toggleMode()
    }
  })

  test('V1 任务失败只保留一个继续入口，诊断按需加载，编辑后不自动发送', async () => {
    const request = '帮我制作相册并保存'
    const input = work().getByRole('textbox', { name: '继续对话', exact: true })
    await input.fill(request)
    await work().getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => current.seq).toBe(2)
    const run = { ...current }
    await openRunningPlan(run)
    await collapseRunningPlan(run)
    const reason = '原来的文件夹暂时打不开，保存失败。'
    current = { ...current, attemptId: `attempt-${run.runId}`, stopReason: 'runtime_error', error: { code: 'RUNTIME_ERROR', message: reason } }
    publish({ error: reason })
    transition('failed')
    await expectTaskProcess(run, 'settled', false)
    await expect(processToggle(run)).not.toContainText('已完成')
    const notice = turn(run).locator('.work-error-notice--task')
    await expect(notice).toContainText(reason)
    await expect(notice.getByRole('button', { name: '继续', exact: true })).toBeEnabled()
    await expect(work().locator('.input-composer__continue')).toHaveCount(0)
    await expect(notice.locator('pre')).toHaveCount(0)
    await notice.locator('summary').click()
    await expect(notice.locator('pre')).toContainText(reason)
    await notice.locator('summary').click()
    await expect(notice.locator('pre')).toHaveCount(0)
    const sent = chats.length
    await notice.getByRole('button', { name: '编辑后重试' }).click()
    await expect(input).toContainText(request)
    expect(chats).toHaveLength(sent)
  })

  test('V1 任务模式按一级任务数量收纳，保留并行、取消和结束回看', async () => {
    await work().getByRole('textbox', { name: '继续对话', exact: true }).fill('把海边的照片做成相册')
    await work().getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => current.seq).toBe(2)
    const run = { ...current }
    const list = taskList(run)
    await openRunningPlan(run)
    const rows = list.locator('.work-plan__row')
    const item = (id: string, title: string, status: EngineTodo['status']): EngineTodo => ({ id, title, status, priority: 'medium', kind: 'goal' })
    const frame = [item('cover', '制作封面', 'in_progress')]
    const update = (): void => publish({ todo: { todos: [...frame], runId: run.runId, turnId: run.turnId } })
    update()
    await expect(rows).toHaveCount(1)
    await expect(list.locator('ol')).toHaveCount(0)
    await expect(rows.locator('summary')).toContainText('制作封面')
    await rows.getByText('查看详情').click()
    await expect(rows.locator('.work-plan__detail')).toBeVisible()
    await rows.getByText('收起详情').click()
    await expect(rows.locator('.work-plan__detail')).toBeHidden()
    frame.unshift(item('photos', '挑选照片', 'done'))
    frame.push(item('words', '给照片配短句', 'in_progress'), item('check', '检查排版', 'pending'))
    update()
    await expect(list.locator('.work-progress-panel__todos > li')).toHaveCount(4)
    await expect(rows.locator('summary')).toHaveCount(4)
    await expect(rows.last().locator('.work-plan__next')).toHaveText('接下来')
    await expect(rows.nth(1).locator('.work-plan__copy')).toHaveText('正在制作封面')
    expect(await rows.first().evaluate(el => getComputedStyle(el, '::after').content)).not.toBe('none')
    frame.push(item('save', '保存相册', 'pending'))
    update()
    await expect(rows).toHaveCount(2)
    await expect(rows.nth(0)).toContainText('制作封面')
    await expect(rows.nth(1)).toContainText('给照片配短句')
    await expect(list.locator('.work-plan__bundle > li')).toHaveCount(2)
    await expect(list.locator('[data-spin]')).toHaveCount(2)
    const active = list.locator('.work-plan__bundle > li[data-status="in_progress"][data-spin] > details > summary .work-plan__active')
    await expect(active).toHaveCount(2)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    try {
      await expect.poll(() => active.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).animationName))).toEqual(['plan-working', 'plan-working'])
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await expect.poll(() => active.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).animationName))).toEqual(['none', 'none'])
    } finally { await page.emulateMedia({ reducedMotion: null }) }
    expect(await rows.first().evaluate(el => getComputedStyle(el, '::after').content)).toBe('none')
    const done = list.getByRole('button', { name: '已完成 1 项' })
    const next = list.getByRole('button', { name: '接下来还有 2 项' })
    await expect(done).toHaveAttribute('aria-expanded', 'false')
    await next.press('Enter')
    await expect(rows).toHaveCount(4)
    await done.click()
    await expect(rows).toHaveCount(5)
    frame[1] = { ...frame[1], progressText: '正在调整封面标题' }
    update()
    await expect(list.locator('[data-todo-id="cover"] summary .work-plan__preview')).toHaveText('正在调整封面标题')
    await expect(list.getByText('正在调整封面标题', { exact: true })).toBeVisible()
    await expect(next).toHaveAttribute('aria-expanded', 'true')
    await expect(done).toHaveAttribute('aria-expanded', 'true')
    await next.click()
    await done.click()
    frame.push(item('cancel', '另存一份', 'cancelled'))
    update()
    await expect(list.locator('[data-todo-id="cancel"] summary')).toContainText('已取消')
    transition('waiting')
    await expectTaskProcess(run, 'waiting', false)
    await processToggle(run).click()
    await expectTaskProcess(run, 'waiting', true)
    await expect(list.locator('[data-status="waiting"]')).toHaveCount(2)
    await expect(list.locator('.work-plan__bundle > li[data-status="waiting"] > details > summary .work-plan__state')).toHaveText(['等待确认', '等待确认'])
    await expect(list.locator('[data-spin]')).toHaveCount(0)
    await historyShot('waiting-collect-dark')
    await processToggle(run).click()
    await expectTaskProcess(run, 'waiting', false)
    transition('running')
    await expectTaskProcess(run, 'running', true)
    await expect(list.locator('[data-spin]')).toHaveCount(2)
    await expect(turn(run).locator('.work-process-stack .turn-usage')).toHaveCount(0)
    await expect(turn(run).locator('.work-message__reply-actions > .turn-usage')).toBeVisible()
    transition('succeeded')
    await expectTaskProcess(run, 'settled', false)
    await expect(processToggle(run)).toContainText('1 / 6 项目标完成 · 1 已取消')
    await processToggle(run).click()
    await expectTaskProcess(run, 'settled', true)
    await expect(rows).toHaveCount(6)
    await processToggle(run).click()
    await expectTaskProcess(run, 'settled', false)
    await expect(processToggle(run)).toContainText('1 / 6 项目标完成 · 1 已取消')
    await processToggle(run).click()
    await expect(rows).toHaveCount(6)
    await expect(list.locator('[data-status="unconfirmed"]')).toHaveCount(4)
  })

  test('V1 查看记录只显示工具自身状态，用量与耗时位于回复底部', async ({}, info) => {
    await work().getByRole('textbox', { name: '继续对话', exact: true }).fill('核对模板字段')
    await work().getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => current.seq).toBe(2)
    const run = { ...current }, row = turn(run)
    const records = row.locator('.work-plan__raw-records')
    const usage = row.locator('.work-message__reply-actions > .turn-usage')
    const toggle = records.locator('.work-plan__raw-summary')
    await openRunningPlan(run)
    await expect(taskList(run).locator('[data-spin]')).toHaveCount(1)
    const tool = { id: `${run.runId}-check`, name: 'read_file' }
    publish({ usage: { promptTokens: 7000, completionTokens: 300, totalTokens: 7300 } })
    publish({ toolCall: { ...tool, args: { path: 'template.md' } } })
    await expect(records).not.toHaveAttribute('open')
    await expect(records.locator('.turn-usage')).toHaveCount(0)
    await expect(row.locator('.work-process-stack .turn-usage')).toHaveCount(0)
    await expect(usage).toBeVisible()
    await expect(usage.locator('.turn-usage__tokens')).toContainText('tokens')
    await expect(usage.locator('.turn-usage__time')).toBeVisible()
    await page.mouse.move(10, 10)
    await row.screenshot({ path: info.outputPath('usage-footer-collapsed.png'), animations: 'disabled' })
    await toggle.click()
    const section = records.locator('.work-process-section__toggle').last()
    await expect(section).toHaveAttribute('data-running', 'true')
    publish({ toolResult: { ...tool, success: true, output: '已核对' } })
    await expect(section).toBeVisible()
    await expect(section).not.toHaveAttribute('data-running')
    await expect(records).not.toContainText('等待 Agent 响应')
    await expect(row.locator('.work-message__processing')).toHaveCount(0)
    await expect(records.locator('.turn-usage')).toHaveCount(0)
    await expect(row.locator('.work-process-stack .turn-usage')).toHaveCount(0)
    await expect(usage).toBeVisible()
    await page.mouse.move(10, 10)
    await row.screenshot({ path: info.outputPath('usage-footer-expanded.png'), animations: 'disabled' })
    await usage.getByRole('button').click()
    await expect(page.locator('.usage-popover__total-value')).toHaveText('7.3k')
    await expect(page.locator('.usage-popover__total-value')).toHaveAttribute('data-tooltip', '7,300 tokens')
    await page.keyboard.press('Escape')
    await toggle.click()
    await expect(records).not.toHaveAttribute('open')
    await expect(usage).toBeVisible()
    await expect(taskList(run).locator('[data-spin]')).toHaveCount(1)
    transition('succeeded')
    await expect(usage).toBeVisible()
  })

  test('V1 并行清单归属、折叠与终态回看', async () => {
    const send = work().getByRole('textbox', { name: '继续对话', exact: true })
    await send.fill('并行核对附件和工作区')
    await work().getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => current.seq).toBe(2)
    const run = { ...current }
    const list = taskList(run)
    const toggle = processToggle(run)
    await openRunningPlan(run)
    await expect(turn(run).locator('.work-process-stack > .work-progress-panel:first-child')).toBeVisible()
    const records = turn(run).locator('.work-progress-panel + .work-plan__raw-records')
    await expect(records).toHaveCount(0)
    await expect(turn(run).locator('.work-process-stack .turn-usage')).toHaveCount(0)
    await expect(turn(run).locator('.work-message__reply-actions > .turn-usage')).toBeVisible()
    const recordTool = { id: `${run.runId}-record`, name: 'read_file' }
    publish({ toolCall: { ...recordTool, args: { path: 'notes.md' } } })
    publish({ toolResult: { ...recordTool, success: true, output: 'ok' } })
    await expect(records).toBeVisible()
    await expect(records).not.toHaveAttribute('open')
    await records.locator('summary').first().click()
    await expect(records).toHaveAttribute('open')
    await records.locator('summary').first().click()
    await expect(list).toContainText('核对交付内容与原始要求')
    await list.locator('summary').last().click()
    await expect(list.locator('details[open] .work-plan__detail')).toContainText('核对交付内容与原始要求')
    await expect(list.locator('details[open]')).not.toContainText('优先级：')
    todos.push({ id: 'parallel', title: '并行核对附件', priority: 'medium', status: 'in_progress' })
    publish({ todo: { todos: [...todos], runId: run.runId, turnId: run.turnId } })
    await expect(list.locator('[data-status="in_progress"]')).toHaveCount(2)
    await expect(list).not.toContainText('第 1 轮')
    await expect(taskLists()).toHaveCount(1)
    await collapseRunningPlan(run)
    await expect(toggle).toContainText('2 项进行中 ·')
    transition('succeeded')
    await expectTaskProcess(run, 'settled', false)
    await expect(toggle).toContainText('1 / 3 项完成')
    await expect(toggle).not.toContainText('已完成')
    await expect(list).toHaveCount(0)
    await expect(work().getByRole('button', { name: '发送', exact: true })).toBeVisible()
    await expect(work().locator('.work-task-heading__actions .work-status')).toHaveCount(0)
    await toggle.click()
    await expect(list.locator('[data-status="unconfirmed"]')).toHaveCount(2)
    await expect(list).toContainText('未确认完成')
  })

  test('运行和等待期间隐藏本轮成果，完成后显示且旧轮一直保留', async () => {
    const old = runs[0], run = await begin('继续生成本轮文件')
    await expect(card(run)).toHaveCount(0); await expect(card(old)).toBeVisible()
    transition('waiting'); await expect(work().locator('.work-task-heading__actions')).toContainText('待处理')
    await expect(card(run)).toHaveCount(0); await expect(card(old)).toBeVisible()
    await expectTaskProcess(run, 'waiting', false)
    const toggle = processToggle(run)
    await toggle.click()
    await expectTaskProcess(run, 'waiting', true)
    await expect(taskList(run)).toBeVisible()
    const todos = taskList(run).locator('.work-progress-panel__todos')
    await expect(todos).toBeVisible()
    const current = todos.locator('[data-status="waiting"]')
    await expect(current).toContainText('核对交付内容与原始要求')
    await current.locator('summary').click()
    await expect(current.locator('.work-plan__detail')).toContainText('核对交付内容与原始要求')
    await expect(current).not.toContainText('优先级：')
    await expect(todos.locator('li')).toHaveCount(2)
    transition('running'); await expect(work().locator('.work-task-heading__actions .work-status')).toHaveCount(0)
    await expectTaskProcess(run, 'running', true)
    await expect(todos).toBeVisible()
    await expect(card(run)).toHaveCount(0)
    await collapseRunningPlan(run)
    transition('succeeded'); await expect(card(run)).toBeVisible(); await expect(card(old)).toBeVisible()
    await expect(taskLists()).toHaveCount(0)
    await toggle.click()
    await expect(taskList(run)).toContainText('未确认完成')
    await expect(taskList(run).locator('[data-status="in_progress"]')).toHaveCount(0)
    await toggle.click()
    await expect(card(run)).toContainText('1 个文件')
    await card(run).getByRole('button', { name: '展开成果文件列表，共 1 个文件', exact: true }).focus()
    await page.keyboard.press('Enter')
    await expect(card(run).getByRole('button', { name: /result-2\.txt/ })).toBeVisible()
    await page.reload(); await expect(card(run)).toBeVisible(); await expect(card(old)).toBeVisible()
    await expect(taskLists()).toHaveCount(0)
  })

  test('新一轮运行中重载后，旧轮已完成清单不挂到新一轮', async () => {
    const old = runs[0]
    const run = await begin('新一轮开始执行')
    await expect(taskList(run)).toBeVisible()
    await page.reload()
    await expect(turn(run)).toContainText(`RESULT_CONTENT_${run.seq}`)
    await expect(taskList(run)).toBeVisible()
    const items = taskList(run).locator('.work-progress-panel__todos li')
    await expect(items).toHaveCount(2)
    await expect(items.first()).toContainText(`第 ${run.seq} 轮：生成文件`)
    await expect(taskList(run)).not.toContainText(`第 ${old.seq} 轮`)
    await expect(taskList(old)).toHaveCount(0)
    await expect(taskLists()).toHaveCount(1)
    await collapseRunningPlan(run)
    transition('succeeded')
    await expect(taskLists()).toHaveCount(0)
  })

  test('失败和停止后仍显示已有成果，提前发布的交付物也等待本轮结束', async () => {
    const completed = [runs[0]]
    for (const status of ['failed', 'cancelled'] as const) {
      const run = await begin(`核对终态 ${status}`)
      await expect(card(run)).toHaveCount(0)
      for (const old of completed) await expect(card(old)).toBeVisible()
      await collapseRunningPlan(run)
      transition(status); await expect(card(run)).toBeVisible(); completed.push(run)
      await expect(taskLists()).toHaveCount(0)
    }
    const run = await begin('先发布文件，再完成收尾')
    publishDelivery()
    publish({ content: 'DELIVERY_PUBLISHED_WHILE_RUNNING' })
    await expect(turn(run)).toContainText('DELIVERY_PUBLISHED_WHILE_RUNNING')
    await expect(turn(run).locator('.work-final-deliverables')).toHaveCount(0)
    await expect(card(run)).toHaveCount(0)
    await expect(taskList(run)).toBeVisible()
    for (const old of completed) await expect(card(old)).toBeVisible()
    await collapseRunningPlan(run)
    transition('succeeded')
    await expect(turn(run).getByRole('region', { name: '最终交付物', exact: true })).toBeVisible()
    await expect(turn(run).getByRole('button', { name: '预览 report.docx', exact: true })).toBeVisible()
    await expect(card(run)).toBeVisible()
    await expect(card(run)).toContainText('1 个文件')
    await expect(taskLists()).toHaveCount(0)
    await page.reload()
    await expect(turn(run).getByRole('region', { name: '最终交付物', exact: true })).toBeVisible()
    await expect(card(run)).toBeVisible()
    for (const old of completed) await expect(card(old)).toBeVisible()
    await expect(taskLists()).toHaveCount(0)
  })

  test('同轮 205 帧从总进度继续到第 4 帧，不需要再次发送', async () => {
    const count = 205, sentBefore = chats.length
    const run = await begin('把 205 个分镜全部出图')
    const publishProgress = (completed: number): void => {
      current = { ...current, imageBatch: { frames: Array.from({ length: count }, (_, offset) => ({
        index: offset + 1, prompt: `分镜 ${offset + 1}`,
        state: offset < completed ? 'succeeded' : offset === completed ? 'running' : 'queued'
      })) } }
      transition(completed === count ? 'succeeded' : 'running')
    }
    const progress = turn(run).getByRole('status', { name: '图片生成进度', exact: true })
    publishProgress(0)
    await expect(progress).toHaveText(`正在生成第 1 帧 · 已完成 0 / ${count}`)
    publishProgress(3)
    await expect(progress).toHaveText(`正在生成第 4 帧 · 已完成 3 / ${count}`)
    publishProgress(count)
    await expect(progress).toHaveCount(0)
    await expect(card(run)).toBeVisible()
    expect(chats).toHaveLength(sentBefore + 1)
  })

  test('单文件成果没有重复底栏，标题直达且待确认按钮完整可点击', async ({}, info) => {
    const run = { ...current }
    changes[0] = { ...changes[0], path: workspaceRoot + '/办公验收/第6轮/围棋Web项目介绍-客户版.pptx',
      isNew: false, oldContent: null, newContent: null, oldHash: 'a'.repeat(64), newHash: 'b'.repeat(64), truncated: true }
    await page.reload()
    const summary = card(run), toggle = summary.locator('.work-progress-panel__changes-toggle')
    await expect(summary).toBeVisible()
    await toggle.focus(); await page.keyboard.press('Enter')
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(summary.locator('.work-progress-panel__footer')).toHaveCount(0)
    const file = summary.locator('.work-progress-panel__file')
    await expect(file).toContainText('围棋Web项目介绍-客户版.pptx')
    await expect(file.locator('.tree-row__glyph')).toHaveCount(1)
    await expect(file.locator('[data-change-code="M"]')).toHaveText('M')
    const pending = summary.getByRole('button', { name: '查看本轮成果，1 个文件待确认', exact: true })
    await expect(pending.locator('svg')).toHaveCount(1)
    expect(await pending.evaluate(node => getComputedStyle(node).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)')
    expect((await pending.boundingBox())!.height).toBeGreaterThanOrEqual(30)
    for (const theme of ['light', 'dark'] as const) for (const width of [1440, 720]) {
      await app!.evaluate(({ BrowserWindow }, width) => { const win = BrowserWindow.getAllWindows()[0]; win.setMinimumSize(520, 600); win.setContentSize(width, 900) }, width)
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
      if (await page.locator('html').getAttribute('data-appearance') !== theme) {
        await page.locator('.menu-bar').getByRole('button', { name: '设置', exact: true }).click()
        await page.getByRole('menuitem', { name: /^打开设置/ }).click()
        const settings = page.getByRole('dialog', { name: '设置', exact: true })
        await settings.getByRole('tab', { name: '外观', exact: true }).click()
        await settings.getByRole('group', { name: '主题', exact: true }).getByRole('radio', { name: theme === 'dark' ? '深色' : '浅色', exact: true }).click()
        await page.keyboard.press('Escape'); await expect(settings).toBeHidden()
      }
      await expect(page.locator('html')).toHaveAttribute('data-appearance', theme)
      await summary.scrollIntoViewIfNeeded()
      expect(await summary.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
      await toggle.hover({ position: { x: 8, y: 12 } })
      expect(await toggle.evaluate(node => getComputedStyle(node).backgroundColor)).toBe('rgba(0, 0, 0, 0)')
      expect(await toggle.evaluate(node => getComputedStyle(node).cursor)).toBe('default')
      expect(await summary.locator('.work-progress-panel__review-summary').evaluate(node => getComputedStyle(node).cursor)).toBe('default')
      const path = info.outputPath('single-result-' + theme + '-' + width + '.png')
      await page.mouse.move(4, 4)
      await page.screenshot({ path, animations: 'disabled' })
      await info.attach('单文件成果 ' + theme + ' ' + width, { path, contentType: 'image/png' })
    }
    await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 900))
    await summary.getByRole('button', { name: '撤回本轮成果', exact: true }).click()
    const confirmation = page.getByRole('dialog', { name: '撤回本轮成果', exact: true })
    await expect(confirmation).toBeVisible()
    await confirmation.getByRole('button', { name: '取消', exact: true }).click()
    await expect(confirmation).toBeHidden()
    expect(changes[0].status).toBe('pending')
    await toggle.focus(); await page.keyboard.press('Enter')
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await pending.click()
    await expect(page.getByRole('region', { name: '本会话成果与改动', exact: true })).toBeVisible()
    // Opening review is distinct from the disclosure and preserves its state.
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await page.reload()
    await expect(summary).toBeVisible()
    await summary.getByRole('button', { name: '查看本轮全部成果', exact: true }).click()
    await expect(page.getByRole('region', { name: '本会话成果与改动', exact: true })).toBeVisible()
  })

  test('二进制文件用 U M D 标识，同轮新增后删除的文件不出现在摘要', async () => {
    const original = changes[0], run = { ...current }
    changes.length = 0
    changes.push(
      { ...original, id: original.id + '-u', path: workspaceRoot + '/新增.png', oldContent: null, newContent: null, oldHash: 'missing', newHash: 'a'.repeat(64), isNew: true, truncated: true },
      { ...original, id: original.id + '-m', path: workspaceRoot + '/修改.pptx', oldContent: null, newContent: null, oldHash: 'a'.repeat(64), newHash: 'b'.repeat(64), isNew: false, truncated: true },
      { ...original, id: original.id + '-d', path: workspaceRoot + '/删除.pdf', kind: 'delete', oldContent: null, newContent: null, oldHash: 'a'.repeat(64), newHash: 'missing', isNew: false, truncated: true },
      { ...original, id: original.id + '-temp-u', path: workspaceRoot + '/临时.png', oldContent: null, newContent: null, oldHash: 'missing', newHash: 'a'.repeat(64), isNew: true, truncated: true, seq: 4 },
      { ...original, id: original.id + '-temp-d', path: workspaceRoot + '/临时.png', kind: 'delete', oldContent: null, newContent: null, oldHash: 'a'.repeat(64), newHash: 'missing', isNew: false, truncated: true, seq: 5, createdAt: original.createdAt + 1 }
    )
    await page.reload()
    await expect(card(run)).toContainText('3 个文件')
    await card(run).locator('.work-progress-panel__changes-toggle').focus(); await page.keyboard.press('Enter')
    await expect(card(run).locator('.work-progress-panel__file')).toHaveCount(3)
    for (const code of ['U', 'M', 'D']) await expect(card(run).locator('[data-change-code="' + code + '"]')).toHaveText(code)
    await expect(card(run)).not.toContainText('临时.png')
    await expect(card(run).locator('.work-progress-panel__footer')).toHaveCount(0)
  })

  test('成果分隔线在不同缩放和主题下保持相同深浅', async ({}, info) => {
    const original = changes[0], run = { ...current }
    changes.splice(0, changes.length, ...['功能台账.xlsx', '使用手册.pdf', '项目说明.docx', '项目介绍.pptx'].map((name, index) => ({
      ...original, id: `${original.id}-${index}`, path: `${workspaceRoot}/交付/2048-${name}`,
      oldContent: null, newContent: null, oldHash: 'missing', newHash: 'a'.repeat(64), isNew: true, truncated: true
    })))
    await page.reload()
    await card(run).getByRole('button', { name: '展开成果文件列表，共 4 个文件', exact: true }).click()
    const rows = card(run).locator('.work-progress-panel__files > li')
    await expect(rows).toHaveCount(4)
    const originalZoom = await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())
    const nativeScale = await page.evaluate(() => devicePixelRatio) / originalZoom
    const originalAppearance = await page.locator('html').getAttribute('data-appearance')
    try {
      for (const appearance of ['light', 'dark'] as const) {
        await app!.evaluate(({ BrowserWindow }, zoom) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(zoom), originalZoom)
        await expect.poll(() => page.evaluate(() => devicePixelRatio)).toBeCloseTo(nativeScale, 5)
        await page.locator('.menu-bar').getByRole('button', { name: '设置', exact: true }).click()
        await page.getByRole('menuitem', { name: /^打开设置/ }).click()
        const settings = page.getByRole('dialog', { name: '设置', exact: true })
        await settings.getByRole('tab', { name: '外观', exact: true }).click()
        await settings.getByRole('radio', { name: appearance === 'dark' ? '深色' : '浅色', exact: true }).click()
        await expect(page.locator('html')).toHaveAttribute('data-appearance', appearance)
        await settings.getByRole('button', { name: '关闭', exact: true }).click()
        await expect(settings).toHaveCount(0)
        for (const scale of [1, 1.5, 2]) {
          await app!.evaluate(({ BrowserWindow }, zoom) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(zoom), scale / nativeScale)
          await expect.poll(() => page.evaluate(() => devicePixelRatio)).toBeCloseTo(scale, 5)
          await card(run).scrollIntoViewIfNeeded()
          await page.mouse.move(4, 4)
          await page.evaluate(async () => { await document.fonts.ready; await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))) })
          const layout = await rows.evaluateAll(elements => elements.map(element => {
            const rect = element.getBoundingClientRect(), style = getComputedStyle(element, '::before')
            return { x: rect.left + rect.width / 2, y: rect.top, height: rect.height, content: style.content,
              inset: parseFloat(style.left), border: parseFloat(style.borderTopWidth) }
          }))
          expect(layout[0].content).toBe('none')
          for (const row of layout) expect(row.height).toBeCloseTo(49, 4)
          const path = info.outputPath(`result-separators-${appearance}-${scale}.png`)
          // Native capture avoids Playwright rescaling zoomed Electron pages to the launch DPR.
          const dataUrl = await app!.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toDataURL())
          const png = Buffer.from(dataUrl.split(',')[1], 'base64')
          writeFileSync(path, png)
          const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
          expect(png.readUInt32BE(16) / viewport.width).toBeCloseTo(scale, 2)
          expect(png.readUInt32BE(20) / viewport.height).toBeCloseTo(scale, 2)
          await info.attach(`${appearance} / ${scale}`, { path, contentType: 'image/png' })
          const strengths = await app!.evaluate(({ nativeImage }, { dataUrl, layout, scale }) => {
            const image = nativeImage.createFromDataURL(dataUrl), size = image.getSize(), pixels = image.toBitmap()
            const shade = (x: number, y: number): number => {
              const offset = (y * size.width + x) * 4
              return (pixels[offset] + pixels[offset + 1] + pixels[offset + 2]) / 3
            }
            return layout.slice(1).map(row => {
              const x = Math.round(row.x * scale), y = Math.round(row.y * scale), background = shade(x, y - 5)
              // Sample actual paint, since identical computed styles can still rasterize differently.
              const contrast = Array.from({ length: 7 }, (_, offset) => Math.abs(shade(x, y + offset - 3) - background))
              return { peak: Math.max(...contrast), total: contrast.reduce((sum, value) => sum + value, 0) }
            })
          }, { dataUrl, layout, scale })
          await info.attach(`separator-pixels-${appearance}-${scale}`, { body: JSON.stringify({ layout, strengths }), contentType: 'application/json' })
          for (const strength of strengths) expect(strength.peak).toBeGreaterThan(2)
          for (const metric of ['peak', 'total'] as const) {
            const values = strengths.map(strength => strength[metric])
            expect(Math.max(...values) - Math.min(...values), `${appearance} / ${scale} / ${metric}`).toBeLessThanOrEqual(2)
          }
          for (const row of layout.slice(1)) {
            expect(row.inset).toBe(38)
            expect(row.border).toBeGreaterThan(0)
            expect(row.border).toBeLessThanOrEqual(1)
          }
        }
      }
    } finally {
      await app!.evaluate(({ BrowserWindow }, zoom) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(zoom), originalZoom)
      if (await page.locator('html').getAttribute('data-appearance') !== originalAppearance) {
        await page.locator('.menu-bar').getByRole('button', { name: '设置', exact: true }).click()
        await page.getByRole('menuitem', { name: /^打开设置/ }).click()
        const settings = page.getByRole('dialog', { name: '设置', exact: true })
        await settings.getByRole('tab', { name: '外观', exact: true }).click()
        await settings.getByRole('radio', { name: originalAppearance === 'dark' ? '深色' : '浅色', exact: true }).click()
        await settings.getByRole('button', { name: '关闭', exact: true }).click()
        await expect(settings).toHaveCount(0)
      }
    }
  })

  test('仅有已发布交付物的一轮历史仍读取成果记录并显示摘要', async ({}, info) => {
    // A fresh renderer with only a manifest-bearing turn must start its own
    // ledger reader; an older legacy turn must not accidentally keep it alive.
    reset()
    publishDelivery()
    projection.length = 0
    const originalChange = changes[0]
    for (let index = 1; index <= 6; index++) changes.push({ ...originalChange, id: `${originalChange.id}-extra-${index}`,
      path: index === 6
        ? `${workspaceRoot}/交付/${'详细验收资料目录/'.repeat(14)}${'界面验收说明-'.repeat(24)}.md`
        : `${workspaceRoot}/delivery/review-${index}/result-${index + 1}.txt`,
      createdAt: originalChange.createdAt + index })
    const run = { ...current }, beforeReads = changeReads.length
    await page.reload()
    await expect(work().locator('.work-conversation-turn')).toHaveCount(1)
    await expect(turn(run).getByRole('region', { name: '最终交付物', exact: true })).toBeVisible()
    await expect.poll(() => changeReads.slice(beforeReads).some(ids => ids.length === 7 && ids.every(id => id === run.runId))).toBe(true)
    await expect(card(run)).toBeVisible()
    await expect(card(run)).toContainText('7 个文件')
    await expect(taskLists()).toHaveCount(0)
    await card(run).getByRole('button', { name: '展开成果文件列表，共 7 个文件', exact: true }).focus()
    await page.keyboard.press('Enter')
    const rows = card(run).locator('.work-progress-panel__files > li')
    await expect(rows).toHaveCount(5)
    await expect(card(run)).toContainText('还有 2 个文件')
    await expect(rows.first().locator('.work-progress-panel__file-name')).toHaveText(`${'界面验收说明-'.repeat(24)}.md`)
    for (const width of [1440, 720]) {
      await app!.evaluate(({ BrowserWindow }, width) => { const window = BrowserWindow.getAllWindows()[0]; window.setMinimumSize(520, 600); window.setContentSize(width, 1000) }, width)
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
      await card(run).scrollIntoViewIfNeeded()
      const layout = await rows.evaluateAll(elements => elements.map(element => {
        const name = element.querySelector<HTMLElement>('.work-progress-panel__file-name')!, path = element.querySelector<HTMLElement>('.work-progress-panel__file-path')!
        const nameRect = name.getBoundingClientRect(), pathRect = path.getBoundingClientRect(), button = element.querySelector('button')!
        return { leftDelta: Math.abs(nameRect.left - pathRect.left),
          gap: pathRect.top - nameRect.bottom, overflow: button.scrollWidth - button.clientWidth,
          nameClipped: name.scrollWidth > name.clientWidth, pathClipped: path.scrollWidth > path.clientWidth,
          nameEllipsis: getComputedStyle(name).textOverflow, pathEllipsis: getComputedStyle(path).textOverflow }
      }))
      for (const row of layout) { expect(row.leftDelta).toBeLessThanOrEqual(2); expect(row.gap).toBeGreaterThanOrEqual(0); expect(row.overflow).toBeLessThanOrEqual(1) }
      expect(layout[0]).toMatchObject({ nameClipped: true, pathClipped: true, nameEllipsis: 'ellipsis', pathEllipsis: 'ellipsis' })
    }
    await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000))
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(1440)
    const path = info.outputPath('published-delivery-with-result-summary.png')
    await page.mouse.move(4, 4)
    await page.screenshot({ path, animations: 'disabled' })
    await info.attach('交付物与成果摘要', { path, contentType: 'image/png' })
  })

  test('V1 T7-T8 任务模式导航、留白、窄窗与提问卡片位置验收', async ({}, info) => {
    const baseAt = Date.now() - 20 * 60_000
    runs.length = 0; history.length = 0; changes.length = 0; todos.length = 0; projection.length = 0
    const addSettledTurn = (prompt: string, reply: string, at: number, withPeer = false): RootRun => {
      const run = appendRun('succeeded', prompt)
      const userRow = history.find(item => item.id === run.userMessageId)!
      const assistantRow = history.find(item => item.id === run.assistantMessageId)!
      userRow.createdAt = at
      assistantRow.createdAt = at + 3000
      assistantRow.content = reply
      const done = todos.filter(item => item.id.startsWith(`result-${generation}-${run.seq}-`))
      for (const item of done) item.status = 'done'
      if (withPeer) {
        const idx = history.findIndex(item => item.id === run.assistantMessageId)
        history.splice(idx, 0, {
          id: `${run.runId}-peer`, role: 'user',
          content: '已完成依赖核对和附件校验，没有发现阻断问题。',
          conversationId: run.turnId, createdAt: at + 1500,
          metadata: {
            steer: true, steerSource: 'subagent_send', senderParticipantId: 'child:child-reviewer',
            rootRunId: run.runId, turnId: run.turnId, rootUserMessageId: run.userMessageId, clientMessageId: `${run.runId}-peer-1`
          }
        })
      }
      return run
    }
    const r1 = addSettledTurn('整理本周项目进度，先给出核心风险点。', '本周核心进度正常，主要风险集中在接口联调排期与附件预览缓存一致性两项。', baseAt)
    const r2 = addSettledTurn('让子代理复核附件和依赖清单，然后汇总结论。', '附件和依赖清单已复核完成，共有 3 处旧引用需要清理，其余文件均符合发布要求。', baseAt + 10 * 60_000, true)
    const r3 = addSettledTurn('把清理建议压缩成三行，方便直接发给团队。', '1. 删除失效的旧路径映射；\n2. 统一图片附件的相对路径引用；\n3. 发布前重新跑一遍端到端回归测试。', baseAt + 11 * 60_000)
    current = r3
    try {
      await app!.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0]
        win.setMinimumSize(520, 600)
        win.setContentSize(1440, 900)
      })
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(1440)
      await page.reload()
      await expect(work().locator('.work-conversation-turn')).toHaveCount(3)
      const nav = work().locator('.work-message-nav')
      await expect(nav.locator('.chat__nav-waves')).toHaveAttribute('data-nav-count', '3')

      await work().getByRole('textbox', { name: '继续对话', exact: true }).fill('核对发布清单并确认是否一起发送原图')
      await work().getByRole('button', { name: '发送', exact: true }).click()
      await expect.poll(() => current.seq).toBe(4)
      const r4 = { ...current }
      publish({ todo: { todos: [
        { id: 't78-g1', kind: 'goal', title: '核对发布清单', priority: 'high', status: 'done', resultText: '清单全部核对完成' },
        { id: 't78-g2', kind: 'goal', title: '确认发送方式', priority: 'high', status: 'in_progress', progressText: '等待确认是否附带原图' }
      ], runId: r4.runId, turnId: r4.turnId } })
      const question = '是否将核对结果和原图一起发送？'
      const ask = { requestId: 't78-ask', toolCallId: 't78-ask-call', kind: 'ask' as const, status: 'pending' as const,
        toolName: 'ask_user', args: { question, options: ['一起发送', '只发送核对结果'] }, question }
      publish({ ask_user: { toolCallId: ask.toolCallId, requestId: ask.requestId, ...ask.args } })
      current = { ...current, pending: [ask] }
      transition('waiting')

      await expect(nav.locator('.chat__nav-waves')).toHaveAttribute('data-nav-count', '4')
      const scroll = work().locator('.work-conversation__scroll')
      const footer = work().locator('.work-conversation__footer')
      const form = footer.getByRole('form', { name: '补充信息' })
      await expect(form.getByText(question, { exact: true })).toBeVisible()
      await expect(form.getByRole('button', { name: '提交回复', exact: true })).toBeVisible()
      await expect(footer.locator('.work-run-status-tray')).toHaveAttribute('data-motion-state', 'open')
      await expect(footer.locator('.work-pending-dock')).toHaveAttribute('data-motion-state', 'open')
      await page.evaluate(() => Promise.allSettled(document.getAnimations().filter(a => Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a => a.finished)))
      await expect(scroll.getByRole('form', { name: '补充信息' })).toHaveCount(0)

      // Verify scrolling the message list leaves the docked question card fixed above the composer.
      const beforeScroll = await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>('.work-conversation__scroll')!
        const card = document.querySelector<HTMLElement>('.work-conversation__footer form[aria-label="补充信息"]')!
        const input = Array.from(document.querySelectorAll<HTMLElement>('.work-conversation__footer [role="textbox"], .work-conversation__footer textarea')).find(el => !el.closest('form[aria-label="补充信息"]'))!
        const firstTurn = document.querySelector<HTMLElement>('.work-conversation-turn')!
        return {
          scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight,
          cardTop: card.getBoundingClientRect().top, cardBottom: card.getBoundingClientRect().bottom,
          scrollBottom: scroller.getBoundingClientRect().bottom, inputTop: input.getBoundingClientRect().top,
          firstTurnTop: firstTurn.getBoundingClientRect().top
        }
      })
      expect(beforeScroll.cardTop).toBeGreaterThanOrEqual(beforeScroll.scrollBottom - 2)
      expect(beforeScroll.cardBottom).toBeLessThanOrEqual(beforeScroll.inputTop + 44)
      if (beforeScroll.scrollHeight > beforeScroll.clientHeight + 20) {
        await scroll.evaluate(el => { el.scrollTop = 0 })
        await page.waitForTimeout(80)
        const afterScroll = await page.evaluate(() => {
          const card = document.querySelector<HTMLElement>('.work-conversation__footer form[aria-label="补充信息"]')!
          const firstTurn = document.querySelector<HTMLElement>('.work-conversation-turn')!
          return { cardTop: card.getBoundingClientRect().top, firstTurnTop: firstTurn.getBoundingClientRect().top }
        })
        expect(Math.abs(afterScroll.cardTop - beforeScroll.cardTop)).toBeLessThanOrEqual(1)
        expect(afterScroll.firstTurnTop).toBeGreaterThan(beforeScroll.firstTurnTop + 10)
        await scroll.evaluate(el => { el.scrollTop = el.scrollHeight })
        await page.waitForTimeout(80)
      }

      const measure = async () => page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>('.work-conversation__scroll')!
        const content = document.querySelector<HTMLElement>('.work-conversation__content')!
        const footerEl = document.querySelector<HTMLElement>('.work-conversation__footer')!
        const slot = document.querySelector<HTMLElement>('.work-message-nav-slot')!
        const turns = Array.from(document.querySelectorAll<HTMLElement>('.work-conversation-turn'))
        const t2 = turns[1], t3 = turns[2]
        const u2Bubble = t2?.querySelector<HTMLElement>('.work-message--user .message__bubble')
        const a2Toggle = t2?.querySelector<HTMLElement>('.work-message--assistant .work-message__process-toggle')
        const a2Answer = t2?.querySelector<HTMLElement>('.work-message--assistant .work-message__answer')
        const u3Bubble = t3?.querySelector<HTMLElement>('.work-message--user .message__bubble')
        return {
          innerWidth,
          overflowX: scroller.scrollWidth - scroller.clientWidth,
          slotWidth: Math.round(slot.getBoundingClientRect().width),
          contentWidth: Math.round(content.getBoundingClientRect().width),
          footerWidth: Math.round(footerEl.getBoundingClientRect().width),
          userToAssistantGap: u2Bubble && a2Toggle ? Math.round(a2Toggle.getBoundingClientRect().top - u2Bubble.getBoundingClientRect().bottom) : -1,
          turnToTurnGap: a2Answer && u3Bubble ? Math.round(u3Bubble.getBoundingClientRect().top - a2Answer.getBoundingClientRect().bottom) : -1
        }
      })

      const metrics1440 = await measure()
      await page.mouse.move(10, 10)
      await page.screenshot({ path: info.outputPath('full-light-1440.png'), animations: 'disabled' })

      // Complete turn 4 and capture dark 1440 full window
      current = { ...current, pending: [{ ...ask, status: 'answered', output: '一起发送' }] }
      transition('running')
      publish({ todo: { todos: [
        { id: 't78-g1', kind: 'goal', title: '核对发布清单', priority: 'high', status: 'done', resultText: '清单全部核对完成' },
        { id: 't78-g2', kind: 'goal', title: '确认发送方式', priority: 'high', status: 'done', resultText: '已确认附带原图一起发送' }
      ], runId: r4.runId, turnId: r4.turnId } })
      publish({ content: '已按你的选择将核对结果和原图打包发送，发布清单全部通过。' })
      transition('succeeded')
      await expectTaskProcess(r4, 'completed', false)

      await page.locator('html').evaluate(el => el.setAttribute('data-appearance', 'dark'))
      await page.mouse.move(10, 10)
      await page.screenshot({ path: info.outputPath('full-dark-1440.png'), animations: 'disabled' })

      // Verify left nav jump buttons work in both directions
      await nav.getByRole('button', { name: '上一条', exact: true }).click()
      await expect(turn(r3)).toBeInViewport()
      await nav.getByRole('button', { name: '下一条', exact: true }).click()
      await expect(turn(r4)).toBeInViewport()

      // Narrow 760 light
      await page.locator('html').evaluate(el => el.setAttribute('data-appearance', 'light'))
      await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(760, 900))
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(760)
      await scroll.evaluate(el => { el.scrollTop = el.scrollHeight })
      await page.waitForTimeout(80)
      const metrics760 = await measure()
      const nav760 = await nav.boundingBox()
      expect(nav760).not.toBeNull()
      expect(nav760!.x).toBeGreaterThanOrEqual(0)
      expect(nav760!.x + nav760!.width).toBeLessThanOrEqual(760)
      await page.mouse.move(10, 10)
      await page.screenshot({ path: info.outputPath('full-narrow-760.png'), animations: 'disabled' })

      // Ultra-narrow 560 dark
      await page.locator('html').evaluate(el => el.setAttribute('data-appearance', 'dark'))
      await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(560, 900))
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(560)
      await scroll.evaluate(el => { el.scrollTop = el.scrollHeight })
      await page.waitForTimeout(80)
      const metrics560 = await measure()
      const nav560 = await nav.boundingBox()
      expect(nav560).not.toBeNull()
      expect(nav560!.x).toBeGreaterThanOrEqual(0)
      expect(nav560!.x + nav560!.width).toBeLessThanOrEqual(560)
      await page.mouse.move(10, 10)
      await page.screenshot({ path: info.outputPath('full-narrow-560.png'), animations: 'disabled' })

      console.log('T78_METRICS', JSON.stringify({ metrics1440, metrics760, metrics560 }))
      expect(metrics1440.overflowX).toBeLessThanOrEqual(1)
      expect(metrics760.overflowX).toBeLessThanOrEqual(1)
      expect(metrics560.overflowX).toBeLessThanOrEqual(1)
      expect(metrics1440.userToAssistantGap).toBeLessThanOrEqual(34)
      expect(metrics1440.turnToTurnGap).toBeLessThanOrEqual(62)
      expect(metrics760.slotWidth).toBeLessThanOrEqual(31)
      expect(metrics760.contentWidth).toBeGreaterThanOrEqual(650)
      expect(metrics560.slotWidth).toBeLessThanOrEqual(27)
      expect(metrics560.contentWidth).toBeGreaterThanOrEqual(460)
    } finally {
      await page.locator('html').evaluate(el => el.setAttribute('data-appearance', 'light'))
      await app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1440, 1000))
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(1440)
    }
  })
})
