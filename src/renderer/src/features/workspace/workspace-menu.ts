import { getCommand, isCommandEnabled, onCommandsChanged, registerCommands, type CommandDefinition } from '@renderer/core/platform/commands'
import { t } from '@renderer/core/i18n'
import { getEditorDisplayOptions, setEditorDisplayOptions } from '@renderer/core/editor/editor-display-options'
import { isWorkspaceMenuCommandEnabled, onWorkspaceMenuTargetChanged, WORKSPACE_MENU_COMMANDS, workspaceMenuTargetChanged,
  workspacePreviewActionAvailability, type WorkspaceMenuTarget } from './workspace-menu-contract'

let target: WorkspaceMenuTarget = { capabilities: [], active: false }
function publish(): void { workspaceMenuTargetChanged(target) }
export const subscribeWorkspaceMenuCommands = onWorkspaceMenuTargetChanged

export interface WorkspaceEditorMenuActions {
  isActive: () => boolean
  hasAction: (action: string) => boolean
  runAction: (action: string) => Promise<void>
  zoom: (direction: -1 | 0 | 1) => void
  focus: () => void
}

/** CodePreview owns this registration. Monaco's read-only flag is untouched. */
export function registerWorkspaceEditorMenuTarget(actions: WorkspaceEditorMenuActions): () => void {
  target = { ...target, active: actions.isActive(), capabilities: [...new Set([...target.capabilities, 'editor' as const])],
    editor: { hasAction: actions.hasAction } }
  publish()
  const definitions: CommandDefinition[] = [
    editorCommand(WORKSPACE_MENU_COMMANDS.find, 'workspace.menu.find', 'workspace.menu.categoryEdit', 'actions.find', actions),
    editorCommand(WORKSPACE_MENU_COMMANDS.findNext, 'workspace.menu.findNext', 'workspace.menu.categoryEdit', 'editor.action.nextMatchFindAction', actions),
    editorCommand(WORKSPACE_MENU_COMMANDS.findPrevious, 'workspace.menu.findPrevious', 'workspace.menu.categoryEdit', 'editor.action.previousMatchFindAction', actions),
    { id: WORKSPACE_MENU_COMMANDS.wordWrap, title: t('workspace.menu.wordWrap'), titleKey: 'workspace.menu.wordWrap', category: t('workspace.menu.categoryPreview'), categoryKey: 'workspace.menu.categoryPreview', enabled: () => enabled(WORKSPACE_MENU_COMMANDS.wordWrap, actions),
      run: () => { if (!enabled(WORKSPACE_MENU_COMMANDS.wordWrap, actions)) return
        setEditorDisplayOptions({ wordWrap: getEditorDisplayOptions().wordWrap === 'on' ? 'off' : 'on' }); actions.focus() } },
    editorCommand(WORKSPACE_MENU_COMMANDS.fold, 'workspace.menu.fold', 'workspace.menu.categoryPreview', 'editor.fold', actions),
    editorCommand(WORKSPACE_MENU_COMMANDS.unfold, 'workspace.menu.unfold', 'workspace.menu.categoryPreview', 'editor.unfold', actions),
    editorCommand(WORKSPACE_MENU_COMMANDS.goToLine, 'workspace.menu.goToLine', 'workspace.menu.categoryEdit', 'editor.action.gotoLine', actions),
    editorCommand(WORKSPACE_MENU_COMMANDS.matchBracket, 'workspace.menu.matchBracket', 'workspace.menu.categoryEdit', 'editor.action.jumpToBracket', actions),
    editorCommand(WORKSPACE_MENU_COMMANDS.symbols, 'workspace.menu.symbols', 'workspace.menu.categoryEdit', 'editor.action.quickOutline', actions),
    editorCommand(WORKSPACE_MENU_COMMANDS.expandSelection, 'workspace.menu.expandSelection', 'workspace.menu.categoryEdit', 'editor.action.smartSelect.expand', actions),
    editorCommand(WORKSPACE_MENU_COMMANDS.shrinkSelection, 'workspace.menu.shrinkSelection', 'workspace.menu.categoryEdit', 'editor.action.smartSelect.shrink', actions),
    { id: WORKSPACE_MENU_COMMANDS.zoomIn, title: t('workspace.menu.zoomIn'), titleKey: 'workspace.menu.zoomIn', category: t('workspace.menu.categoryPreview'), categoryKey: 'workspace.menu.categoryPreview', enabled: () => enabled(WORKSPACE_MENU_COMMANDS.zoomIn, actions), run: () => { if (enabled(WORKSPACE_MENU_COMMANDS.zoomIn, actions)) actions.zoom(1) } },
    { id: WORKSPACE_MENU_COMMANDS.zoomOut, title: t('workspace.menu.zoomOut'), titleKey: 'workspace.menu.zoomOut', category: t('workspace.menu.categoryPreview'), categoryKey: 'workspace.menu.categoryPreview', enabled: () => enabled(WORKSPACE_MENU_COMMANDS.zoomOut, actions), run: () => { if (enabled(WORKSPACE_MENU_COMMANDS.zoomOut, actions)) actions.zoom(-1) } },
    { id: WORKSPACE_MENU_COMMANDS.resetZoom, title: t('workspace.menu.resetZoom'), titleKey: 'workspace.menu.resetZoom', category: t('workspace.menu.categoryPreview'), categoryKey: 'workspace.menu.categoryPreview', enabled: () => enabled(WORKSPACE_MENU_COMMANDS.resetZoom, actions), run: () => { if (enabled(WORKSPACE_MENU_COMMANDS.resetZoom, actions)) actions.zoom(0) } }
  ]
  const dispose = registerCommands(definitions)
  return () => {
    dispose()
    if (target.editor?.hasAction === actions.hasAction) {
      target = { ...target, active: false, capabilities: target.capabilities.filter(value => value !== 'editor'), editor: undefined }
      publish()
    }
  }
}

export function registerWorkspaceSearchMenuTarget(actions: { available: () => boolean; show: (replace: boolean) => void }): { dispose: () => void; sync: () => void } {
  const available = (): boolean => actions.available()
  const sync = (): void => {
    target = { ...target, capabilities: [...new Set([...target.capabilities, 'search' as const, 'replace' as const])], searchAvailable: available() }
    publish()
  }
  const dispose = registerCommands([
    { id: WORKSPACE_MENU_COMMANDS.search, title: t('workspace.menu.search'), titleKey: 'workspace.menu.search', category: t('workspace.menu.categoryEdit'), categoryKey: 'workspace.menu.categoryEdit',
      enabled: () => available() && isWorkspaceMenuCommandEnabled(WORKSPACE_MENU_COMMANDS.search, target), run: () => { if (available()) actions.show(false) } },
    { id: WORKSPACE_MENU_COMMANDS.replace, title: t('workspace.menu.replace'), titleKey: 'workspace.menu.replace', category: t('workspace.menu.categoryEdit'), categoryKey: 'workspace.menu.categoryEdit',
      enabled: () => available() && isWorkspaceMenuCommandEnabled(WORKSPACE_MENU_COMMANDS.replace, target), run: () => { if (available()) actions.show(true) } }
  ])
  sync()
  return { sync, dispose: () => {
    dispose()
    target = { ...target, capabilities: target.capabilities.filter(value => value !== 'search' && value !== 'replace'), searchAvailable: false }; publish()
  } }
}

function findFileActionsTrigger(panel: HTMLElement | undefined): HTMLButtonElement | undefined {
  if (!panel) return undefined
  const label = t('artifacts.panel.fileActions')
  return [...panel.querySelectorAll<HTMLButtonElement>('button[aria-label]')].find(
    button => button.getAttribute('aria-label') === label
  )
}

/** The existing file ActionMenu owns read state and Markdown mode. Reusing its
 * items avoids a second loader/mode store and naturally handles loading/files
 * for which Markdown or refresh is unavailable. */
function fileAction(kind: 'refresh' | 'markdown'): HTMLButtonElement | undefined {
  const panels = [...document.querySelectorAll<HTMLElement>('[data-artifact-preview="true"][data-document-active="true"]')]
    .filter(panel => panel.getClientRects().length && !panel.closest('[hidden], [inert], [aria-hidden="true"]'))
  const panel = panels.find(candidate => candidate.contains(document.activeElement)) ?? panels.find(candidate => candidate.querySelector('.work-code-preview')) ?? panels.at(-1)
  const trigger = findFileActionsTrigger(panel)
  if (!trigger || trigger.disabled) return undefined
  trigger.click()
  const matchesItem = (text: string): boolean => {
    const trimmed = text.trim()
    if (kind === 'refresh') return trimmed.startsWith(t('artifacts.panel.refreshPreview'))
    return trimmed === t('artifacts.panel.viewMarkdownSource') || trimmed === t('artifacts.panel.previewMarkdown')
  }
  const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    .find(button => matchesItem(button.textContent ?? ''))
  if (!item || item.disabled) { trigger.click(); return undefined }
  item.click()
  return item
}

export function registerWorkspaceMenuCommands(): () => void {
  const dispose = registerCommands([
    { id: WORKSPACE_MENU_COMMANDS.refresh, title: t('workspace.menu.refresh'), titleKey: 'workspace.menu.refresh', category: t('workspace.menu.categoryPreview'), categoryKey: 'workspace.menu.categoryPreview', enabled: () => fileActionAvailable('refresh'),
      run: () => { fileAction('refresh') } },
    { id: WORKSPACE_MENU_COMMANDS.markdown, title: t('workspace.menu.toggleMarkdown'), titleKey: 'workspace.menu.toggleMarkdown', category: t('workspace.menu.categoryPreview'), categoryKey: 'workspace.menu.categoryPreview', enabled: () => fileActionAvailable('markdown'),
      run: () => { fileAction('markdown') } }
  ])
  // A component may explicitly register a state-backed target later; the
  // built-in bridge remains the default for the existing ArtifactPanel.
  return () => { dispose(); target = { capabilities: [], active: false }; publish() }
}

function fileActionAvailable(kind: 'refresh' | 'markdown'): boolean {
  const panels = [...document.querySelectorAll<HTMLElement>('[data-artifact-preview="true"]')].map(panel => {
    const trigger = findFileActionsTrigger(panel)
    return {
      active: panel.dataset.documentActive === 'true',
      visible: Boolean(panel.getClientRects().length && !panel.closest('[hidden], [inert], [aria-hidden="true"]')),
      focused: panel.contains(document.activeElement), path: panel.dataset.documentPath,
      loading: panel.dataset.fileReadStatus === 'loading',
      hasActions: Boolean(trigger && !trigger.disabled)
    }
  })
  return workspacePreviewActionAvailability(panels, kind)
}

/** Parent provides this no-argument command. Direct invocation preserves its
 * returned promise, which executeCommand intentionally does not expose. */
export async function revealWorkspaceForMenu(): Promise<boolean> {
  if (!isCommandEnabled('aether.workspace.reveal')) return false
  await getCommand('aether.workspace.reveal')!.run()
  return true
}

function enabled(id: string, actions: WorkspaceEditorMenuActions): boolean {
  return actions.isActive() && isWorkspaceMenuCommandEnabled(id, target)
}
function editorCommand(id: string, titleKey: string, categoryKey: string, action: string, actions: WorkspaceEditorMenuActions): CommandDefinition {
  return { id, title: t(titleKey), titleKey, category: t(categoryKey), categoryKey, enabled: () => enabled(id, actions) && actions.hasAction(action),
    run: () => { if (enabled(id, actions) && actions.hasAction(action)) void actions.runAction(action) } }
}

export const onWorkspaceMenuCommandsChanged = onCommandsChanged
