/**
 * 真机 Electron E2E 测试：全局磨砂轻提示 TooltipHost 与 ConversationUsage 提示统一验证
 * 覆盖：
 * 1. 自动接管原生 HTML `title`（悬停展示磨砂 `.app-tooltip`、临时抑制原生 `title`、离开无损恢复）
 * 2. 连续划过相邻控件即时切换（Warmup）且按 Esc / 点击即关闭
 * 3. `TurnUsage` 按钮悬停出现磨砂轻提示，点击打开 Popover 后提示立即关闭且展开期间不再弹出
 * 4. 深浅主题切换下 tooltip 颜色/底色自动跟随主题令牌
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { RootRun } from '../src/shared/root-run'
import type { EngineHistoryRow } from '../src/renderer/src/core/engine/chat-history'
import { engineStorageKey } from '../src/renderer/src/core/engine/source'

const root = resolve(__dirname, '..')
const fixtureRoot = join(root, '.e2e-tmp', 'tooltip-host-ui')
const token = 'tooltip-host-e2e-token'
const modelId = 'tooltip-host-model'
const taskId = 'work-tooltip-host-session'
const taskTitle = '轻提示统一验收'
const workspaceRoot = '/remote/tooltip-host-ws'
const now = Date.now() - 10_000

const run: RootRun = {
  schemaVersion: 1,
  runId: `${taskId}-run`,
  sessionId: taskId,
  turnId: `${taskId}-turn`,
  userMessageId: `${taskId}-user`,
  assistantMessageId: `${taskId}-answer`,
  seq: 1,
  version: 2,
  status: 'succeeded',
  modelId,
  pending: [],
  workspacePaths: [workspaceRoot],
  createdAt: now,
  updatedAt: now + 3_000,
  finishedAt: now + 3_000
}

const historyRows: EngineHistoryRow[] = [
  {
    id: run.userMessageId,
    role: 'user',
    content: '帮我核对本次问答的用量明细。',
    createdAt: now,
    conversationId: run.turnId,
    metadata: { rootRunId: run.runId, turnId: run.turnId }
  },
  {
    id: run.assistantMessageId,
    role: 'assistant',
    content: '已完成用量明细核对，可以点击下方 token 胶囊查看本次问答详情。',
    createdAt: now + 3_000,
    conversationId: run.turnId,
    usage: {
      promptTokens: 1_120_000,
      completionTokens: 80_000,
      totalTokens: 1_200_000
    },
    metadata: {
      rootRunId: run.runId,
      turnId: run.turnId,
      model: modelId,
      usage: {
        promptTokens: 1_120_000,
        completionTokens: 80_000,
        totalTokens: 1_200_000
      }
    }
  }
]

const errors: string[] = []
let app: ElectronApplication | undefined
let page: Page
let fixture = ''

const envelope = (data: unknown): string => JSON.stringify({ code: 200, message: 'ok', data })
const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const path = url.pathname
  res.setHeader('content-type', 'application/json')
  if (path === '/api/v1/conversation/display') {
    const users = historyRows.filter(row => row.role === 'user')
    res.end(
      envelope({
        schemaVersion: 1,
        grouping: 'root',
        turns: users.map(row => ({
          userMessageId: row.id,
          conversationId: row.conversationId,
          preview: row.content,
          createdAt: row.createdAt
        })),
        messages: historyRows,
        loadedTurnIds: users.map(row => row.id),
        revision: `${taskId}-history`,
        mutationRevision: 'stable',
        backend: 'jsonl',
        completeness: 'complete'
      })
    )
    return
  }
  if (path === '/api/v1/chat/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n')
    return
  }
  const data =
    path === '/health' || path === '/api/v1/health'
      ? { status: 'ok' }
      : path === '/meta'
        ? {
            version: '2.0.0',
            buildId: `sha256:${'a'.repeat(64)}`,
            protocolVersion: 1,
            toolProfiles: ['general'],
            subagentSchemaVersion: 1,
            instanceId: 'tooltip-host-fixture'
          }
        : path === '/api/v1/models'
          ? [
              {
                id: modelId,
                modelId,
                provider: 'openai',
                displayName: 'Tooltip Model',
                isEnabled: true,
                capabilities: { toolCalling: true }
              }
            ]
          : path === '/api/v1/chat/snapshot'
            ? {
                schemaVersion: 1,
                sessionId: taskId,
                source: 'persisted',
                eventId: null,
                finished: true,
                history: historyRows,
                projection: [],
                run,
                runs: [run],
                subagentRuns: [],
                todos: [],
                changes: [],
                commandJobs: []
              }
            : path === '/api/v1/chat/status'
              ? { running: false, finished: true, run, lastEventId: null }
              : path === '/api/v1/chat/runs'
                ? { runs: [run] }
                : path === '/api/v1/conversation/history'
                  ? historyRows
                  : path === '/api/v1/conversation/sessions'
                    ? [{ sessionId: taskId, title: taskTitle, lastAt: now + 3_000, messageCount: historyRows.length }]
                    : path === '/api/v1/chat/admission/context'
                      ? {
                          protocolVersion: 1,
                          tenantId: 'tooltip-host',
                          sessionId: taskId,
                          namespace: { id: 'tooltip-host-db', generation: 'one' },
                          transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 },
                          root: null,
                          predecessor: null
                        }
                      : path === '/api/v1/subagent/runs'
                        ? { schemaVersion: 2, runs: [], listComplete: true, hasMore: false, revision: 'empty' }
                        : path === '/api/v1/subagent/capabilities'
                          ? {
                              schemaVersion: 2,
                              eventVersions: [1, 2],
                              views: ['legacy', 'summary'],
                              toolPagination: true,
                              eventPagination: true,
                              detailChunks: true,
                              exactWatermarks: true
                            }
                          : path === '/api/v1/collaboration/capabilities'
                            ? { protocolVersion: 1, userControllerMutation: false, rootUserControllerMutation: false }
                            : /\/sessions\/[^/]+\/binding$/.test(path)
                              ? { started: true, agentId: null, metadata: null, agent: null }
                              : path === '/api/v1/security/mode'
                                ? { mode: 'standard', sessionId: taskId }
                                : path === '/api/v1/memory/settings'
                                  ? { memoryScope: 'session', effectiveScope: 'session', enabled: false, sessionId: taskId }
                                  : path === '/api/v1/workspace/bind'
                                    ? { workspaceRoot }
                                    : path === '/api/v1/codegraph/status'
                                      ? { initialized: false, indexing: false }
                                      : path === '/api/v1/command-jobs'
                                        ? { jobs: [] }
                                        : []
  res.end(envelope(data))
})

test.beforeAll(async () => {
  await new Promise<void>((done, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', done)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing mock server port')
  const origin = `http://127.0.0.1:${address.port}`

  mkdirSync(fixtureRoot, { recursive: true })
  fixture = mkdtempSync(join(fixtureRoot, 'profile-'))
  writeFileSync(
    join(fixture, 'settings.json'),
    JSON.stringify({
      engineMode: 'remote',
      remoteBaseUrl: origin,
      remoteWorkspaceRoot: workspaceRoot,
      autoStartEngine: true,
      lastSessionId: '',
      lastFolder: '',
      lastModelId: modelId,
      appearance: 'dark',
      thinkingMode: 'off',
      showConversationUsage: true
    })
  )

  const env: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]]))
  )
  for (const key of Object.keys(env)) {
    if (
      [
        'ELECTRON_RUN_AS_NODE',
        'ELECTRON_RENDERER_URL',
        'AETHER_IDE_REMOTE_API_KEY',
        'AETHER_IDE_REMOTE_BEARER_TOKEN',
        'AETHER_IDE_REMOTE_AUTH_URL'
      ].includes(key.toUpperCase())
    ) {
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
  page.on('pageerror', err => errors.push(err.message))
  page.on('crash', () => errors.push('Renderer crashed'))

  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    win.setContentSize(1440, 960)
    win.show()
    win.focus()
  })
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 90_000 })

  const tasks = [
    {
      id: taskId,
      title: taskTitle,
      status: 'done',
      draft: '',
      createdAt: now,
      updatedAt: now + 3_000,
      workspacePath: workspaceRoot,
      modelId,
      attachments: [],
      sources: []
    }
  ]
  await page.evaluate(
    async ({ key, tasks, activeTaskId }) => {
      const value = { tasks, activeTaskId }
      localStorage.setItem(key, JSON.stringify(value))
      const view = { page: 'home', collapsed: false, workspace: false, tab: 'files', pane: 'conversation', ratio: 56 }
      localStorage.setItem('aether.work.view.v1', JSON.stringify(view))
      const storage = (window as unknown as { aether?: { storage?: { set?: (k: string, v: unknown) => void; flush?: () => void } } }).aether?.storage
      storage?.set?.(key, value)
      storage?.set?.('aether.work.view.v1', view)
      storage?.flush?.()
    },
    {
      key: 'aether.work.state.v1:' + encodeURIComponent(engineStorageKey({ mode: 'remote', baseUrl: origin })),
      tasks,
      activeTaskId: taskId
    }
  )

  await page.reload()
  await expect(page.locator('.status-bar')).toContainText('引擎：就绪', { timeout: 60_000 })
})

test.afterAll(async () => {
  try {
    await app?.close()
  } finally {
    await new Promise<void>(resolveClose => server.close(() => resolveClose()))
    if (fixture) rmSync(fixture, { recursive: true, force: true })
  }
})

test('TooltipHost 统一接管原生 title，支持连续划过、主题材质与 TurnUsage Popover 互斥', async () => {
  const tooltip = page.locator('[data-tooltip-host="true"][role="tooltip"]')

  // 1. 悬停在带原生 title 的按钮上：弹出磨砂 .app-tooltip，同时临时抑制原生 title
  const themeBtn = page.getByRole('button', { name: '切换到浅色主题' })
  const agentBtn = page.getByRole('button', { name: /切换 Agent|Aether Work/ }).first()
  await expect(themeBtn).toHaveAttribute('title', '切换到浅色主题')

  await themeBtn.hover()
  await expect(tooltip).toBeVisible({ timeout: 2000 })
  await expect(tooltip).toContainText('切换到浅色主题')
  await expect(themeBtn).not.toHaveAttribute('title', /.+/)

  const darkStyles = await tooltip.evaluate(el => {
    const cs = getComputedStyle(el)
    return {
      borderRadius: cs.borderRadius,
      boxShadow: cs.boxShadow,
      backgroundColor: cs.backgroundColor,
      color: cs.color,
      pointerEvents: cs.pointerEvents
    }
  })
  expect(darkStyles.borderRadius).toBe('8px')
  expect(darkStyles.boxShadow).toBe('none')
  expect(darkStyles.pointerEvents).toBe('none')

  // 2. 连续划过另一个带原生 title 的按钮（Warmup 即时切换）且原按钮 title 无损恢复
  await agentBtn.hover()
  await expect(tooltip).toContainText('切换 Agent', { timeout: 300 })
  await expect(themeBtn).toHaveAttribute('title', '切换到浅色主题')

  // 移开后关闭并恢复原按钮 title
  await page.mouse.move(4, 4)
  await expect(tooltip).toHaveCount(0)
  await expect(agentBtn).toHaveAttribute('title', /切换 Agent/)

  // 3. 验证 TurnUsage 按钮（来自真实加载的会话）：悬停弹出磨砂提示，点击展开 Popover 后立刻关闭且展开期间不再弹出
  const usageTrigger = page.locator('button.turn-usage__trigger').first()
  await expect(usageTrigger).toBeVisible({ timeout: 15_000 })
  await expect(usageTrigger).not.toHaveAttribute('title', /.+/)

  await usageTrigger.hover()
  await expect(tooltip).toBeVisible({ timeout: 2000 })
  await expect(tooltip).toContainText('查看本次问答的时间、耗时与 Token 明细')

  await usageTrigger.click()
  await expect(page.locator('.popover__panel')).toBeVisible()
  await expect(tooltip).toHaveCount(0)

  // Popover 展开期间移出再悬停在触发按钮上，不再弹出 tooltip
  await page.mouse.move(4, 4)
  await usageTrigger.hover()
  await page.waitForTimeout(550)
  await expect(tooltip).toHaveCount(0)

  // 关闭 Popover
  await page.keyboard.press('Escape')
  await expect(page.locator('.popover__panel')).toHaveCount(0)

  // 4. 切到浅色主题，验证 tooltip 颜色自动跟随主题变量
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-appearance', 'light')
  })
  await page.mouse.move(4, 4)
  await agentBtn.hover()
  await expect(tooltip).toBeVisible({ timeout: 2000 })
  const lightStyles = await tooltip.evaluate(el => {
    const cs = getComputedStyle(el)
    return {
      backgroundColor: cs.backgroundColor,
      color: cs.color
    }
  })
  expect(lightStyles.backgroundColor).not.toBe(darkStyles.backgroundColor)
  expect(lightStyles.color).not.toBe(darkStyles.color)

  expect(errors).toEqual([])
})
