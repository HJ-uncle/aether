import { registerCommands } from '@renderer/core/platform/commands'
import { toast } from '@renderer/core/toast'
import { copyDiagnostics, openAboutDialog, openDiagnosticsDialog } from './help-store'
import { t } from '@renderer/core/i18n'

export { HelpDialogs } from './HelpDialogs'
export const HELP_COMMANDS = {
  docs: 'aether.help.docs',
  github: 'aether.help.github',
  releases: 'aether.help.releases',
  feedback: 'aether.help.feedback',
  diagnostics: 'aether.help.diagnostics',
  about: 'aether.help.about',
  copyDiagnostics: 'aether.help.copyDiagnostics',
  openLogs: 'aether.help.openLogs',
  quit: 'aether.app.quit',
  minimize: 'aether.window.minimize',
  maximize: 'aether.window.maximize',
  close: 'aether.window.close'
} as const

function visibleError(error: unknown, fallback: string): void {
  toast.error(error instanceof Error ? error.message : fallback)
}

const repository = 'https://github.com/HJ-uncle/aether'

async function openProjectPage(path: '' | '/releases' | '/issues'): Promise<void> {
  try { await window.aether.browser.openInSystemBrowser(repository + path) }
  catch { toast.error(t(path ? 'help.cmd.linkFailed' : 'help.cmd.githubUnavailable')) }
}

export function registerHelpCommands(): () => void {
  return registerCommands([
    { id: HELP_COMMANDS.docs, title: '打开 Aether 文档', titleKey: 'help.cmd.docs', category: '帮助', categoryKey: 'cmd.category.help',
      run: async () => {
        try { await window.aether.application.openHelp('docs'); toast.info(t('help.cmd.docsOpened')) }
        catch (error) { visibleError(error, t('help.cmd.docsUnavailable')) }
      } },
    { id: HELP_COMMANDS.github, title: '打开 GitHub 仓库', titleKey: 'help.cmd.github', category: '帮助', categoryKey: 'cmd.category.help',
      run: () => openProjectPage('') },
    { id: HELP_COMMANDS.releases, title: '更新日志', titleKey: 'help.cmd.releases', category: '帮助', categoryKey: 'cmd.category.help',
      run: () => openProjectPage('/releases') },
    { id: HELP_COMMANDS.feedback, title: '反馈问题', titleKey: 'help.cmd.feedback', category: '帮助', categoryKey: 'cmd.category.help',
      run: () => openProjectPage('/issues') },
    { id: HELP_COMMANDS.about, title: '关于 Aether', titleKey: 'help.cmd.about', category: '帮助', categoryKey: 'cmd.category.help',
      run: openAboutDialog },
    { id: HELP_COMMANDS.diagnostics, title: '查看诊断信息', titleKey: 'help.cmd.diagnostics', category: '帮助', categoryKey: 'cmd.category.help',
      run: openDiagnosticsDialog },
    { id: HELP_COMMANDS.copyDiagnostics, title: '复制诊断摘要', titleKey: 'help.cmd.copyDiagnostics', category: '帮助', categoryKey: 'cmd.category.help',
      run: () => copyDiagnostics().then(() => toast.success(t('help.cmd.diagnosticsCopied')), error => visibleError(error, t('help.cmd.diagnosticsCopyFailed'))) },
    { id: HELP_COMMANDS.openLogs, title: '打开日志目录', titleKey: 'help.cmd.openLogs', category: '帮助', categoryKey: 'cmd.category.help',
      run: () => window.aether.application.openDiagnostics()
        .then(opened => { if (!opened) toast.error(t('help.cmd.logsUnavailable')) })
        .catch(error => visibleError(error, t('help.cmd.openLogsFailed'))) },
    { id: HELP_COMMANDS.quit, title: '退出 Aether', titleKey: 'help.cmd.quit', category: '应用', categoryKey: 'cmd.category.app',
      run: () => window.aether.application.quit().catch(error => visibleError(error, t('help.cmd.quitFailed'))) },
    { id: HELP_COMMANDS.minimize, title: '最小化窗口', titleKey: 'help.cmd.minimize', category: '窗口', categoryKey: 'cmd.category.window',
      run: () => window.aether.window.minimize().catch(error => visibleError(error, t('help.cmd.minimizeFailed'))) },
    { id: HELP_COMMANDS.maximize, title: '最大化 / 还原窗口', titleKey: 'help.cmd.maximize', category: '窗口', categoryKey: 'cmd.category.window',
      run: () => window.aether.window.toggleMaximize().catch(error => visibleError(error, t('help.cmd.maximizeFailed'))) },
    { id: HELP_COMMANDS.close, title: '关闭窗口', titleKey: 'help.cmd.close', category: '窗口', categoryKey: 'cmd.category.window',
      run: () => window.aether.window.close().catch(error => visibleError(error, t('help.cmd.closeFailed'))) }
  ])
}
