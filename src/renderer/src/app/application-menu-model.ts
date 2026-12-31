import { executeCommand, getCommand, isCommandEnabled } from '@renderer/core/platform/commands'
import { getKeybindingHint } from '@renderer/core/platform/keybindings'
import { openAppSettings } from '@renderer/features/settings/app-settings-navigation'
import { getVisibleTerminalMenuSessions, selectVisibleTerminalMenuSession } from '@renderer/features/terminal/terminal-menu'
import { WORKSPACE_MENU_TITLES } from '@renderer/features/workspace/workspace-menu-contract'
import type { ContextMenuItem } from '@renderer/ui/ContextMenu'
import type { AppSettings } from '@shared/ipc'
import type { Appearance } from '@shared/ipc'
import type { AppContextValue } from '@renderer/core/app-context'
import type { ApplicationMenuState } from './application-menu-state'
import { t } from '@renderer/core/i18n'

export type MenuItem = ContextMenuItem & { command?: string }
export type ApplicationMenuId = 'file' | 'task' | 'edit' | 'view' | 'terminal' | 'git' | 'tools' | 'settings' | 'window' | 'help' | 'plugins'
export interface Menu { id?: ApplicationMenuId | (string & {}); label: string; items: MenuItem[] }
export interface ApplicationMenuModelInput {
  application: ApplicationMenuState | null
  settings: AppSettings
  updateSettings: AppContextValue['updateSettings']
  engine: AppContextValue['engine']
  extensionItems: ContextMenuItem[]
}

export function command(id: string, label?: string, separatorBefore = false): MenuItem {
  const title = label ?? getCommand(id)?.title ?? WORKSPACE_MENU_TITLES[id]
  return { id, label: title ?? t('menu.featureNotReady'), disabled: !title || !isCommandEnabled(id), command: id,
    separatorBefore, hint: getKeybindingHint(id),
    onSelect: () => void executeCommand(id) }
}
export const group = (id: string, label: string, children: MenuItem[], separatorBefore = false): MenuItem => ({ id, label, children, separatorBefore, onSelect: () => {} })
const setting = (id: string, label: string, separatorBefore = false): MenuItem => ({ id: `setting:${id}`, label, separatorBefore, onSelect: () => openAppSettings(id) })
const external = (id: string, label: string, disabled: boolean, onSelect: () => void, separatorBefore = false, danger = false): MenuItem => ({ id, label, disabled, onSelect, separatorBefore, danger })

/** The same menu definition backs the DOM title bar and the native macOS menu. */
export function buildApplicationMenu({ application, settings, updateSettings, engine, extensionItems }: ApplicationMenuModelInput): Menu[] {
  const task = application?.task ?? null
  const taskItems: MenuItem[] = [
    external('my-work', t('menu.task.myWork'), !application, () => application!.onPage('home')),
    external('archived-task', t('menu.task.archived'), !application, () => application!.onShowArchivedTasks()),
    ...(task ? [
      external('conversation-selection', application!.conversationSelected ? t('menu.task.exitSelectConversation') : t('menu.task.selectConversation'), application?.page !== 'home', () => application!.onSelectConversation(), true),
      ...application!.taskActions
    ] : [external('no-active-task', t('menu.task.noActiveTask'), true, () => {})]),
    external('projects', t('menu.task.projects'), !application, () => application!.onPage('projects'), true),
    ...(application?.project ? [
      external('project-new', t('menu.task.newProjectTask'), application.project.archived, () => { void application!.onNewProjectTask(application.project!.path) }),
      external('project-pin', application.project.pinned ? t('menu.task.unpinProject') : t('menu.task.pinProject'), false, () => { void application!.onProjectPreference({ pinned: !application!.project!.pinned }) }),
      external('project-archive', application.project.archived ? t('menu.task.restoreProject') : t('menu.task.archiveProject'), false, () => { void application!.onProjectPreference({ archived: !application!.project!.archived }) })
    ] : [])
  ]
  const menus: Menu[] = [
    { id: 'file', label: t('menu.file'), items: [
      command('aether.work.new', t('menu.file.newTask')),
      group('open-task', t('menu.file.openTask'), [
        ...(application?.tasks ?? []).slice().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 12).map(item => external(`task:${item.id}`, item.title, false, () => application!.onOpenTask(item.id))),
        ...(!application?.tasks.length ? [external('no-task', t('menu.file.noTasks'), true, () => {})] : []),
        command('aether.task.openLink', t('menu.file.openLink'), true)
      ]),
      group('file-workspace', t('menu.file.workspaceTabs'), [command('aether.workspace.openLocal', t('menu.file.openLocalPreview')), command('aether.workspace.home', t('menu.file.newHomeTab')), command('aether.workspace.closeTab', t('menu.file.closeTab'))], true),
      command('aether.session.importBundle', t('menu.file.importSession'), true),
      ...(task ? [command('aether.task.export', t('menu.file.exportTaskJson'))] : []),
      command('aether.app.quit', t('menu.file.quit'), true)
    ] },
    { id: 'task', label: t('menu.task'), items: taskItems }
  ]
  if (task && application?.workspace) menus.push({ id: 'edit', label: t('menu.edit'), items: [
    group('find', t('menu.edit.find'), [command('aether.workspace.editor.find'), command('aether.workspace.editor.findPrevious'), command('aether.workspace.editor.findNext'), command('aether.workspace.search', undefined, true), command('aether.workspace.replace')]),
    group('select', t('menu.edit.select'), [command('aether.workspace.editor.expandSelection'), command('aether.workspace.editor.shrinkSelection')]),
    group('goto', t('menu.edit.goto'), [command('aether.workspace.editor.goToLine'), command('aether.workspace.editor.matchBracket'), command('aether.workspace.editor.symbols')])
  ] })
  menus.push({ id: 'view', label: t('menu.view'), items: [
    command('aether.commandPalette.toggle', t('menu.view.commandPalette')),
    external('navigation', t('menu.view.toggleNav'), !application, () => application!.onToggleNavigation()),
    command('aether.workspace.toggle', t('menu.view.toggleWorkspace')),
    group('workspace', t('menu.view.workspace'), [command('aether.workspace.conversation', t('menu.view.conversation')), command('aether.workspace.home', t('menu.view.home')), command('aether.workspace.files', t('menu.view.files')), command('aether.workspace.canvas', t('menu.view.canvas')), command('aether.workspace.sources', t('menu.view.sources')), command('aether.workspace.deliverables', t('menu.view.deliverables')), command('aether.workspace.changes', t('menu.view.changes')), command('aether.workspace.subagents', t('menu.view.subagents'))], true),
    group('preview', t('menu.view.preview'), [command('aether.workspace.preview.refresh'), command('aether.workspace.editor.wordWrap', undefined, true), command('aether.workspace.editor.fold'), command('aether.workspace.editor.unfold'), command('aether.workspace.preview.toggleMarkdown'), command('aether.workspace.editor.zoomIn', undefined, true), command('aether.workspace.editor.zoomOut'), command('aether.workspace.editor.resetZoom')], true),
    group('browser', t('menu.view.browser'), [command('aether.browser.open'), command('aether.browser.newTab'), command('aether.browser.focusAddress', undefined, true), command('aether.browser.back'), command('aether.browser.forward'), command('aether.browser.reload'), command('aether.browser.stop'), command('aether.browser.copyAddress', undefined, true), group('browser-viewport', t('menu.view.browserViewport'), [command('aether.browser.viewportFit'), command('aether.browser.viewportDesktop'), command('aether.browser.viewportPhone')], true), group('browser-zoom', t('menu.view.browserZoom'), [command('aether.browser.zoomIn'), command('aether.browser.zoomOut'), command('aether.browser.resetZoom')]), command('aether.browser.localFile', t('menu.view.browserLocalFile'), true), command('aether.browser.localDirectory', t('menu.view.browserLocalDir')), setting('browser', t('menu.view.browserSettings'), true)], true),
    command('aether.services.activity', t('menu.view.activity'), true), command('aether.services.history', t('menu.view.history'))
  ] })
  if (task) {
    const sessions = getVisibleTerminalMenuSessions()
    menus.push({ id: 'terminal', label: t('menu.terminal'), items: [
      command('aether.panel.terminal', t('menu.terminal.toggle')), command('aether.terminal.newLocal'),
      group('terminal-select', t('menu.terminal.switch'), sessions.length ? sessions.map(session => external(`terminal:${session.id}`, session.title, false, () => selectVisibleTerminalMenuSession(session.id))) : [external('terminal-none', t('menu.terminal.none'), true, () => {})], true),
      command('aether.terminal.rename', undefined, true), command('aether.terminal.copy', undefined, true), command('aether.terminal.paste'), command('aether.terminal.selectAll'), command('aether.terminal.addOutputToChat', undefined, true),
      command('aether.terminal.clear', undefined, true), command('aether.terminal.reconnect'), command('aether.terminal.restart'), command('aether.terminal.close', undefined, true), command('aether.terminal.closeOthers'), command('aether.terminal.closeAll')
    ] })
    menus.push({ id: 'git', label: t('menu.git'), items: [
      command('aether.git.open', t('menu.git.open')), command('aether.git.refresh'), command('aether.git.init', undefined, true), command('aether.git.clone'),
      group('git-changes', t('menu.git.changes'), [command('aether.git.stageSelected'), command('aether.git.stageAll'), command('aether.git.unstageSelected'), command('aether.git.unstageAll'), command('aether.git.discardSelected')], true),
      group('git-commit', t('menu.git.commit'), [command('aether.git.commitStaged'), command('aether.git.commitAll')]),
      group('git-sync', t('menu.git.sync'), [command('aether.git.fetch'), command('aether.git.pull'), command('aether.git.push'), command('aether.git.sync'), command('aether.git.publish')]),
      command('aether.git.checkout', undefined, true), command('aether.git.history', t('menu.git.history'))
    ] })
  }
  menus.push({ id: 'tools', label: t('menu.tools'), items: [
    group('agents', t('menu.tools.agents'), [external('manage-agents', t('menu.tools.manageAgents'), !application, () => application!.onPage('agents')), command('aether.agents.new')]),
    group('automations', t('menu.tools.automations'), [external('manage-automations', t('menu.tools.manageAutomations'), !application, () => application!.onPage('automations')), command('aether.automations.new')]),
    group('plugins', t('menu.tools.plugins'), [external('manage-plugins', t('menu.tools.managePlugins'), !application, () => application!.onPage('plugins')), command('aether.plugins.new'), command('aether.plugins.import'), command('aether.plugins.development')]),
    command('aether.mesh.open', t('menu.tools.mesh'), true)
  ] })
  const appearance: { id: Appearance; label: string }[] = [
    { id: 'system', label: t('menu.settings.appearanceSystem') },
    { id: 'light', label: t('menu.settings.appearanceLight') },
    { id: 'dark', label: t('menu.settings.appearanceDark') }
  ]
  const editorLabels: Record<string, string> = {
    editor: t('menu.settings.editor'),
    terminal: t('menu.settings.terminal'),
    files: t('menu.settings.files'),
    search: t('menu.settings.search'),
    git: t('menu.settings.git'),
    browser: t('menu.settings.browser')
  }
  menus.push({ id: 'settings', label: t('menu.settings'), items: [
    command('aether.view.appSettings', t('menu.settings.open')),
    group('settings-account', t('menu.settings.accountGroup'), [setting('account', t('menu.settings.account')), setting('general', t('menu.settings.engine'))]),
    group('settings-appearance', t('menu.settings.appearanceGroup'), [...appearance.map(item => ({ id: `appearance:${item.id}`, label: item.label, checked: settings.appearance === item.id, onSelect: () => void updateSettings({ appearance: item.id }) })), setting('appearance', t('menu.settings.accentAndEffects'), true), command('aether.preferences.openKeybindings', t('menu.settings.keybindings'), true)]),
    group('settings-editor', t('menu.settings.editorGroup'), ['editor', 'terminal', 'files', 'search', 'git', 'browser'].map(id => setting(id, editorLabels[id]!))),
    group('settings-ai', t('menu.settings.aiGroup'), [command('aether.view.models', t('menu.settings.models')), command('aether.view.security', t('menu.settings.security')), command('aether.view.codegraph', t('menu.settings.codegraph')), setting('mcp', t('menu.settings.mcp')), setting('skills', t('menu.settings.skills')), setting('knowledge', t('menu.settings.knowledge')), setting('memory', t('menu.settings.memory'))])
  ] })
  menus.push({ id: 'window', label: t('menu.window'), items: [command('aether.window.minimize'), command('aether.window.maximize'), command('aether.window.close')] })
  menus.push({ id: 'help', label: t('menu.help'), items: [
    command('aether.help.docs'), command('aether.help.releases'), command('aether.help.feedback'), command('aether.help.github'),
    command('aether.preferences.openKeybindings', t('menu.help.keybindings')),
    external('monitor', t('menu.help.monitor'), !application, () => application!.onPage('monitor'), true), setting('general', t('menu.help.connectionSettings')),
    group('engine', engine.snapshot.mode === 'remote' ? t('menu.help.engineConnection') : t('menu.help.engine'), [command('aether.engine.start', engine.snapshot.mode === 'remote' ? t('menu.help.connectEngine') : undefined), command('aether.engine.stop', engine.snapshot.mode === 'remote' ? t('menu.help.disconnectEngine') : undefined), command('aether.engine.restart', engine.snapshot.mode === 'remote' ? t('menu.help.reconnectEngine') : undefined)]),
    group('troubleshooting', t('menu.help.troubleshooting'), [
      command('aether.help.diagnostics'), command('aether.help.copyDiagnostics'), command('aether.help.openLogs')
    ], true),
    command('aether.help.about', t('menu.help.about'), true)
  ] })
  if (extensionItems.length) menus.push({ id: 'plugins', label: t('menu.plugins'), items: extensionItems.map(item => ({ ...item, hint: getKeybindingHint(item.id) })) })
  return menus
}
