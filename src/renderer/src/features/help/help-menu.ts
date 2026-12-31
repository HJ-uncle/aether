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
    { id: HELP_COMMANDS.docs, title: t('help.cmd.docs'), titleKey: 'help.cmd.docs', category: t('cmd.category.help'), categoryKey: 'cmd.category.help',
      run: async () => {
        try { await window.aether.application.openHelp('docs'); toast.info(t('help.cmd.docsOpened')) }
        catch (error) { visibleError(error, t('help.cmd.docsUnavailable')) }
      } },
    { id: HELP_COMMANDS.github, title: t('help.cmd.github'), titleKey: 'help.cmd.github', category: t('cmd.category.help'), categoryKey: 'cmd.category.help',
      run: () => openProjectPage('') },
    { id: HELP_COMMANDS.releases, title: t('help.cmd.releases'), titleKey: 'help.cmd.releases', category: t('cmd.category.help'), categoryKey: 'cmd.category.help',
      run: () => openProjectPage('/releases') },
    { id: HELP_COMMANDS.feedback, title: t('help.cmd.feedback'), titleKey: 'help.cmd.feedback', category: t('cmd.category.help'), categoryKey: 'cmd.category.help',
      run: () => openProjectPage('/issues') },
    { id: HELP_COMMANDS.about, title: t('help.cmd.about'), titleKey: 'help.cmd.about', category: t('cmd.category.help'), categoryKey: 'cmd.category.help',
      run: openAboutDialog },
    { id: HELP_COMMANDS.diagnostics, title: t('help.cmd.diagnostics'), titleKey: 'help.cmd.diagnostics', category: t('cmd.category.help'), categoryKey: 'cmd.category.help',
      run: openDiagnosticsDialog },
    { id: HELP_COMMANDS.copyDiagnostics, title: t('help.cmd.copyDiagnostics'), titleKey: 'help.cmd.copyDiagnostics', category: t('cmd.category.help'), categoryKey: 'cmd.category.help',
      run: () => copyDiagnostics().then(() => toast.success(t('help.cmd.diagnosticsCopied')), error => visibleError(error, t('help.cmd.diagnosticsCopyFailed'))) },
    { id: HELP_COMMANDS.openLogs, title: t('help.cmd.openLogs'), titleKey: 'help.cmd.openLogs', category: t('cmd.category.help'), categoryKey: 'cmd.category.help',
      run: () => window.aether.application.openDiagnostics()
        .then(opened => { if (!opened) toast.error(t('help.cmd.logsUnavailable')) })
        .catch(error => visibleError(error, t('help.cmd.openLogsFailed'))) },
    { id: HELP_COMMANDS.quit, title: t('help.cmd.quit'), titleKey: 'help.cmd.quit', category: t('cmd.category.app'), categoryKey: 'cmd.category.app',
      run: () => window.aether.application.quit().catch(error => visibleError(error, t('help.cmd.quitFailed'))) },
    { id: HELP_COMMANDS.minimize, title: t('help.cmd.minimize'), titleKey: 'help.cmd.minimize', category: t('cmd.category.window'), categoryKey: 'cmd.category.window',
      run: () => window.aether.window.minimize().catch(error => visibleError(error, t('help.cmd.minimizeFailed'))) },
    { id: HELP_COMMANDS.maximize, title: t('help.cmd.maximize'), titleKey: 'help.cmd.maximize', category: t('cmd.category.window'), categoryKey: 'cmd.category.window',
      run: () => window.aether.window.toggleMaximize().catch(error => visibleError(error, t('help.cmd.maximizeFailed'))) },
    { id: HELP_COMMANDS.close, title: t('help.cmd.close'), titleKey: 'help.cmd.close', category: t('cmd.category.window'), categoryKey: 'cmd.category.window',
      run: () => window.aether.window.close().catch(error => visibleError(error, t('help.cmd.closeFailed'))) }
  ])
}
