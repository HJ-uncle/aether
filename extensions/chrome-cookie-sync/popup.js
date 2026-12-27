const statusEl = document.getElementById('status')
const siteEl = document.getElementById('site')
const syncBtn = document.getElementById('syncCurrent')
const syncAllBtn = document.getElementById('syncAll')
const reconnectBtn = document.getElementById('reconnect')
const msgEl = document.getElementById('msg')

let currentRootDomain = ''

function extractRootDomain(url) {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    const host = parsed.hostname.toLowerCase()
    const parts = host.split('.')
    return parts.length >= 2 ? parts.slice(-2).join('.') : host
  } catch {
    return ''
  }
}

function setMsg(text, isError = false) {
  msgEl.textContent = text
  msgEl.className = isError ? 'msg err' : 'msg'
}

async function refreshStatus() {
  const res = await chrome.runtime.sendMessage({ type: 'status' }).catch(() => ({ connected: false }))
  const ok = Boolean(res?.connected)
  statusEl.textContent = ok ? '已连接' : '未连接'
  statusEl.className = ok ? 'badge ok' : 'badge'
}

async function syncDomain(domain) {
  syncBtn.disabled = true
  syncAllBtn.disabled = true
  setMsg(domain ? `正在同步 ${domain}…` : '正在同步全部网站…')
  try {
    const res = await chrome.runtime.sendMessage({ type: 'push_domain', domain })
    if (res?.ok) {
      const imported = res.result?.imported ?? 0
      const domainsImported = res.result?.domainsImported ?? 0
      setMsg(
        domain
          ? `已同步 ${domain}（${imported} 条），Aether 对应页面已自动刷新。`
          : `已同步 ${domainsImported} 个站点（共 ${imported} 条），Aether 已就绪。`
      )
    } else {
      setMsg(res?.error || '同步失败，请先打开 Aether。', true)
    }
  } catch (err) {
    setMsg(err instanceof Error ? err.message : String(err), true)
  } finally {
    syncBtn.disabled = !currentRootDomain
    syncAllBtn.disabled = false
    await refreshStatus()
  }
}

async function init() {
  if (typeof chrome === 'undefined' || !chrome.runtime?.id || !chrome.tabs) {
    statusEl.textContent = '安装提示'
    siteEl.innerHTML =
      '<strong>请不要直接双击打开此文件。</strong><br/>请在 Chrome 打开 <code>chrome://extensions</code>，开启右上角「开发者模式」，然后把整个 <code>chrome-cookie-sync</code> 文件夹拖进去。'
    syncBtn.disabled = true
    syncAllBtn.disabled = true
    reconnectBtn.disabled = true
    return
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  currentRootDomain = tab?.url ? extractRootDomain(tab.url) : ''
  if (currentRootDomain) {
    siteEl.innerHTML = `当前网站：<strong>${currentRootDomain}</strong>`
    syncBtn.textContent = `同步 ${currentRootDomain}`
    syncBtn.disabled = false
  } else {
    siteEl.textContent = '当前页不是普通网站，可点下方同步全部登录态'
    syncBtn.disabled = true
  }
  await refreshStatus()
}

syncBtn.addEventListener('click', () => {
  if (currentRootDomain) void syncDomain(currentRootDomain)
})

syncAllBtn.addEventListener('click', () => {
  void syncDomain('')
})

reconnectBtn.addEventListener('click', async () => {
  setMsg('正在重连 Aether…')
  await chrome.runtime.sendMessage({ type: 'reconnect' }).catch(() => undefined)
  setTimeout(() => {
    void refreshStatus().then(() => setMsg(''))
  }, 500)
})

void init()
