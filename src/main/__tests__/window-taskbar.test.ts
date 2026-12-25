import type { BrowserWindow } from 'electron'
import { execFile } from 'node:child_process'
import { expect, it, vi } from 'vitest'
import { updateTaskbarCompletionBadge } from '../window-taskbar'

vi.mock('electron', () => ({
  screen: { getPrimaryDisplay: () => ({ scaleFactor: 1.5 }) },
  nativeImage: { createFromBuffer: (png: Buffer) => png }
}))
vi.mock('node:child_process', () => ({ execFile: vi.fn() }))

it.runIf(process.platform === 'win32')('updates the native unread badge without spawning a helper or delaying the clear', () => {
  const setOverlayIcon = vi.fn()
  const win = { isDestroyed: () => false, setOverlayIcon, getNativeWindowHandle: () => Buffer.alloc(8) } as unknown as BrowserWindow
  updateTaskbarCompletionBadge(win, 1, 'light')
  updateTaskbarCompletionBadge(win, 1, 'dark')
  updateTaskbarCompletionBadge(win, 100, 'dark')
  updateTaskbarCompletionBadge(win, 0, 'light')
  expect(execFile).not.toHaveBeenCalled()
  expect(setOverlayIcon.mock.calls.map(call => call[1])).toEqual([
    '1 个已完成会话待查看', '1 个已完成会话待查看', '99+ 个已完成会话待查看', ''
  ])
  const [light, dark, capped] = setOverlayIcon.mock.calls.map(call => call[0] as Buffer)
  expect(light.readUInt32BE(16)).toBeGreaterThanOrEqual(24)
  expect(light.equals(dark)).toBe(false)
  expect(dark.equals(capped)).toBe(false)
  expect(setOverlayIcon).toHaveBeenLastCalledWith(null, '')
  updateTaskbarCompletionBadge({ ...win, isDestroyed: () => true } as BrowserWindow, 5, 'dark')
  expect(setOverlayIcon).toHaveBeenCalledTimes(4)
})

it.runIf(process.platform === 'win32')('logs and rethrows Windows overlay icon failures for both set and clear', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const failure = new Error('overlay failed')
  const setOverlayIcon = vi.fn(() => { throw failure })
  const win = { isDestroyed: () => false, setOverlayIcon, getNativeWindowHandle: () => Buffer.alloc(8) } as unknown as BrowserWindow
  expect(() => updateTaskbarCompletionBadge(win, 0, 'dark')).toThrow(failure)
  expect(() => updateTaskbarCompletionBadge(win, 1, 'light')).toThrow(failure)
  expect(warn).toHaveBeenCalledTimes(2)
  expect(warn).toHaveBeenNthCalledWith(1, '[taskbar] Failed to update Windows overlay icon', { action: 'clear', count: 0, appearance: 'dark', error: failure })
  expect(warn).toHaveBeenNthCalledWith(2, '[taskbar] Failed to update Windows overlay icon', { action: 'set', count: 1, appearance: 'light', error: failure })
  warn.mockRestore()
})

