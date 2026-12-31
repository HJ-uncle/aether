import { tMain } from './i18n'
import { clipboard, dialog, ipcMain, Notification, type IpcMainInvokeEvent } from 'electron'
import { PLUGIN_HOST_IPC, type PluginHostIdentity } from '../shared/plugin-host'
import { assertTrustedRenderer } from './ipc-security'
import { engineHost } from './engine/host'

const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const dialogs = new Set<number>()
const notifications = new Map<string, number[]>()
function string(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(tMain('pluginHost.fieldInvalid', { label }))
  return value
}
function identity(input: unknown): PluginHostIdentity {
  if (!object(input) || typeof input.pluginId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(input.pluginId) || !Number.isInteger(input.revision) || Number(input.revision) < 1) throw new Error(tMain('pluginHost.invalidIdentity'))
  if (input.devSessionId !== undefined && (typeof input.devSessionId !== 'string' || !/^[a-f0-9-]{36}$/i.test(input.devSessionId))) throw new Error(tMain('pluginHost.invalidDevSession'))
  if (input.hash !== undefined && (typeof input.hash !== 'string' || input.hash.length > 100)) throw new Error(tMain('pluginHost.invalidRevision'))
  if (input.sessionId !== undefined && input.sessionId !== null && (typeof input.sessionId !== 'string' || input.sessionId.length > 256)) throw new Error(tMain('pluginHost.invalidSession'))
  return input as unknown as PluginHostIdentity
}

/** Permission is checked against the current engine revision in main, not against an iframe claim. */
async function authorize(event: IpcMainInvokeEvent, input: unknown, capability: string): Promise<{ plugin: PluginHostIdentity; current: () => void }> {
  const owner = assertTrustedRenderer(event, tMain('pluginHost.opName')), plugin = identity(input)
  const snapshot = engineHost.getSnapshot(), signal = engineHost.requestSignal
  if (snapshot.phase !== 'ready' || !snapshot.baseUrl) throw new Error(tMain('pluginHost.engineNotReady'))
  const base = plugin.devSessionId ? `/api/v1/plugins/dev/${plugin.devSessionId}` : `/api/v1/plugins/${plugin.pluginId}`
  const headers = await engineHost.prepareRequestHeaders(snapshot.baseUrl)
  const current = (): void => {
    assertTrustedRenderer(event, tMain('pluginHost.opName'))
    const active = engineHost.getSnapshot()
    if (owner.isDestroyed() || signal.aborted || engineHost.requestSignal !== signal || active.phase !== 'ready' || active.baseUrl !== snapshot.baseUrl || active.instanceId !== snapshot.instanceId) throw new Error(tMain('pluginHost.engineChanged'))
  }
  current()
  const response = await fetch(`${snapshot.baseUrl.replace(/\/+$/, '')}${base}/capabilities/invoke`, { method: 'POST', redirect: 'error', headers: { ...headers, 'Content-Type': 'application/json' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), body: JSON.stringify({ capability, method: 'host.authorize', args: {}, expectedRevision: plugin.revision,
      ...(plugin.devSessionId ? { hash: plugin.hash } : {}), ...(plugin.sessionId ? { sessionId: plugin.sessionId } : {}) }) })
  const body: unknown = await response.json()
  current()
  if (!response.ok || !object(body) || body.code !== 200 || !object(body.data) || !object(body.data.result) || body.data.result.authorized !== true) {
    const engineMessage = object(body) && typeof body.message === 'string' && body.message.trim() ? body.message.trim() : ''
    throw new Error(engineMessage || tMain('pluginHost.capabilityDenied'))
  }
  return { plugin, current }
}

export function registerPluginHost(): void {
  ipcMain.handle(PLUGIN_HOST_IPC.dialog, async (event, input: unknown, value: unknown) => {
    const owner = assertTrustedRenderer(event, tMain('pluginHost.dialogOp'))
    if (!object(value)) throw new Error(tMain('pluginHost.invalidDialog'))
    const title = string(value.title, 120, tMain('pluginHost.labelTitle')), message = string(value.message, 10_000, tMain('pluginHost.labelMessage'))
    const kind = value.kind ?? 'info'
    if (!['info', 'warning', 'error', 'question'].includes(String(kind))) throw new Error(tMain('pluginHost.invalidDialogKind'))
    const buttons = value.buttons ?? [tMain('pluginHost.defaultOk')]
    if (!Array.isArray(buttons) || buttons.length < 1 || buttons.length > 4) throw new Error(tMain('pluginHost.buttonCount'))
    const labels = buttons.map(item => string(item, 40, tMain('pluginHost.labelButton')))
    if (dialogs.has(owner.id)) throw new Error(tMain('pluginHost.dialogBusy'))
    dialogs.add(owner.id)
    try {
      const { plugin, current } = await authorize(event, input, 'ui.dialogs')
      const result = await dialog.showMessageBox(owner, { type: kind as 'info' | 'warning' | 'error' | 'question', title: `${plugin.pluginId} · ${title}`, message,
        buttons: labels, defaultId: 0, cancelId: labels.length - 1, noLink: true })
      current()
      return { response: result.response, canceled: labels.length > 1 && result.response === labels.length - 1 }
    } finally { dialogs.delete(owner.id) }
  })
  ipcMain.handle(PLUGIN_HOST_IPC.notify, async (event, input: unknown, value: unknown) => {
    assertTrustedRenderer(event, tMain('pluginHost.notifyOp'))
    if (!object(value)) throw new Error(tMain('pluginHost.invalidNotify'))
    const title = string(value.title, 120, tMain('pluginHost.labelTitle')), body = string(value.body, 2000, tMain('pluginHost.labelBody'))
    const { plugin, current } = await authorize(event, input, 'ui.notifications')
    const now = Date.now(), key = `${event.sender.id}:${plugin.pluginId}`
    for (const [id, values] of notifications) if (!values.some(time => time > now - 60_000)) notifications.delete(id)
    const times = (notifications.get(key) ?? []).filter(time => time > now - 60_000)
    if (times.length >= 5) throw new Error(tMain('pluginHost.notifyRateLimit'))
    if (!Notification.isSupported()) return { shown: false }
    current(); times.push(now); notifications.set(key, times)
    const notification = new Notification({ title: `${plugin.pluginId} · ${title}`, body })
    notification.on('click', () => { try { const owner = assertTrustedRenderer(event, tMain('pluginHost.openNotifyOp')); owner.show(); owner.focus() } catch { /* The owning window may already have closed. */ } })
    notification.show()
    return { shown: true }
  })
  ipcMain.handle(PLUGIN_HOST_IPC.clipboard, async (event, input: unknown, value: unknown) => {
    assertTrustedRenderer(event, tMain('pluginHost.clipboardOp'))
    if (!object(value) || !['read', 'write'].includes(String(value.action))) throw new Error(tMain('pluginHost.invalidClipboard'))
    if (value.action === 'write' && typeof value.text !== 'string') throw new Error(tMain('pluginHost.invalidClipboardText'))
    const { current } = await authorize(event, input, 'ui.clipboard'); current()
    if (value.action === 'write') { clipboard.writeText(value.text as string); return { written: true } }
    const text = clipboard.readText()
    return { text }
  })
}
