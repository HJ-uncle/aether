import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ResourceSettingsFixture, resourceModel, resourceToken, resourceWorkspace } from './fixtures/resource-settings'

function once(id: string, name: string, enabled = false) {
  const runAt = Date.now() - 1000
  return {
    id, name, enabled, tenantId: 'default', message: '发送报告', cronExpr: null, sessionId: null,
    revision: 2, scheduleRevision: 1, createdAt: runAt - 1000, updatedAt: runAt,
    ...(!enabled && id !== 'paused' ? { lastRunAt: runAt } : {}),
    configuration: {
      version: 2, schedule: { kind: 'once', runAt, timeZone: 'Asia/Shanghai' },
      target: { kind: 'standalone' }, notificationPolicy: 'silent', toolProfile: 'general'
    }
  }
}

test('自动化：清理涵盖筛选之外的已完成任务，取消、重复提交和部分失败可恢复', async () => {
  const root = resolve(__dirname, '..')
  const temp = join(root, '.e2e-tmp/automation-cleanup')
  mkdirSync(temp, { recursive: true })
  const profile = mkdtempSync(join(temp, 'profile-'))
  const jobs = [once('first', '周一'), once('second', '周二'), once('paused', '待启用'), once('active', '进行中', true)]
  const deletes: string[] = []
  let failList = true, failSecond = true
  let releaseFirst: (() => void) | undefined
  const fixture = new ResourceSettingsFixture({ handleRequest({ method, path }, response) {
    const ok = (data: unknown): void => { response.end(JSON.stringify({ code: 200, message: 'ok', data })) }
    if (method === 'GET' && path === '/api/v1/cron') {
      if (failList) response.end(JSON.stringify({ code: 40001, message: '读取列表失败', data: null }))
      else ok(jobs)
      return true
    }
    if (method !== 'DELETE' || !path.startsWith('/api/v1/cron/')) return false
    const id = path.split('/').at(-1)!
    deletes.push(id)
    const remove = (): void => {
      const index = jobs.findIndex(job => job.id === id)
      if (index >= 0) jobs.splice(index, 1)
      ok({ deleted: index >= 0 })
    }
    if (id === 'first') releaseFirst = remove
    else if (id === 'second' && failSecond) response.end(JSON.stringify({ code: 40001, message: '计划暂时无法删除', data: null }))
    else remove()
    return true
  } })
  let app: ElectronApplication | undefined
  try {
    await fixture.start()
    writeFileSync(join(profile, 'settings.json'), JSON.stringify({ engineMode: 'remote', remoteBaseUrl: fixture.origin,
      remoteWorkspaceRoot: resourceWorkspace, autoStartEngine: true, lastFolder: '', lastSessionId: '',
      lastModelId: resourceModel, appearance: 'light', thinkingMode: 'off' }))
    const env = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) =>
      value === undefined || /^(ELECTRON_RUN_AS_NODE|ELECTRON_RENDERER_URL|AETHER_IDE_REMOTE_)/i.test(key) ? [] : [[key, value]]))
    env.AETHER_IDE_REMOTE_INSTANCE_TOKEN = resourceToken
    env.AETHER_GLOBAL_DIR = join(profile, 'global')
    app = await electron.launch({ args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${profile}`], cwd: root, env })
    const page = await app.firstWindow()
    await expect(page.locator('.status-bar')).toContainText('引擎：就绪')
    const sidebar = page.getByRole('complementary', { name: '应用导航' })
    await sidebar.getByRole('button', { name: '更多', exact: true }).click()
    await sidebar.getByRole('region', { name: '更多功能' }).getByRole('button', { name: '自动化', exact: true }).click()
    const view = page.getByRole('region', { name: '自动化管理' })
    const button = (name: string) => view.getByRole('button', { name, exact: true })
    await expect(button('重试')).toBeVisible()
    await expect(view.getByText('还没有自动化')).toHaveCount(0)
    failList = false
    await button('重试').click()
    await view.getByRole('tab', { name: '已完成 2' }).click()
    const search = view.getByRole('textbox', { name: '搜索自动化' })
    await search.fill('不存在')
    await button('清除搜索').click()
    await expect(view.getByRole('article')).toHaveCount(2)
    await search.fill('周一')
    await expect(view.getByRole('article')).toHaveCount(1)
    const dialog = page.getByRole('dialog', { name: '清理 2 个已完成的一次性任务？' })
    const confirm = dialog.getByRole('button', { name: '确认清理' })
    const cancel = dialog.getByRole('button', { name: '取消' })
    await button('清理已完成').click()
    await expect(dialog).toContainText('当前筛选或搜索结果之外')
    await expect(dialog).toContainText('运行记录会保留')
    await expect(confirm).toHaveClass(/btn--danger/)
    await cancel.click()
    await expect(dialog).toBeHidden()
    await button('清理已完成').click()
    await expect(dialog).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(search).toHaveValue('周一')
    expect(deletes).toEqual([])
    await button('清理已完成').click()
    await confirm.dblclick()
    await expect.poll(() => deletes).toEqual(['first'])
    await expect(confirm).toBeDisabled()
    await expect(cancel).toBeDisabled()
    releaseFirst!()
    await expect(view.getByRole('alert')).toContainText('已删除 1/2 个任务')
    await expect(view.getByRole('tab', { name: '已完成 1' })).toBeVisible()
    await expect(view.getByText('已清理 2 个已完成的一次性任务')).toHaveCount(0)
    expect(deletes).toEqual(['first', 'second'])
    failSecond = false
    await button('清除搜索').click()
    await expect(view.getByRole('article')).toContainText('周二')
    await button('清理已完成').click()
    await page.getByRole('dialog', { name: '清理 1 个已完成的一次性任务？' }).getByRole('button', { name: '确认清理' }).click()
    await expect(view.getByRole('status')).toContainText('已清理 1 个已完成的一次性任务')
    await expect(view.getByRole('alert')).toHaveCount(0)
    await expect(button('清理已完成')).toHaveCount(0)
    await button('查看全部自动化').click()
    await expect(view.getByRole('article')).toHaveCount(2)
    expect(jobs.map(job => job.id)).toEqual(['paused', 'active'])
    expect(deletes).toEqual(['first', 'second', 'second'])
    expect(fixture.errors).toEqual([])
  } finally {
    try { await app?.close() } finally { await fixture.close() }
  }
})
