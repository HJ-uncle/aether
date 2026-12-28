/**
 * 真机 Electron E2E 测试：
 * 在真实 `<webview>`（BrowserWebviewGate + mount-webview + paint-lease + reveal）上
 * 端到端验证 AI 浏览器的全部 15 个调度工具动作、后台隐藏态截屏保活、手机设备仿真点击与跨会话隔离：
 * open / tabs / snapshot / screenshot / console / network / network_detail /
 * fill / click / press_key / scroll / viewport / navigate / wait / close
 */
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { build } from 'esbuild'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { BrowserService } from '../src/main/browser/service'
import type { BrowserToolRequest, BrowserToolResult } from '../src/shared/browser'

interface Harness {
  ready: boolean
  error?: string
  service: BrowserService
  context: { engineId: string; sessionId: string }
  otherContext: { engineId: string; sessionId: string }
  setHidden: (tabId: string, hidden: boolean) => Promise<void>
  guestCount: () => number
  paintLeaseCount: () => number
}

const root = resolve(__dirname, '..')
const artifacts = join(root, '.e2e-tmp', 'browser-ai-tools-webview')

let app: ElectronApplication | undefined
let server: Server | undefined
let fixture = ''
let origin = ''

const page1Html = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>AI Tools Page 1</title></head>
  <body style="margin:0;padding:24px;min-height:2200px;background:rgb(15,118,110);color:#fff;font:16px/1.4 system-ui;">
    <h1>AI Webview Page 1</h1>
    <input id="query-input" aria-label="搜索词" type="text" style="width:260px;height:36px;font-size:16px;" />
    <button id="submit-btn" type="button" style="height:36px;padding:0 16px;">提交查询</button>
    <button id="mobile-target" type="button" style="display:block;margin-top:24px;width:160px;height:44px;">移动端按钮</button>
    <p id="status">idle</p>
    <p id="key-log">none</p>
    <p id="mobile-log">unclicked</p>
    <script>
      console.log('ai-console-ready')
      console.warn('ai-console-warn')
      fetch('/api/ping').then(r => r.json()).then(d => { window.__ping = d })
      const input = document.getElementById('query-input')
      const status = document.getElementById('status')
      const keyLog = document.getElementById('key-log')
      document.getElementById('submit-btn').addEventListener('click', (e) => {
        status.textContent = 'submitted:' + input.value + ':trusted=' + e.isTrusted
      })
      input.addEventListener('keydown', (e) => {
        keyLog.textContent = 'key:' + e.key
      })
      document.getElementById('mobile-target').addEventListener('click', (e) => {
        document.getElementById('mobile-log').textContent = 'mobile-clicked:trusted=' + e.isTrusted
      })
    </script>
  </body>
</html>`

const page2Html = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>AI Tools Page 2</title></head>
  <body style="margin:0;padding:24px;background:#1d4ed8;color:#fff;font:16px/1.4 system-ui;">
    <h1>AI Webview Page 2</h1>
    <div id="delayed">loading</div>
    <script>
      setTimeout(() => { document.getElementById('delayed').textContent = 'async-ready-token' }, 250)
    </script>
  </body>
</html>`

async function execTool(request: BrowserToolRequest, foreign = false): Promise<BrowserToolResult> {
  return await app!.evaluate(async (_electron, { req, useForeign }) => {
    const h = (globalThis as unknown as { aiHarness: Harness }).aiHarness
    return await h.service.execute(req, useForeign ? h.otherContext : h.context)
  }, { req: request, useForeign: foreign })
}

test.beforeAll(async () => {
  mkdirSync(artifacts, { recursive: true })
  fixture = mkdtempSync(join(artifacts, 'run-'))

  server = createServer((req, res) => {
    if (req.url === '/api/ping') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true, marker: 'aether-webview-network' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(req.url === '/page2' ? page2Html : page1Html)
  })
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected loopback server')
  origin = `http://127.0.0.1:${address.port}`

  const main = join(fixture, 'main.cjs')
  await build({
    stdin: {
      contents: `
        import { app, BrowserWindow, webContents } from 'electron';
        import { BrowserService } from ${JSON.stringify(join(root, 'src/main/browser/service.ts'))};
        app.setPath('userData', ${JSON.stringify(join(fixture, 'profile'))});
        app.whenReady().then(async () => {
          const owner = new BrowserWindow({
            width: 1000, height: 760, useContentSize: true, show: true,
            webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: true, backgroundThrottling: false }
          });
          await owner.loadURL('data:text/html,' + encodeURIComponent(
            '<!doctype html><html><body style="margin:0;overflow:hidden;"><div id="host" style="position:fixed;inset:0;"></div></body></html>'
          ));
          let leases = 0;
          const context = { engineId: 'ai-e2e', sessionId: 'session-primary' };
          const otherContext = { engineId: 'ai-e2e', sessionId: 'session-foreign' };
          const applyLayout = async (tabId, mode) => {
            await owner.webContents.executeJavaScript(\`(() => {
              const el = document.querySelector('webview[data-tab-id="' + \${JSON.stringify(tabId)} + '"]');
              if (!el) return;
              if (\${JSON.stringify(mode)} === 'hidden') {
                el.style.visibility = 'hidden'; el.style.opacity = '1'; el.style.pointerEvents = 'none';
              } else if (\${JSON.stringify(mode)} === 'paint-lease') {
                el.style.visibility = 'visible'; el.style.opacity = '0.001'; el.style.pointerEvents = 'none';
              } else {
                el.style.visibility = 'visible'; el.style.opacity = '1'; el.style.pointerEvents = 'auto';
              }
            })()\`);
          };
          const service = new BrowserService(() => owner, (event) => {
            if (event.type === 'mount-webview') {
              void owner.webContents.executeJavaScript(\`(() => {
                const wv = document.createElement('webview');
                wv.dataset.tabId = \${JSON.stringify(event.tabId)};
                wv.setAttribute('partition', 'aether-wv-token:' + \${JSON.stringify(event.attachToken)});
                wv.setAttribute('allowpopups', '');
                wv.setAttribute('src', 'about:blank');
                wv.style.cssText = 'position:fixed;left:0;top:0;width:1000px;height:760px;display:inline-flex;border:0;visibility:hidden;pointer-events:none;';
                document.getElementById('host').appendChild(wv);
              })()\`);
            } else if (event.type === 'unmount-webview') {
              void owner.webContents.executeJavaScript(\`document.querySelector('webview[data-tab-id="' + \${JSON.stringify(event.tabId)} + '"]')?.remove()\`);
            } else if (event.type === 'paint-lease') {
              if (event.active) {
                leases += 1;
                void applyLayout(event.tabId, 'paint-lease').then(async () => {
                  await owner.webContents.executeJavaScript('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
                  service.confirmPaintLease(event.tabId, event.requestId);
                });
              } else {
                void applyLayout(event.tabId, 'hidden');
              }
            } else if (event.type === 'reveal') {
              void applyLayout(event.tabId, 'visible').then(async () => {
                await owner.webContents.executeJavaScript(\`document.querySelector('webview[data-tab-id="' + \${JSON.stringify(event.tabId)} + '"]')?.focus()\`);
                service.setBounds({ tabId: event.tabId, bounds: { x: 0, y: 0, width: 1000, height: 760 }, visible: true, revealRequestId: event.requestId });
              });
            }
          });
          service.attachHostWindow(owner);
          service.updateSettings({ aiEnabled: true, persistSession: false, zoomFactor: 1, defaultViewport: null });
          globalThis.aiHarness = {
            ready: true,
            service,
            context,
            otherContext,
            setHidden: async (tabId, hidden) => {
              await applyLayout(tabId, hidden ? 'hidden' : 'visible');
              service.setBounds({ tabId, bounds: { x: 0, y: 0, width: 1000, height: 760 }, visible: !hidden });
            },
            guestCount: () => webContents.getAllWebContents().filter(wc => !wc.isDestroyed() && wc.id !== owner.webContents.id).length,
            paintLeaseCount: () => leases
          };
          app.on('before-quit', () => service.dispose());
        }).catch((err) => {
          globalThis.aiHarness = { ready: true, error: String(err?.stack || err) };
        });
        app.on('window-all-closed', () => app.quit());
      `,
      resolveDir: root,
      loader: 'ts'
    },
    outfile: main,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron', '@napi-rs/canvas'],
    logLevel: 'silent'
  })

  const env = Object.fromEntries(
    Object.entries(process.env).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]]))
  )
  for (const key of Object.keys(env)) {
    if (['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL'].includes(key.toUpperCase())) delete env[key]
  }
  app = await electron.launch({ args: [main], cwd: root, env })
  await app.firstWindow()
  const bootError = await app.evaluate(async () => {
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      const h = (globalThis as unknown as { aiHarness?: Harness }).aiHarness
      if (h?.ready) return h.error ?? null
      await new Promise((r) => setTimeout(r, 50))
    }
    return 'Harness did not become ready in 15s'
  })
  expect(bootError).toBeNull()
})

test.afterAll(async () => {
  try {
    await app?.close()
  } finally {
    await new Promise<void>((done) => server?.close(() => done()))
    if (fixture) rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('AI 15 项浏览器调度动作在真实 <webview>（含后台保活截屏、设备仿真点击与跨会话隔离）全部通过', async () => {
  // 1. open（后台初始为 hidden 停靠态，触发 mount-webview + will-attach + did-attach）
  const opened = await execTool({ action: 'open', url: `${origin}/` })
  expect(opened.success).toBe(true)
  const openedOut = opened.output as { tabId: string; title: string; url: string }
  const tabId = openedOut.tabId
  expect(tabId).toBeTruthy()
  expect(openedOut.title).toContain('AI Tools Page 1')

  // 2. tabs & 跨会话隔离检查
  const tabsOwn = await execTool({ action: 'tabs' })
  expect(tabsOwn.success).toBe(true)
  expect((tabsOwn.output as { tabId: string }[]).map((t) => t.tabId)).toContain(tabId)

  const foreignSnap = await execTool({ action: 'snapshot', tabId }, true)
  expect(foreignSnap.success).toBe(false)

  // 3. 隐藏态 snapshot + screenshot（验证 paint-lease 触发并返回真实 PNG 截图）
  const hiddenSnap = await execTool({ action: 'snapshot', tabId })
  expect(hiddenSnap.success).toBe(true)
  const snapOut = hiddenSnap.output as {
    screenshot?: { dataUrl: string; width: number; height: number }
    elements: { ref?: string; role: string; name: string }[]
  }
  expect(snapOut.screenshot?.dataUrl.startsWith('data:image/png;base64,')).toBe(true)

  const hiddenShot = await execTool({ action: 'screenshot', tabId })
  expect(hiddenShot.success).toBe(true)
  const shotOut = hiddenShot.output as { dataUrl: string; width: number; height: number }
  expect(shotOut.dataUrl.startsWith('data:image/png;base64,')).toBe(true)
  expect(shotOut.width).toBeGreaterThan(200)
  expect(shotOut.height).toBeGreaterThan(200)
  const leaseCount = await app!.evaluate(() => (globalThis as unknown as { aiHarness: Harness }).aiHarness.paintLeaseCount())
  expect(leaseCount).toBeGreaterThanOrEqual(2)

  // 4. console & network & network_detail
  const consoleRes = await execTool({ action: 'console', tabId })
  expect(consoleRes.success).toBe(true)
  const consoleEntries = (consoleRes.output as { entries: { message: string }[] }).entries
  expect(consoleEntries.some((e) => e.message.includes('ai-console-ready'))).toBe(true)

  const netRes = await execTool({ action: 'network', tabId })
  expect(netRes.success).toBe(true)
  const netEntries = (netRes.output as { entries: { id: string; url: string }[] }).entries
  const pingReq = netEntries.find((e) => e.url.includes('/api/ping'))
  expect(pingReq).toBeTruthy()

  const detailRes = await execTool({ action: 'network_detail', tabId, requestId: pingReq!.id, bodyTarget: 'response' })
  expect(detailRes.success).toBe(true)
  expect(JSON.stringify(detailRes.output)).toContain('aether-webview-network')

  // 5. fill（触发 reveal 唤起可见态，输入中文）
  const inputRef = snapOut.elements.find((e) => e.name.includes('搜索词'))?.ref
  const submitRef = snapOut.elements.find((e) => e.name.includes('提交查询'))?.ref
  expect(inputRef).toBeTruthy()
  expect(submitRef).toBeTruthy()

  const fillRes = await execTool({ action: 'fill', tabId, ref: inputRef, text: '你好Aether' })
  expect(fillRes.success).toBe(true)

  // 6. press_key（在当前焦点输入框按 Enter）
  const keyRes = await execTool({ action: 'press_key', tabId, key: 'Enter' })
  expect(keyRes.success).toBe(true)
  expect((keyRes.output as { text: string }).text).toContain('key:Enter')

  // 7. click（真实物理鼠标点击提交按钮，验证 isTrusted === true 与 interaction.screenshot）
  const clickRes = await execTool({ action: 'click', tabId, ref: submitRef })
  expect(clickRes.success).toBe(true)
  const clickOut = clickRes.output as { text: string; interaction?: { type: string; screenshot?: { dataUrl: string } } }
  expect(clickOut.text).toContain('submitted:你好Aether:trusted=true')
  expect(clickOut.interaction?.type).toBe('click')
  expect(clickOut.interaction?.screenshot?.dataUrl.startsWith('data:image/png;base64,')).toBe(true)

  // 8. scroll
  const scrollRes = await execTool({ action: 'scroll', tabId, deltaY: 400 })
  expect(scrollRes.success).toBe(true)
  expect((scrollRes.output as { viewport: { scrollY: number } }).viewport.scrollY).toBeGreaterThan(0)

  // 9. viewport（切手机仿真 390x844 后再次真实点击页内按钮，验证坐标精度）
  const vpRes = await execTool({ action: 'viewport', tabId, viewport: { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 } })
  expect(vpRes.success).toBe(true)
  const vpElements = (vpRes.output as { elements: { ref?: string; name: string }[] }).elements
  const mobileBtnRef = vpElements.find((e) => e.name.includes('移动端按钮'))?.ref
  expect(mobileBtnRef).toBeTruthy()
  const mobileClick = await execTool({ action: 'click', tabId, ref: mobileBtnRef })
  expect(mobileClick.success).toBe(true)
  expect((mobileClick.output as { text: string }).text).toContain('mobile-clicked:trusted=true')

  // 10. navigate & wait
  const navRes = await execTool({ action: 'navigate', tabId, url: `${origin}/page2` })
  expect(navRes.success).toBe(true)
  expect((navRes.output as { text: string }).text).toContain('AI Webview Page 2')

  const waitRes = await execTool({ action: 'wait', tabId, text: 'async-ready-token', timeoutMs: 4000 })
  expect(waitRes.success).toBe(true)
  expect((waitRes.output as { text: string }).text).toContain('async-ready-token')

  // 11. close（验证 guest webContents 彻底清理零泄漏）
  const closeRes = await execTool({ action: 'close', tabId })
  expect(closeRes.success).toBe(true)
  await expect.poll(() => app!.evaluate(() => (globalThis as unknown as { aiHarness: Harness }).aiHarness.guestCount()), { timeout: 5000 }).toBe(0)
})
