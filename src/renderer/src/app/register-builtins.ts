/**
 * Register engine actions and application navigation.
 * The workspace surface owns its session and panel navigation.
 */
import { registerCommands } from '@renderer/core/platform/commands'
import { registerKeybindings } from '@renderer/core/platform/keybindings'
import { restartEngine, startEngine, stopEngine } from '@renderer/core/engine/client'
import { openAppSettings } from '../features/settings/app-settings-navigation'
import { requestSessionTerminal } from '../features/terminal/terminal-navigation'
import { registerBrowserContribution, registerBrowserMenuCommands } from '../features/browser'
import { registerWorkspaceMenuCommands } from '@renderer/features/workspace/workspace-menu'
import { registerBrowserLocalCommands, registerTerminalMenuCommands } from './menu-contributions'
import { registerGitMenuCommands } from '@renderer/features/git/git-menu'
import { registerHelpCommands } from '@renderer/features/help/help-menu'
import { getEngineStorageKey } from '@renderer/core/engine/source'
import { toast } from '@renderer/core/toast'
import { getSessionState } from '@renderer/features/sessions/state'
import { requestSessionExportDialog, requestSessionImportDialog } from '@renderer/features/sessions/session-portability'
import { requestPeerMeshDrawer } from '@renderer/features/mesh/peer-mesh-client'
import { t } from '@renderer/core/i18n'

export function registerContributions(): () => void {
  const disposeBrowser = registerBrowserContribution()
  const disposeWorkspace = registerWorkspaceMenuCommands()
  const disposeBrowserMenu = registerBrowserMenuCommands()
  const disposeLocal = registerBrowserLocalCommands()
  const disposeTerminal = registerTerminalMenuCommands()
  const disposeGit = registerGitMenuCommands()
  const disposeHelp = registerHelpCommands()
  const disposeCommands = registerCommands([
    { id: 'aether.engine.start', title: t('cmd.engine.start'), titleKey: 'cmd.engine.start', category: t('cmd.category.engine'), categoryKey: 'cmd.category.engine', when: '!engineBusy',
      run: () => startEngine().then(() => undefined) },
    { id: 'aether.engine.stop', title: t('cmd.engine.stop'), titleKey: 'cmd.engine.stop', category: t('cmd.category.engine'), categoryKey: 'cmd.category.engine', when: 'engineReady',
      run: () => stopEngine().then(() => undefined) },
    { id: 'aether.engine.restart', title: t('cmd.engine.restart'), titleKey: 'cmd.engine.restart', category: t('cmd.category.engine'), categoryKey: 'cmd.category.engine', when: '!engineBusy',
      run: () => restartEngine().then(() => undefined) },
    { id: 'aether.session.importBundle', title: t('cmd.session.importBundle'), titleKey: 'cmd.session.importBundle', category: t('cmd.category.session'), categoryKey: 'cmd.category.session', when: 'engineReady',
      run: () => { requestSessionImportDialog() } },
    { id: 'aether.mesh.open', title: t('cmd.session.meshOpen'), titleKey: 'cmd.session.meshOpen', category: t('cmd.category.session'), categoryKey: 'cmd.category.session', when: 'engineReady',
      run: () => { requestPeerMeshDrawer() } },
    { id: 'aether.session.exportBundle', title: t('cmd.session.exportBundle'), titleKey: 'cmd.session.exportBundle', category: t('cmd.category.session'), categoryKey: 'cmd.category.session', when: 'engineReady',
      run: () => {
        const activeId = getSessionState(getEngineStorageKey()).activeTaskId
        if (!activeId) {
          toast.info(t('cmd.session.noActiveToExport'))
          return
        }
        requestSessionExportDialog(activeId)
      } },
    { id: 'aether.terminal.newLocal', title: t('cmd.terminal.newLocal'), titleKey: 'cmd.terminal.newLocal', category: t('cmd.category.terminal'), categoryKey: 'cmd.category.terminal', run: () => requestSessionTerminal('new') },
    { id: 'aether.panel.terminal', title: t('cmd.terminal.togglePanel'), titleKey: 'cmd.terminal.togglePanel', category: t('cmd.category.view'), categoryKey: 'cmd.category.view', run: () => requestSessionTerminal('toggle') },
    { id: 'aether.view.models', title: t('cmd.view.models'), titleKey: 'cmd.view.models', category: t('cmd.category.view'), categoryKey: 'cmd.category.view', run: () => openAppSettings('models') },
    { id: 'aether.view.security', title: t('cmd.view.security'), titleKey: 'cmd.view.security', category: t('cmd.category.view'), categoryKey: 'cmd.category.view', run: () => openAppSettings('security') },
    { id: 'aether.view.appSettings', title: t('cmd.view.appSettings'), titleKey: 'cmd.view.appSettings', category: t('cmd.category.view'), categoryKey: 'cmd.category.view', run: () => openAppSettings() },
    { id: 'aether.view.codegraph', title: t('cmd.view.codegraph'), titleKey: 'cmd.view.codegraph', category: t('cmd.category.view'), categoryKey: 'cmd.category.view', run: () => openAppSettings('codegraph') },
    { id: 'aether.preferences.openKeybindings', title: t('cmd.preferences.keybindings'), titleKey: 'cmd.preferences.keybindings', category: t('cmd.category.preferences'), categoryKey: 'cmd.category.preferences',
      run: () => openAppSettings('keybindings') },
    { id: 'aether.services.activity', title: t('cmd.services.activity'), titleKey: 'cmd.services.activity', category: t('cmd.category.view'), categoryKey: 'cmd.category.view',
      run: () => { window.dispatchEvent(new CustomEvent('aether:open-service-tray', { detail: { variant: 'activity' } })) } },
    { id: 'aether.services.history', title: t('cmd.services.history'), titleKey: 'cmd.services.history', category: t('cmd.category.view'), categoryKey: 'cmd.category.view',
      run: () => { window.dispatchEvent(new CustomEvent('aether:open-service-tray', { detail: { variant: 'history' } })) } }
  ])
  const disposeKeybindings = registerKeybindings([
    { key: 'ctrl+shift+m', command: 'aether.view.models' },
    { key: 'ctrl+,', command: 'aether.view.appSettings' },
    { key: 'ctrl+`', command: 'aether.panel.terminal' }
  ])
  return () => {
    disposeKeybindings()
    disposeCommands()
    disposeHelp()
    disposeGit()
    disposeTerminal()
    disposeLocal()
    disposeBrowserMenu()
    disposeWorkspace()
    disposeBrowser()
  }
}
