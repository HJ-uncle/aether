import type { IconName } from '@renderer/ui/icons'
import { t } from '@renderer/core/i18n'
import type { ExtensionWorkspaceTab } from '../extensions/types'
import { type WorkspaceTab, isExtensionDestination, extensionIcon } from '../../app/navigation'

/** The persistent heading menu and the mounted pane share destination labels. */
export function workspaceSurfaceTabs(extensions: readonly ExtensionWorkspaceTab[]): Array<[WorkspaceTab, string, IconName]> {
  return [
    ['home', t('workspace.tabs.home'), 'dashboard'],
    ['files', t('workspace.tabs.files'), 'file-check'],
    ['workspace', t('workspace.tabs.workspace'), 'folder-outline'],
    ['canvas', t('workspace.tabs.canvas'), 'canvas-board'],
    ['sources', t('workspace.tabs.sources'), 'library'],
    ['browser', t('workspace.tabs.browser'), 'globe'],
    ['subagents', t('workspace.tabs.subagents'), 'users'],
    ['terminal', t('workspace.tabs.terminal'), 'terminal'],
    ['git', 'Git', 'git'],
    ...extensions.flatMap(item => isExtensionDestination(item.id)
      ? [[item.id, item.title, extensionIcon(item.icon)] as [WorkspaceTab, string, IconName]] : [])
  ]
}
