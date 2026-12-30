import { t } from '@renderer/core/i18n'

export type WorkspaceMenuCapability =
  | 'editor' | 'search' | 'replace' | 'refresh' | 'markdownSource' | 'markdownPreview'

export interface WorkspaceMenuTarget {
  capabilities: readonly WorkspaceMenuCapability[]
  active: boolean
  editor?: { hasAction: (action: string) => boolean }
  searchAvailable?: boolean
}

export interface WorkspacePreviewTargetSnapshot {
  active: boolean
  visible: boolean
  focused: boolean
  path?: string
  loading: boolean
  hasActions: boolean
  hasMarkdownToggle?: boolean
  hasRefresh?: boolean
}

export function isMarkdownFile(name: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(name)
}

export function selectWorkspacePreviewTarget<T extends WorkspacePreviewTargetSnapshot>(
  panels: readonly T[]
): T | undefined {
  const visible = panels.filter(item => item.active && item.visible)
  return visible.find(item => item.focused) ?? visible.at(-1)
}

export function workspacePreviewActionAvailability(
  panels: readonly WorkspacePreviewTargetSnapshot[],
  action: 'refresh' | 'markdown'
): boolean {
  const panel = selectWorkspacePreviewTarget(panels)
  if (!panel?.hasActions || !panel.path) return false
  if (action === 'refresh') return !panel.loading && panel.hasRefresh !== false
  return isMarkdownFile(panel.path) && !panel.loading && panel.hasMarkdownToggle !== false
}

export const WORKSPACE_MENU_TITLES: Readonly<Record<string, string>> = {
  get 'aether.workspace.editor.find'() { return t('workspace.menu.find') },
  get 'aether.workspace.editor.findNext'() { return t('workspace.menu.findNext') },
  get 'aether.workspace.editor.findPrevious'() { return t('workspace.menu.findPrevious') },
  get 'aether.workspace.search'() { return t('workspace.menu.search') },
  get 'aether.workspace.replace'() { return t('workspace.menu.replace') },
  get 'aether.workspace.preview.refresh'() { return t('workspace.menu.refresh') },
  get 'aether.workspace.editor.wordWrap'() { return t('workspace.menu.wordWrap') },
  get 'aether.workspace.editor.fold'() { return t('workspace.menu.fold') },
  get 'aether.workspace.editor.unfold'() { return t('workspace.menu.unfold') },
  get 'aether.workspace.preview.toggleMarkdown'() { return t('workspace.menu.toggleMarkdown') },
  get 'aether.workspace.editor.zoomIn'() { return t('workspace.menu.zoomIn') },
  get 'aether.workspace.editor.zoomOut'() { return t('workspace.menu.zoomOut') },
  get 'aether.workspace.editor.resetZoom'() { return t('workspace.menu.resetZoom') },
  get 'aether.workspace.editor.goToLine'() { return t('workspace.menu.goToLine') },
  get 'aether.workspace.editor.matchBracket'() { return t('workspace.menu.matchBracket') },
  get 'aether.workspace.editor.symbols'() { return t('workspace.menu.symbols') },
  get 'aether.workspace.editor.expandSelection'() { return t('workspace.menu.expandSelection') },
  get 'aether.workspace.editor.shrinkSelection'() { return t('workspace.menu.shrinkSelection') }
}

export const WORKSPACE_MENU_COMMANDS = {
  find: 'aether.workspace.editor.find',
  findNext: 'aether.workspace.editor.findNext',
  findPrevious: 'aether.workspace.editor.findPrevious',
  search: 'aether.workspace.search',
  replace: 'aether.workspace.replace',
  refresh: 'aether.workspace.preview.refresh',
  wordWrap: 'aether.workspace.editor.wordWrap',
  fold: 'aether.workspace.editor.fold',
  unfold: 'aether.workspace.editor.unfold',
  markdown: 'aether.workspace.preview.toggleMarkdown',
  zoomIn: 'aether.workspace.editor.zoomIn',
  zoomOut: 'aether.workspace.editor.zoomOut',
  resetZoom: 'aether.workspace.editor.resetZoom',
  goToLine: 'aether.workspace.editor.goToLine',
  matchBracket: 'aether.workspace.editor.matchBracket',
  symbols: 'aether.workspace.editor.symbols',
  expandSelection: 'aether.workspace.editor.expandSelection',
  shrinkSelection: 'aether.workspace.editor.shrinkSelection'
} as const

const capabilityFor: Readonly<Record<string, WorkspaceMenuCapability>> = {
  [WORKSPACE_MENU_COMMANDS.find]: 'editor',
  [WORKSPACE_MENU_COMMANDS.findNext]: 'editor',
  [WORKSPACE_MENU_COMMANDS.findPrevious]: 'editor',
  [WORKSPACE_MENU_COMMANDS.wordWrap]: 'editor',
  [WORKSPACE_MENU_COMMANDS.fold]: 'editor',
  [WORKSPACE_MENU_COMMANDS.unfold]: 'editor',
  [WORKSPACE_MENU_COMMANDS.zoomIn]: 'editor',
  [WORKSPACE_MENU_COMMANDS.zoomOut]: 'editor',
  [WORKSPACE_MENU_COMMANDS.resetZoom]: 'editor',
  [WORKSPACE_MENU_COMMANDS.goToLine]: 'editor',
  [WORKSPACE_MENU_COMMANDS.matchBracket]: 'editor',
  [WORKSPACE_MENU_COMMANDS.symbols]: 'editor',
  [WORKSPACE_MENU_COMMANDS.expandSelection]: 'editor',
  [WORKSPACE_MENU_COMMANDS.shrinkSelection]: 'editor',
  [WORKSPACE_MENU_COMMANDS.search]: 'search',
  [WORKSPACE_MENU_COMMANDS.replace]: 'replace',
  [WORKSPACE_MENU_COMMANDS.refresh]: 'refresh',
  [WORKSPACE_MENU_COMMANDS.markdown]: 'markdownSource'
}

/** Registry subscriptions do not observe ordinary React state. Hosts notify the
 * menu after preview identity/mode changes so enablement cannot become stale. */
export function workspaceMenuTargetChanged(target: WorkspaceMenuTarget): void {
  for (const listener of listeners) listener(target)
}
const listeners = new Set<(target: WorkspaceMenuTarget) => void>()
export function onWorkspaceMenuTargetChanged(listener: (target: WorkspaceMenuTarget) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function isWorkspaceMenuCommandEnabled(id: string, target: WorkspaceMenuTarget | null): boolean {
  if (!target?.active) return false
  const capability = capabilityFor[id]
  if (!capability || !target.capabilities.includes(capability)) return false
  if ((id === WORKSPACE_MENU_COMMANDS.search || id === WORKSPACE_MENU_COMMANDS.replace) && !target.searchAvailable) return false
  if (capability === 'editor' && !target.editor) return false
  return true
}
