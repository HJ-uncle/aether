import { t } from '@renderer/core/i18n'
import { registerCommands } from '@renderer/core/platform/commands'
import { registerKeybindings } from '@renderer/core/platform/keybindings'
import { registerSettings } from '../settings/settings-registry'
import { openAppSettings } from '../settings/app-settings-navigation'
import { browserAction, createBrowserTab, disposeBrowser, initializeBrowser, openBrowser } from './browser-store'

export { openBrowser } from './browser-store'
export { registerBrowserMenuCommands } from './browser-menu'

export function registerBrowserContribution(): () => void {
  const commands = registerCommands([
    {
      id: 'aether.browser.open',
      title: t('browser.commands.open'),
      titleKey: 'browser.commands.open',
      category: t('browser.common.category'),
      categoryKey: 'browser.common.category',
      run: () => openBrowser()
    },
    {
      id: 'aether.browser.openToSide',
      title: t('browser.commands.openToSide'),
      titleKey: 'browser.commands.openToSide',
      category: t('browser.common.category'),
      categoryKey: 'browser.common.category',
      run: async () => {
        await openBrowser()
      }
    },
    {
      id: 'aether.browser.settings',
      title: t('browser.commands.settings'),
      titleKey: 'browser.commands.settings',
      category: t('browser.common.category'),
      categoryKey: 'browser.common.category',
      run: () => openAppSettings('browser')
    },
    {
      id: 'aether.browser.newTab',
      title: t('browser.commands.newTab'),
      titleKey: 'browser.commands.newTab',
      category: t('browser.common.category'),
      categoryKey: 'browser.common.category',
      run: () => {
        browserAction(() => createBrowserTab())
      }
    }
  ])
  const keys = registerKeybindings([{ key: 'ctrl+alt+b', command: 'aether.browser.openToSide' }])
  const settings = registerSettings([
    {
      key: 'browser.homeUrl',
      get label() { return t('browser.settings.registry.homeUrl.label') },
      labelKey: 'browser.settings.registry.homeUrl.label',
      get description() { return t('browser.settings.registry.homeUrl.description') },
      descriptionKey: 'browser.settings.registry.homeUrl.description',
      section: 'browser',
      get category() { return t('browser.settings.registry.category') },
      categoryKey: 'browser.settings.registry.category',
      scope: 'user',
      keywords: ['browser', '网页', '网址', 'localhost', '浏览器']
    },
    {
      key: 'browser.zoomFactor',
      get label() { return t('browser.settings.registry.zoomFactor.label') },
      labelKey: 'browser.settings.registry.zoomFactor.label',
      get description() { return t('browser.settings.registry.zoomFactor.description') },
      descriptionKey: 'browser.settings.registry.zoomFactor.description',
      section: 'browser',
      get category() { return t('browser.settings.registry.category') },
      categoryKey: 'browser.settings.registry.category',
      scope: 'user',
      keywords: ['browser', 'zoom', '网页', '缩放']
    },
    {
      key: 'browser.defaultViewport',
      get label() { return t('browser.settings.registry.defaultViewport.label') },
      labelKey: 'browser.settings.registry.defaultViewport.label',
      get description() { return t('browser.settings.registry.defaultViewport.description') },
      descriptionKey: 'browser.settings.registry.defaultViewport.description',
      section: 'browser',
      get category() { return t('browser.settings.registry.category') },
      categoryKey: 'browser.settings.registry.category',
      scope: 'user',
      keywords: ['browser', 'viewport', '手机', '桌面', '响应式']
    },
    {
      key: 'browser.persistSession',
      get label() { return t('browser.settings.registry.persistSession.label') },
      labelKey: 'browser.settings.registry.persistSession.label',
      get description() { return t('browser.settings.registry.persistSession.description') },
      descriptionKey: 'browser.settings.registry.persistSession.description',
      section: 'browser',
      get category() { return t('browser.settings.registry.category') },
      categoryKey: 'browser.settings.registry.category',
      scope: 'user',
      keywords: ['cookie', '登录', '会话', '缓存']
    },
    {
      key: 'browser.aiEnabled',
      get label() { return t('browser.settings.registry.aiEnabled.label') },
      labelKey: 'browser.settings.registry.aiEnabled.label',
      get description() { return t('browser.settings.registry.aiEnabled.description') },
      descriptionKey: 'browser.settings.registry.aiEnabled.description',
      section: 'browser',
      get category() { return t('browser.settings.registry.category') },
      categoryKey: 'browser.settings.registry.category',
      scope: 'user',
      keywords: ['ai', '测试', 'browser', '浏览器']
    },
    {
      key: 'browser.connectionMode',
      get label() { return t('browser.settings.registry.connectionMode.label') },
      labelKey: 'browser.settings.registry.connectionMode.label',
      get description() { return t('browser.settings.registry.connectionMode.description') },
      descriptionKey: 'browser.settings.registry.connectionMode.description',
      section: 'browser',
      get category() { return t('browser.settings.registry.category') },
      categoryKey: 'browser.settings.registry.category',
      scope: 'user',
      keywords: ['chrome', 'edge', 'cdp', '外部浏览器', '登录态', '连接模式', 'persistent-profile', 'external']
    },
    {
      key: 'browser.externalChannel',
      get label() { return t('browser.settings.registry.externalChannel.label') },
      labelKey: 'browser.settings.registry.externalChannel.label',
      get description() { return t('browser.settings.registry.externalChannel.description') },
      descriptionKey: 'browser.settings.registry.externalChannel.description',
      section: 'browser',
      get category() { return t('browser.settings.registry.category') },
      categoryKey: 'browser.settings.registry.category',
      scope: 'user',
      keywords: ['chrome', 'edge', 'msedge', '浏览器通道', '外部浏览器']
    },
    {
      key: 'browser.cdpUrl',
      get label() { return t('browser.settings.registry.cdpUrl.label') },
      labelKey: 'browser.settings.registry.cdpUrl.label',
      get description() { return t('browser.settings.registry.cdpUrl.description') },
      descriptionKey: 'browser.settings.registry.cdpUrl.description',
      section: 'browser',
      get category() { return t('browser.settings.registry.category') },
      categoryKey: 'browser.settings.registry.category',
      scope: 'user',
      keywords: ['cdp', '9222', '127.0.0.1', 'chrome 136', '远程调试', '启动命令']
    },
    {
      key: 'browser.externalAutoAttachExistingTabs',
      get label() { return t('browser.settings.registry.externalAutoAttachExistingTabs.label') },
      labelKey: 'browser.settings.registry.externalAutoAttachExistingTabs.label',
      get description() { return t('browser.settings.registry.externalAutoAttachExistingTabs.description') },
      descriptionKey: 'browser.settings.registry.externalAutoAttachExistingTabs.description',
      section: 'browser',
      get category() { return t('browser.settings.registry.category') },
      categoryKey: 'browser.settings.registry.category',
      scope: 'user',
      keywords: ['标签', '隐私', '接管', '已有标签', '外部浏览器']
    }
  ])
  void initializeBrowser()
  return () => {
    commands()
    keys()
    settings()
    disposeBrowser()
  }
}
