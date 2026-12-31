import { registerCommands } from '@renderer/core/platform/commands'
import { t } from '@renderer/core/i18n'
import { openLocalBrowserDirectory, openLocalBrowserFile } from '@renderer/features/browser/browser-store'
export { registerTerminalMenuCommands } from '@renderer/features/terminal/terminal-menu'

export function registerBrowserLocalCommands(): () => void {
  return registerCommands([
    { id: 'aether.browser.localFile', title: t('cmd.browser.localFile'), titleKey: 'cmd.browser.localFile', category: t('cmd.category.browser'), categoryKey: 'cmd.category.browser', run: () => openLocalBrowserFile() },
    { id: 'aether.browser.localDirectory', title: t('cmd.browser.localDirectory'), titleKey: 'cmd.browser.localDirectory', category: t('cmd.category.browser'), categoryKey: 'cmd.category.browser', run: () => openLocalBrowserDirectory() }
  ])
}
