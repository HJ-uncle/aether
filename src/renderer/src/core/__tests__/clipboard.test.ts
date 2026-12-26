import { afterEach, expect, test, vi } from 'vitest'
import { readClipboardText } from '../clipboard'

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
  else Reflect.deleteProperty(globalThis, 'window')
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator)
  else Reflect.deleteProperty(globalThis, 'navigator')
})

function stubClipboardGlobals(options: {
  ipcReadText?: () => Promise<string>
  webReadText?: () => Promise<string>
}): void {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: options.ipcReadText ? { aether: { clipboard: { readText: options.ipcReadText } } } : {}
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { readText: options.webReadText ?? vi.fn(async () => 'web-text') } }
  })
}

test('优先通过受信任的主进程 IPC 读取剪贴板文本', async () => {
  const ipcReadText = vi.fn(async () => 'ipc-text')
  const webReadText = vi.fn(async () => 'web-text')
  stubClipboardGlobals({ ipcReadText, webReadText })

  await expect(readClipboardText()).resolves.toBe('ipc-text')
  expect(ipcReadText).toHaveBeenCalledTimes(1)
  expect(webReadText).not.toHaveBeenCalled()
})

test('开发主进程尚未注册 clipboard handler 时回退到 Web Clipboard API', async () => {
  const ipcReadText = vi.fn(async () => {
    throw new Error("No handler registered for 'clipboard:read-text'")
  })
  const webReadText = vi.fn(async () => 'web-fallback')
  stubClipboardGlobals({ ipcReadText, webReadText })

  await expect(readClipboardText()).resolves.toBe('web-fallback')
  expect(webReadText).toHaveBeenCalledTimes(1)
})

test('无 IPC 桥接的浏览器或单测环境直接调用 Web Clipboard API', async () => {
  const webReadText = vi.fn(async () => 'browser-text')
  stubClipboardGlobals({ webReadText })

  await expect(readClipboardText()).resolves.toBe('browser-text')
  expect(webReadText).toHaveBeenCalledTimes(1)
})

test('IPC 返回非缺失通道错误时不静默回退', async () => {
  const ipcReadText = vi.fn(async () => {
    throw new Error('读取剪贴板只能由 Aether 工作台主窗口发起')
  })
  const webReadText = vi.fn(async () => 'web-fallback')
  stubClipboardGlobals({ ipcReadText, webReadText })

  await expect(readClipboardText()).rejects.toThrow('读取剪贴板只能由 Aether 工作台主窗口发起')
  expect(webReadText).not.toHaveBeenCalled()
})
