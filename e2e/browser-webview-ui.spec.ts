/**
 * 真机 Electron E2E 测试：
 * 验证正式迁移到 `<webview>` 后的端到端核心体验与安全边界：
 * 1. 内置浏览器在常驻 `[data-browser-webview-host]` 中以 `<webview>` 加载真实网页，guest 进程 sandboxed === true 且零权限泄露；
 * 2. 打开工具栏菜单、右键菜单、Toast、窄屏导航抽屉遮罩时，`<webview>` 保持持续可见且 rAF 不断帧（零遮挡、零闪烁、无截图垫底）；
 * 3. 点击网页内部通过 `before-mouse-event` 自动关闭宿主菜单；
 * 4. 切离浏览器页（隐藏停靠）后调用截屏接口，通过 `paint-lease` 保活正常返回非空真实 PNG 截图。
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(__dirname, '..')
const fixtureRoot = join(root, '.e2e-tmp', 'browser-webview-ui')

let app: ElectronApplication
let page: Page
let server: Server
let pageUrl = ''
let fixture = ''
const pageErrors: string[] = []

async function getGuestWebContentsInfo(targetUrlPrefix: string) {
  return await app.evaluate(({ webContents, app: electronApp }, prefix) => {
    const guests = webContents.getAllWebContents().filter((wc) => !wc.isDestroyed() && wc.getURL().startsWith(prefix))
    const guest = guests[guests.length - 1]
    if (!guest) return null
    const pid = guest.getOSProcessId()
    const metric = electronApp.getAppMetrics().find((m) => m.pid === pid)
    return {
      id: guest.id,
      url: guest.getURL(),
      sandboxed: metric?.sandboxed ?? null
    }
  }, targetUrlPrefix)
}

test.beforeAll(async () => {
  mkdirSync(fixtureRoot, { recursive: true })
  fixture = mkdtempSync(join(fixtureRoot, 'run-'))
  writeFileSync(
    join(fixture, 'settings.json'),
    JSON.stringify({
      engineMode: 'embedded',
      autoStartEngine: false,
      lastSessionId: '',
      lastFolder: '',
      appearance: 'dark',
      thinkingMode: 'off'
    })
  )

  server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    if (req.url === '/target-blank') {
      res.end(`<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Target Blank Opened</title></head>
  <body style="margin:0;min-height:100vh;background:#0f766e;color:#fff;font:28px/1.4 system-ui;display:grid;place-items:center;">
    <main><h1>Opened via target=_blank</h1></main>
  </body>
</html>`)
      return
    }
    res.end(`<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Webview Migration Fixture</title></head>
  <body style="margin:0;min-height:100vh;background:rgb(29,78,216);color:#fff;font:28px/1.4 system-ui;display:grid;place-items:center;">
    <main style="text-align:center;">
      <h1>Aether Webview Live Surface</h1>
      <a id="blank-link" href="/target-blank" target="_blank" style="display:inline-block;padding:12px 24px;background:#fff;color:#111;border-radius:8px;text-decoration:none;">Open New Tab Link</a>
    </main>
    <script>
      window.__rafCount = 0;
      (function tick() { window.__rafCount++; requestAnimationFrame(tick); })();
    </script>
  </body>
</html>`)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected loopback fixture server')
  pageUrl = `http://127.0.0.1:${address.port}/`

  const env: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]]))
  )
  for (const key of Object.keys(env)) {
    if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL'].includes(key.toUpperCase())) {
      delete env[key]
    }
  }
  env.AETHER_GLOBAL_DIR = join(fixture, 'global')

  app = await electron.launch({
    args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`],
    cwd: root,
    env
  })
  page = await app.firstWindow()
  page.on('pageerror', (err) => pageErrors.push(err.message))
  page.on('crash', () => pageErrors.push('Renderer crashed'))
  await page.waitForLoadState('domcontentloaded')
})

test.afterAll(async () => {
  try {
    await app?.close()
  } finally {
    await new Promise<void>((done) => server?.close(() => done()))
    if (fixture) rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('菜单、Toast、窄屏抽屉全部直接叠加在活 <webview> 上且零闪烁，支持点击关闭与后台保活截屏', async () => {
  // 1. 打开独立浏览器页并导航到本地测试页
  await page.evaluate(() => {
    const key = 'aether.work.view.v1'
    localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key) || '{}'), page: 'browser' }))
  })
  await page.reload()
  await page.waitForLoadState('domcontentloaded')

  const addressInput = page.locator('input[aria-label="网页地址"]')
  await expect(addressInput).toBeVisible()
  await addressInput.fill(pageUrl)
  await addressInput.press('Enter')

  await expect(page.locator('.browser-tab.is-active')).toContainText('Webview Migration Fixture', { timeout: 15000 })

  // 确认 <webview> 已挂在常驻宿主层且处于可见态
  const frame = page.locator('[data-browser-webview-host] .browser-webview-host__frame').first()
  await expect(frame).toBeVisible()
  await expect(frame.locator('webview')).toHaveCount(1)
  const tabId = await frame.getAttribute('data-browser-webview-tab')
  expect(tabId).toBeTruthy()

  // 确认 guest 进程处于 OS 沙箱且无 window.aether 泄露
  const guestInfo = await getGuestWebContentsInfo(pageUrl)
  expect(guestInfo).not.toBeNull()
  expect(guestInfo!.sandboxed).toBe(true)
  const guestProbe = await app.evaluate(async ({ webContents }, id) => {
    const wc = webContents.fromId(id)
    if (!wc) return null
    return await wc.executeJavaScript('({ hasAether: typeof window.aether !== "undefined", raf: window.__rafCount })')
  }, guestInfo!.id)
  expect(guestProbe?.hasAether).toBe(false)

  // 2. 打开右上角“浏览器更多操作”菜单：<webview> 保持可见且 rAF 持续推进（0 闪烁、无截图垫底）
  const rafBefore = guestProbe!.raf as number
  await page.locator('button[aria-label="浏览器更多操作"]').click()
  const moreMenu = page.locator('[role="menu"][aria-label="浏览器更多操作"]')
  await expect(moreMenu).toBeVisible()
  await expect(frame).toHaveCSS('visibility', 'visible')
  await expect(frame).toHaveCSS('opacity', '1')
  await expect(page.locator('.browser-surface__freeze')).toHaveCount(0)

  await page.waitForTimeout(150)
  const rafDuringMenu = await app.evaluate(async ({ webContents }, id) => {
    const wc = webContents.fromId(id)
    return wc ? await wc.executeJavaScript('window.__rafCount') : 0
  }, guestInfo!.id)
  expect(rafDuringMenu).toBeGreaterThan(rafBefore + 2)

  // 3. 在 guest 网页内触发鼠标按下，验证 before-mouse-event 自动关闭宿主菜单
  await app.evaluate(({ webContents }, id) => {
    const wc = webContents.fromId(id)
    wc?.sendInputEvent({ type: 'mouseDown', x: 20, y: 20, button: 'left', clickCount: 1 })
    wc?.sendInputEvent({ type: 'mouseUp', x: 20, y: 20, button: 'left', clickCount: 1 })
  }, guestInfo!.id)
  await expect(moreMenu).toHaveCount(0, { timeout: 5000 })

  // 3B. 真实鼠标点击网页内的 <a target="_blank"> 链接，验证自动在内置浏览器打开并切换到新标签页且不弹独立原生窗口
  const linkCenter = await app.evaluate(async ({ webContents }, id) => {
    const wc = webContents.fromId(id)
    if (!wc) return null
    return await wc.executeJavaScript(`(() => {
      const r = document.getElementById('blank-link').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`)
  }, guestInfo!.id)
  expect(linkCenter).not.toBeNull()
  const frameBox = await frame.boundingBox()
  expect(frameBox).not.toBeNull()
  await page.mouse.click(frameBox!.x + linkCenter!.x, frameBox!.y + linkCenter!.y)
  await expect(page.locator('.browser-tab')).toHaveCount(2, { timeout: 10000 })
  await expect(page.locator('.browser-tab.is-active')).toContainText('Target Blank Opened', { timeout: 10000 })
  const windowCount = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
  expect(windowCount).toBe(1)
  // 切回原标签页继续后续验证
  await page.locator('.browser-tab', { hasText: 'Webview Migration Fixture' }).locator('button[role="tab"]').click()
  await expect(page.locator('.browser-tab.is-active')).toContainText('Webview Migration Fixture')

  // 4. 右键标签复制地址触发 Toast：Toast 在默认右下角可见，且 <webview> 全程保持可见
  await page.locator('.browser-tab.is-active button[role="tab"]').click({ button: 'right' })
  await expect(page.locator('.browser-tab-menu-host [role="menu"]')).toBeVisible()
  await page.locator('.browser-tab-menu-host [role="menuitem"]', { hasText: '复制网页地址' }).click()
  const toastItem = page.locator('.toast-host__item').first()
  await expect(toastItem).toBeVisible({ timeout: 5000 })
  await expect(toastItem).toContainText('网页地址已复制')
  await expect(frame).toHaveCSS('visibility', 'visible')
  await toastItem.click()

  // 5. 窄窗口展开导航抽屉遮罩（.work-navigation-scrim）：抽屉自然压在活网页之上，网页无需隐藏
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    win?.setContentSize(960, 700)
  })
  const toggleNav = page.locator('button[aria-label="展开 应用导航"]').first()
  await expect(toggleNav).toBeVisible({ timeout: 5000 })
  await toggleNav.click()
  const scrim = page.locator('.work-navigation-scrim')
  await expect(scrim).toBeVisible({ timeout: 5000 })
  await expect(frame).toHaveCSS('visibility', 'visible')

  // 点击“新任务”切离浏览器页，使 <webview> 进入隐藏停靠态
  await page.locator('.work-sidebar').getByRole('button', { name: '新任务', exact: true }).click()
  await expect(frame).toHaveCSS('visibility', 'hidden', { timeout: 5000 })

  // 6. 在隐藏停靠态调用截屏接口，验证 paint-lease（opacity: 0.001）正常返回非空真实 PNG
  const shotResult = await page.evaluate((id) => window.aether.browser.read(id, 'screenshot'), tabId!)
  expect(shotResult.success).toBe(true)
  const output = shotResult.output as { dataUrl?: string; width?: number; height?: number }
  expect(output.dataUrl?.startsWith('data:image/png;base64,')).toBe(true)
  expect(output.width ?? 0).toBeGreaterThan(100)
  expect(output.height ?? 0).toBeGreaterThan(100)
  // 截屏结束后自动归还租约，恢复隐藏停靠态
  await expect(frame).toHaveCSS('visibility', 'hidden', { timeout: 5000 })

  // 7. 验证 dev 刷新页面（page.reload）后，原本打开的网页标签自动恢复，不再强制清空
  await page.evaluate(() => {
    const key = 'aether.work.view.v1'
    localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key) || '{}'), page: 'browser' }))
  })
  await page.reload()
  await page.waitForLoadState('domcontentloaded')
  await expect(page.locator('.browser-tab', { hasText: 'Webview Migration Fixture' })).toBeVisible({ timeout: 15000 })
  await expect(page.locator('.browser-tab', { hasText: 'Target Blank Opened' })).toBeVisible({ timeout: 15000 })

  // 8. 验证应用完全退出并重启（保留同一 userData）后，原本打开的标签自动恢复；用户手动关闭后重启不再复活
  await app.close()
  const env: Record<string, string> = Object.fromEntries(
    Object.entries(process.env).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]]))
  )
  for (const key of Object.keys(env)) {
    if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL'].includes(key.toUpperCase())) delete env[key]
  }
  env.AETHER_GLOBAL_DIR = join(fixture, 'global')
  app = await electron.launch({
    args: [process.env.AETHER_E2E_APP_ENTRY || join(root, 'out/main/index.js'), `--user-data-dir=${fixture}`],
    cwd: root,
    env
  })
  page = await app.firstWindow()
  page.on('pageerror', (err) => pageErrors.push(err.message))
  await page.waitForLoadState('domcontentloaded')
  await expect(page.locator('.browser-tab', { hasText: 'Webview Migration Fixture' })).toBeVisible({ timeout: 15000 })
  await expect(page.locator('.browser-tab', { hasText: 'Target Blank Opened' })).toBeVisible({ timeout: 15000 })

  // 主动关闭两个标签后再刷新，确认不会幽灵复活
  await page.locator('.browser-tab', { hasText: 'Target Blank Opened' }).locator('button[aria-label^="关闭网页"]').click()
  await expect(page.locator('.browser-tab', { hasText: 'Target Blank Opened' })).toHaveCount(0, { timeout: 5000 })
  await page.reload()
  await page.waitForLoadState('domcontentloaded')
  await expect(page.locator('.browser-tab', { hasText: 'Webview Migration Fixture' })).toBeVisible({ timeout: 15000 })
  await expect(page.locator('.browser-tab', { hasText: 'Target Blank Opened' })).toHaveCount(0)

  expect(pageErrors).toEqual([])
})
