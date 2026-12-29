import { registerCommands } from '@renderer/core/platform/commands'
import { openLocalBrowserDirectory, openLocalBrowserFile } from '@renderer/features/browser/browser-store'
export { registerTerminalMenuCommands } from '@renderer/features/terminal/terminal-menu'

export function registerBrowserLocalCommands(): () => void {
  return registerCommands([
    { id: 'aether.browser.localFile', title: '在浏览器中打开本机文件', titleKey: 'cmd.browser.localFile', category: '浏览器', categoryKey: 'cmd.category.browser', run: () => openLocalBrowserFile() },
    { id: 'aether.browser.localDirectory', title: '在浏览器中打开本机目录', titleKey: 'cmd.browser.localDirectory', category: '浏览器', categoryKey: 'cmd.category.browser', run: () => openLocalBrowserDirectory() }
  ])
}
