const HOST_NAME = 'io.github.aether.cookie_sync'
const KEEP_ALIVE_ALARM = 'aether-cookie-sync-keepalive'

let port = null
let connected = false
let reconnectDelayMs = 1500
let reconnectTimer = null
let pushSeq = 1
const pendingPushes = new Map()

function normalizeDomain(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
}

function matchesDomains(cookieDomain, allowlist) {
  if (!allowlist || allowlist.length === 0) return true
  const host = normalizeDomain(cookieDomain)
  if (!host) return false
  return allowlist.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))
}

function serializeCookie(cookie) {
  return {
    domain: cookie.domain,
    hostOnly: Boolean(cookie.hostOnly),
    name: cookie.name,
    value: cookie.value,
    path: cookie.path || '/',
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly),
    session: Boolean(cookie.session),
    ...(typeof cookie.expirationDate === 'number' ? { expirationDate: cookie.expirationDate } : {}),
    sameSite: cookie.sameSite || 'unspecified'
  }
}

function scheduleReconnect() {
  if (reconnectTimer !== null) return
  const delay = reconnectDelayMs
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, 15000)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    ensureConnected()
  }, delay)
}

function ensureConnected() {
  if (port) return true
  try {
    const nextPort = chrome.runtime.connectNative(HOST_NAME)
    port = nextPort
    connected = false

    nextPort.onMessage.addListener((message) => {
      void handleNativeMessage(nextPort, message)
    })

    nextPort.onDisconnect.addListener(() => {
      if (port === nextPort) {
        port = null
        connected = false
      }
      for (const [id, entry] of pendingPushes.entries()) {
        pendingPushes.delete(id)
        entry.reject(new Error('与 Aether 的连接已断开'))
      }
      scheduleReconnect()
    })

    nextPort.postMessage({
      op: 'ext_hello',
      version: 1,
      extensionVersion: chrome.runtime.getManifest().version
    })
    return true
  } catch {
    port = null
    connected = false
    scheduleReconnect()
    return false
  }
}

async function handleNativeMessage(activePort, message) {
  if (!message || typeof message !== 'object') return

  if (message.op === 'host_welcome') {
    connected = true
    reconnectDelayMs = 1500
    return
  }

  if (message.op === 'ping') {
    connected = true
    try {
      activePort.postMessage({ op: 'pong', id: message.id })
    } catch {
      /* ignore */
    }
    return
  }

  if (message.op === 'push_ack' && typeof message.id === 'number') {
    const entry = pendingPushes.get(message.id)
    if (entry) {
      pendingPushes.delete(message.id)
      if (message.ok) entry.resolve(message)
      else entry.reject(new Error(message.error || '同步失败'))
    }
    return
  }

  if (message.op === 'get_cookies' && typeof message.id === 'number') {
    try {
      const allowlist = Array.isArray(message.domains)
        ? message.domains.map(normalizeDomain).filter(Boolean)
        : []
      const all = await chrome.cookies.getAll({})
      const nowSec = Math.floor(Date.now() / 1000)
      const matched = []
      let skippedExpired = 0
      let skippedFiltered = 0

      for (const cookie of all) {
        if (!matchesDomains(cookie.domain, allowlist)) {
          skippedFiltered += 1
          continue
        }
        if (!cookie.session && typeof cookie.expirationDate === 'number' && cookie.expirationDate <= nowSec) {
          skippedExpired += 1
          continue
        }
        matched.push(serializeCookie(cookie))
      }

      activePort.postMessage({
        op: 'res',
        id: message.id,
        ok: true,
        discovered: all.length,
        skippedExpired,
        skippedFiltered,
        cookies: matched
      })
    } catch (error) {
      activePort.postMessage({
        op: 'res',
        id: message.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }
}

async function pushDomainCookiesToAether(domain) {
  if (!ensureConnected() || !port) {
    throw new Error('未能连接到 Aether，请先启动 Aether 并确认已完成桥接注册')
  }
  const normalized = normalizeDomain(domain)
  const allowlist = normalized ? [normalized] : []
  const all = await chrome.cookies.getAll({})
  const nowSec = Math.floor(Date.now() / 1000)
  const cookies = []
  for (const cookie of all) {
    if (!matchesDomains(cookie.domain, allowlist)) continue
    if (!cookie.session && typeof cookie.expirationDate === 'number' && cookie.expirationDate <= nowSec) continue
    cookies.push(serializeCookie(cookie))
  }

  const id = pushSeq++
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingPushes.delete(id)
      reject(new Error('等待 Aether 响应超时，请确认 Aether 正在运行'))
    }, 10000)

    pendingPushes.set(id, {
      resolve: (val) => {
        clearTimeout(timer)
        resolve(val)
      },
      reject: (err) => {
        clearTimeout(timer)
        reject(err)
      }
    })

    try {
      port.postMessage({
        op: 'push_cookies',
        id,
        domains: allowlist,
        cookies
      })
    } catch (err) {
      clearTimeout(timer)
      pendingPushes.delete(id)
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false

  if (msg.type === 'status') {
    if (!port) ensureConnected()
    sendResponse({ connected, hasPort: Boolean(port) })
    return false
  }

  if (msg.type === 'reconnect') {
    if (port) {
      try {
        port.disconnect()
      } catch {
        /* ignore */
      }
      port = null
      connected = false
    }
    reconnectDelayMs = 1500
    const ok = ensureConnected()
    sendResponse({ ok, connected })
    return false
  }

  if (msg.type === 'push_domain') {
    void pushDomainCookiesToAether(msg.domain || '')
      .then((res) => sendResponse({ ok: true, result: res }))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    return true
  }

  return false
})

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: 0.5 })
  ensureConnected()
})

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: 0.5 })
  ensureConnected()
})

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEP_ALIVE_ALARM) {
    ensureConnected()
  }
})

chrome.alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: 0.5 })
ensureConnected()
