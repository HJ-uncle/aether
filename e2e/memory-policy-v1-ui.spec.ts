/** Real Electron + isolated HTTP/disk fixture for Memory Policy v1:
 * three-mode settings (off / explicit / auto), origin badges/filter/promotion,
 * composer auto-memory lock in non-auto modes, /chat memoryPolicyVersion: 1,
 * and memory_change confirmation card (without full-access escalation). */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { RootRun } from '../src/shared/root-run'

const root = resolve(__dirname, '..'), fixtures = join(root, '.e2e-tmp')
const modelId = 'memory-v1-fixture-model'
const token = 'disposable-memory-v1-token', remoteRoot = '/remote/memory-v1'

type Mode = 'off' | 'explicit' | 'auto'
interface RecordRow {
  id: string; scope: 'global' | 'session'; type: 'fact' | 'preference'
  summary: string; importance: number; origin: 'explicit' | 'automatic' | 'legacy'; revision: number; updatedAt: number
}

const state = {
  mode: 'explicit' as Mode,
  globalEnabled: false,
  sessionDefaultEnabled: false,
  overrides: {} as Record<string, boolean | null>,
  records: [
    { id: 'rec-exp-1', scope: 'global', type: 'preference', summary: '默认使用简体中文', importance: 0.9, origin: 'explicit', revision: 1, updatedAt: Date.now() - 3000 },
    { id: 'rec-auto-1', scope: 'global', type: 'fact', summary: '项目使用 pnpm', importance: 0.7, origin: 'automatic', revision: 1, updatedAt: Date.now() - 2000 },
    { id: 'rec-leg-1', scope: 'global', type: 'fact', summary: '旧版历史条目', importance: 0.5, origin: 'legacy', revision: 1, updatedAt: Date.now() - 1000 }
  ] as RecordRow[]
}

const errors: string[] = []
const prefWrites: Array<Record<string, unknown>> = []
const promoteCalls: Array<{ id: string; body: Record<string, unknown> }> = []
const chatBodies: Array<Record<string, unknown>> = []
const toolResponses: Array<Record<string, unknown>> = []

let activeSessionId = ''
let currentRun: RootRun | undefined
const history: Array<Record<string, unknown>> = []
let app: ElectronApplication | undefined
let page: Page
let fixture = ''

const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })

function preferencesPayload() {
  return {
    globalEnabled: state.globalEnabled,
    sessionDefaultEnabled: state.sessionDefaultEnabled,
    enabled: true,
    mode: state.mode,
    memoryPolicyVersion: 1
  }
}

function settingsPayload(sessionId: string) {
  const sessionOverride = state.overrides[sessionId] ?? null
  const sessionEnabled = state.mode === 'auto' ? (sessionOverride ?? state.sessionDefaultEnabled) : false
  const effectiveScopes = state.mode === 'auto'
    ? [...(state.globalEnabled ? ['global'] : []), ...(sessionEnabled ? ['session'] : [])]
    : []
  const scope = sessionEnabled ? 'session' : (state.mode === 'auto' && state.globalEnabled ? 'global' : 'off')
  return {
    sessionId,
    memoryScope: scope,
    effectiveScope: scope,
    enabled: true,
    globalEnabled: state.globalEnabled,
    sessionDefaultEnabled: state.sessionDefaultEnabled,
    sessionOverride,
    sessionEnabled,
    effectiveScopes,
    mode: state.mode,
    memoryPolicyVersion: 1
  }
}

const server = createServer((request, response) => { void (async () => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1')
  const path = url.pathname
  const id = url.searchParams.get('sessionId') ?? activeSessionId
  let raw = ''
  for await (const chunk of request) raw += chunk.toString()
  const body = raw ? JSON.parse(raw) as Record<string, unknown> : {}

  response.setHeader('content-type', 'application/json')
  if (path.startsWith('/api/') && request.headers['x-aether-instance-token'] !== token) {
    throw new Error(`Unauthenticated request: ${path}`)
  }

  if (path === '/api/v1/memory/preferences') {
    if (request.method === 'PUT') {
      prefWrites.push(body)
      if (body.mode === 'off' || body.mode === 'explicit' || body.mode === 'auto') state.mode = body.mode
      if (typeof body.globalEnabled === 'boolean') state.globalEnabled = body.globalEnabled
      if (typeof body.sessionDefaultEnabled === 'boolean') state.sessionDefaultEnabled = body.sessionDefaultEnabled
    }
    response.end(envelope(preferencesPayload()))
    return
  }

  if (path === '/api/v1/memory/settings') {
    if (request.method === 'PUT') {
      const sid = String(body.sessionId)
      state.overrides[sid] = (body.sessionEnabled as boolean | null) ?? null
      response.end(envelope(settingsPayload(sid)))
      return
    }
    response.end(envelope(settingsPayload(id)))
    return
  }

  if (path === '/api/v1/memory/list') {
    const origin = url.searchParams.get('origin') || ''
    const filtered = state.records.filter(row => !origin || row.origin === origin)
    response.end(JSON.stringify({
      code: 200,
      message: 'ok',
      data: filtered,
      pagination: { current: 1, pageSize: 20, total: filtered.length, totalPages: 1 }
    }))
    return
  }

  const promoteMatch = /^\/api\/v1\/memory\/nodes\/([^/]+)\/promote$/.exec(path)
  if (promoteMatch && request.method === 'POST') {
    const targetId = decodeURIComponent(promoteMatch[1])
    promoteCalls.push({ id: targetId, body })
    const row = state.records.find(item => item.id === targetId)
    if (!row) { response.writeHead(404).end(envelope(null)); return }
    row.origin = 'explicit'
    row.revision += 1
    response.end(envelope(row))
    return
  }

  if (path === '/api/v1/chat' && request.method === 'POST') {
    chatBodies.push(body)
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const send = (payload: Record<string, unknown>) => response.write(`data: ${JSON.stringify(payload)}\n\n`)
    const now = Date.now()
    const sid = String(body.sessionId || activeSessionId || 'mem-v1-session')
    activeSessionId = sid

    if (body.toolResponse && typeof body.toolResponse === 'object') {
      const tr = body.toolResponse as Record<string, unknown>
      toolResponses.push(tr)
      const finished: RootRun = {
        ...currentRun!,
        version: (currentRun?.version ?? 1) + 1,
        status: 'succeeded',
        pending: (currentRun?.pending ?? []).map(item => ({ ...item, status: 'answered', output: String(tr.output ?? '') })),
        updatedAt: now,
        finishedAt: now
      }
      currentRun = finished
      history.push({ id: 'assistant-mem-1', role: 'assistant', content: '已按你的确认仅在本会话记住。', createdAt: now, conversationId: finished.turnId, metadata: { rootRunId: finished.runId } })
      send({ run: finished })
      send({ content: '已按你的确认仅在本会话记住。' })
      response.end('data: [DONE]\n\n')
      return
    }

    const memoryChange = {
      action: 'remember',
      summary: '默认使用简体中文',
      memoryType: 'preference',
      options: [
        { id: 'remember:session', label: '仅在本会话记住', action: 'remember', scope: 'session' },
        { id: 'remember:global', label: '记住到所有会话（全局）', action: 'remember', scope: 'global' },
        { id: 'cancel', label: '取消', action: 'cancel' }
      ],
      expiresAt: now + 600_000
    }
    const pendingItem = {
      requestId: 'req-mem-v1-1',
      kind: 'permission' as const,
      toolCallId: 'tc-mem-v1-1',
      toolName: 'remember',
      args: { content: '默认使用简体中文', type: 'preference' },
      description: '确认记住以下内容？',
      options: ['remember:session', 'remember:global', 'cancel'],
      status: 'pending' as const,
      memoryChange
    }
    const waitingRun: RootRun = {
      schemaVersion: 1,
      runId: 'run-mem-v1-1',
      sessionId: sid,
      turnId: 'turn-mem-v1-1',
      userMessageId: 'user-mem-v1-1',
      assistantMessageId: 'assistant-mem-v1-1',
      seq: 1,
      version: 1,
      status: 'waiting',
      modelId,
      pending: [pendingItem],
      workspacePaths: [],
      createdAt: now,
      updatedAt: now
    }
    currentRun = waitingRun
    history.splice(0, history.length, {
      id: waitingRun.userMessageId,
      role: 'user',
      content: String(body.message ?? ''),
      createdAt: now,
      conversationId: waitingRun.turnId,
      metadata: { rootRunId: waitingRun.runId }
    })
    send({ sessionId: sid, run: waitingRun })
    send({
      permissionRequest: {
        requestId: 'tc-mem-v1-1',
        toolCallId: 'tc-mem-v1-1',
        toolName: 'remember',
        description: '确认记住以下内容？',
        args: { content: '默认使用简体中文', type: 'preference' },
        options: ['remember:session', 'remember:global', 'cancel'],
        memoryChange
      }
    })
    response.end('data: [DONE]\n\n')
    return
  }

  if (['/api/v1/workbench/clients', '/api/v1/browser/clients', '/api/v1/terminal/create', '/api/v1/lsp/request', '/api/v1/cron/capabilities'].includes(path)) {
    response.writeHead(404).end(envelope(null)); return
  }
  if (path === '/api/v1/workspace/bind') { response.end(envelope({ workspaceRoot: remoteRoot })); return }
  if (path === '/api/v1/chat/stream') { response.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n'); return }
  if (path === '/api/v1/conversation/display') {
    const users = history.filter(row => row.role === 'user')
    response.end(envelope({
      schemaVersion: 1, grouping: 'root',
      turns: users.map(row => ({ userMessageId: row.id, conversationId: row.conversationId, preview: row.content, createdAt: row.createdAt })),
      messages: history, loadedTurnIds: users.map(row => row.id),
      revision: `rev-${history.length}`, mutationRevision: `rev-${history.length}`, backend: 'jsonl', completeness: 'complete'
    }))
    return
  }

  const data = path === '/health' ? { status: 'ok' }
    : path === '/meta' ? { version: '2.2.12', buildId: `sha256:${'a'.repeat(64)}`, protocolVersion: 1, toolProfiles: ['general'], subagentSchemaVersion: 1, instanceId: 'memory-v1-fixture' }
    : path === '/api/v1/models' ? [{ id: modelId, modelId, provider: 'openai', displayName: 'Memory V1 Fixture', isEnabled: true, capabilities: { toolCalling: true } }]
    : path === '/api/v1/chat/snapshot' ? {
        schemaVersion: 1, sessionId: id, source: 'persisted', eventId: null, finished: !currentRun || currentRun.status === 'succeeded',
        history, projection: [], run: currentRun, runs: currentRun ? [currentRun] : [], subagentRuns: [], todos: [], changes: [], commandJobs: []
      }
    : path === '/api/v1/chat/status' ? { running: false, finished: !currentRun || currentRun.status === 'succeeded', run: currentRun, lastEventId: null }
    : path === '/api/v1/chat/runs' ? { runs: currentRun ? [currentRun] : [] }
    : path === '/api/v1/conversation/history' ? history
    : path === '/api/v1/conversation/sessions' ? (activeSessionId ? [{ sessionId: activeSessionId, title: '记忆测试会话', lastAt: Date.now(), messageCount: history.length }] : [])
    : path === '/api/v1/chat/admission/context' ? {
        protocolVersion: 1, tenantId: 'memory-v1-tenant', sessionId: id,
        namespace: { id: 'memory-v1-db', generation: 'one' },
        transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 },
        root: currentRun ?? null, predecessor: null
      }
    : path === '/api/v1/subagent/capabilities' ? { schemaVersion: 2, eventVersions: [1, 2], views: ['legacy', 'summary'], toolPagination: true, eventPagination: true, detailChunks: true, exactWatermarks: true }
    : path === '/api/v1/subagent/runs' ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
    : path === '/api/v1/collaboration/capabilities' ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
    : /\/sessions\/[^/]+\/binding$/.test(path) ? { started: Boolean(currentRun), agentId: null, metadata: null, agent: null }
    : path === '/api/v1/security/mode' ? { mode: 'standard', sessionId: id }
    : path === '/api/v1/workspace/directory' ? { root: remoteRoot, bindingEpoch: 'one', entries: [] }
    : path === '/api/v1/codegraph/status' ? { initialized: false, indexing: false }
    : path === '/api/v1/command-jobs' ? { jobs: [] } : []
  response.end(envelope(data))
})().catch(error => {
  errors.push(String(error))
  if (!response.headersSent) response.writeHead(500)
  response.end('Fixture error')
}) })

test.describe.serial('Memory Policy v1 桌面端交互验收', () => {
  test.beforeAll(async () => {
    mkdirSync(fixtures, { recursive: true })
    fixture = mkdtempSync(join(fixtures, 'memory-policy-v1-'))
    await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing fixture port')
    const origin = `http://127.0.0.1:${address.port}`
    writeFileSync(join(fixture, 'settings.json'), JSON.stringify({
      engineMode: 'remote', remoteBaseUrl: origin, remoteWorkspaceRoot: remoteRoot,
      autoStartEngine: true, lastSessionId: '', lastFolder: '', lastModelId: modelId, appearance: 'light', thinkingMode: 'off'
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
    page = await app.firstWindow()
    page.on('pageerror', error => errors.push(error.message))
    page.on('crash', () => errors.push('Renderer crashed'))
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      win.setContentSize(1440, 960)
      win.show()
      win.focus()
    })
    await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })
  })

  test.afterAll(async () => {
    try { await app?.close() } finally {
      server.closeAllConnections()
      await new Promise<void>(done => server.close(() => done()))
      if (fixture) {
        const target = resolve(fixture)
        if (dirname(target) !== fixtures || !basename(target).startsWith('memory-policy-v1-')) throw new Error('Unsafe cleanup')
        rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }
    }
  })

  test('三态设置页切换、自动范围最小权限默认、来源标签与转为用户指定提升', async () => {
    await page.locator('.menu-bar').getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('menuitem', { name: /打开设置/ }).click()
    const dialog = page.getByRole('dialog', { name: '设置', exact: true })
    await dialog.getByRole('tab', { name: '知识与记忆体', exact: true }).click()
    await dialog.getByRole('tab', { name: '记忆体', exact: true }).click()

    const modeGroup = dialog.getByRole('radiogroup', { name: '记忆体模式' })
    await expect(modeGroup.getByRole('radio', { name: '仅用户指定', exact: true })).toHaveAttribute('aria-checked', 'true')
    // Clean default explicit mode must NOT show automatic switches or a misleading "paused" banner.
    await expect(dialog.getByRole('switch', { name: '全局记忆体' })).toHaveCount(0)
    await expect(dialog.locator('.memory-preferences__paused')).toHaveCount(0)
    await expect(dialog).toContainText('默认使用简体中文')
    await expect(dialog).toContainText('项目使用 pnpm')
    await expect(dialog).toContainText('用户指定')
    await expect(dialog).toContainText('自动提取')
    await expect(dialog).toContainText('历史记录')

    // Switch to off, then back to explicit
    await modeGroup.getByRole('radio', { name: '关闭', exact: true }).click()
    await expect(modeGroup.getByRole('radio', { name: '关闭', exact: true })).toHaveAttribute('aria-checked', 'true')
    expect(prefWrites.at(-1)).toEqual({ mode: 'off', memoryPolicyVersion: 1 })
    await modeGroup.getByRole('radio', { name: '仅用户指定', exact: true }).click()
    await expect(modeGroup.getByRole('radio', { name: '仅用户指定', exact: true })).toHaveAttribute('aria-checked', 'true')
    expect(prefWrites.at(-1)).toEqual({ mode: 'explicit', memoryPolicyVersion: 1 })

    // Promote automatic record to explicit
    const autoRow = dialog.locator('.memory-record', { hasText: '项目使用 pnpm' })
    await autoRow.getByRole('button', { name: '项目使用 pnpm 的更多操作', exact: true }).click()
    await page.getByRole('dialog', { name: '项目使用 pnpm 的操作', exact: true }).getByRole('button', { name: '转为用户指定', exact: true }).click()
    await expect.poll(() => promoteCalls.length).toBe(1)
    expect(promoteCalls[0]).toEqual({
      id: 'rec-auto-1',
      body: { scope: 'global', expectedRevision: 1, memoryPolicyVersion: 1 }
    })
    await expect(autoRow.locator('.memory-origin-badge')).toHaveText('用户指定')

    // Switch from both-off to auto: must enable sessionDefaultEnabled only, NEVER auto-enable globalEnabled
    await modeGroup.getByRole('radio', { name: '自动记忆', exact: true }).click()
    await expect(modeGroup.getByRole('radio', { name: '自动记忆', exact: true })).toHaveAttribute('aria-checked', 'true')
    expect(prefWrites.at(-1)).toEqual({ mode: 'auto', sessionDefaultEnabled: true, memoryPolicyVersion: 1 })
    await expect(dialog.getByRole('switch', { name: '全局记忆体' })).toHaveAttribute('aria-checked', 'false')
    await expect(dialog.getByRole('switch', { name: '默认开启会话记忆体' })).toHaveAttribute('aria-checked', 'true')

    // Switch back to explicit for the chat confirmation test: now saved auto scopes exist, so the restore hint appears.
    await modeGroup.getByRole('radio', { name: '仅用户指定', exact: true }).click()
    await expect(modeGroup.getByRole('radio', { name: '仅用户指定', exact: true })).toHaveAttribute('aria-checked', 'true')
    await expect(dialog.locator('.memory-preferences__paused')).toContainText('已保留你之前的自动记忆体范围设置')
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    expect(errors).toEqual([])
  })

  test('对话发送携带 memoryPolicyVersion:1、展示 memory_change 确认卡（无始终允许）且会话下拉按模式锁定', async () => {
    const textbox = page.getByRole('textbox', { name: '任务目标' })
    await textbox.fill('请记住我默认使用简体中文')
    await page.getByRole('button', { name: '开始任务', exact: true }).click()

    // Confirmation card appears with sealed buttons and NO full-access escalation
    await expect(page.getByText('确认写入记忆体')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('默认使用简体中文', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '仅在本会话记住', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '记住到所有会话（全局）', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '取消', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: /完全访问并放行/ })).toHaveCount(0)

    expect(chatBodies[0]?.memoryPolicyVersion).toBe(1)

    // Composer preference shows locked explicit mode
    await page.locator('.work-view').getByRole('button', { name: '对话偏好', exact: true }).click()
    const memBtn = page.getByRole('button', { name: '本会话自动记忆体：仅用户指定', exact: true })
    await expect(memBtn).toBeDisabled()
    await page.keyboard.press('Escape')

    // Click sealed choice and verify exact toolResponse payload
    await page.getByRole('button', { name: '仅在本会话记住', exact: true }).click()
    await expect.poll(() => toolResponses.length).toBe(1)
    expect(toolResponses[0]).toMatchObject({
      toolCallId: 'tc-mem-v1-1',
      name: 'remember',
      output: 'remember:session'
    })
    await expect(page.locator('.work-view')).toContainText('已按你的确认仅在本会话记住。')
    expect(errors).toEqual([])
  })
})
