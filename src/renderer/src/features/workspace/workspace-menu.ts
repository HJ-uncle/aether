import { getCommand, isCommandEnabled, onCommandsChanged, registerCommands, type CommandDefinition } from '@renderer/core/platform/commands'
import { t } from '@renderer/core/i18n'
import { getEditorDisplayOptions, setEditorDisplayOptions } from '@renderer/core/editor/editor-display-options'
import { isWorkspaceMenuCommandEnabled, onWorkspaceMenuTargetChanged, selectWorkspacePreviewTarget, WORKSPACE_MENU_COMMANDS, workspaceMenuTargetChanged,
  workspacePreviewActionAvailability, type WorkspaceMenuTarget, type WorkspacePreviewTargetSnapshot } from './workspace-menu-contract'

let target: WorkspaceMenuTarget = { capabilities: [], active: false }
const previewRefreshHandlers = new WeakMap<HTMLElement, () => void>()
function publish(): void { workspaceMenuTargetChanged(target) }
export const subscribeWorkspaceMenuCommands = onWorkspaceMenuTargetChanged

export function registerWorkspacePreviewRefresh(element: HTMLElement, refresh: () => void): () => void {
  previewRefreshHandlers.set(element, refresh)
  return () => {
    if (previewRefreshHandlers.get(element) === refresh) previewRefreshHandlers.delete(element)
  }
}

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

/** PreviewActions portals controls into the owning header outside
 * [data-artifact-preview], so action lookup and focus checks share that root. */
function previewOwner(panel: HTMLElement): HTMLElement {
  return panel.closest<HTMLElement>('.work-artifact-panel-v2__layout, .work-session-artifacts__detail') ?? panel
}

function findFileActionsTrigger(panel: HTMLElement | undefined): HTMLButtonElement | undefined {
  if (!panel) return undefined
  const label = t('artifacts.panel.fileActions')
  return [...previewOwner(panel).querySelectorAll<HTMLButtonElement>('button[aria-label]')].find(
    button => button.getAttribute('aria-label') === label
  )
}

function findMarkdownToggle(panel: HTMLElement | undefined): HTMLButtonElement | undefined {
  if (!panel) return undefined
  const sourceLabel = t('artifacts.panel.viewMarkdownSource')
  const previewLabel = t('artifacts.panel.previewMarkdown')
  return [...previewOwner(panel).querySelectorAll<HTMLButtonElement>('button[aria-label]')].find(button => {
    const label = button.getAttribute('aria-label')
    return label === sourceLabel || label === previewLabel
  })
}

function previewSnapshots(): Array<{ element: HTMLElement; snapshot: WorkspacePreviewTargetSnapshot }> {
  return [...document.querySelectorAll<HTMLElement>('[data-artifact-preview="true"]')].map(element => {
    const owner = previewOwner(element)
    const trigger = findFileActionsTrigger(element)
    const toggle = findMarkdownToggle(element)
    return {
      element,
      snapshot: {
        active: element.dataset.documentActive === 'true',
        visible: Boolean(element.getClientRects().length && !element.closest('[hidden], [inert], [aria-hidden="true"]')),
        focused: owner.contains(document.activeElement),
        path: element.dataset.documentPath,
        loading: element.dataset.fileReadStatus === 'loading',
        hasActions: Boolean(trigger && !trigger.disabled),
        hasMarkdownToggle: Boolean(toggle && !toggle.disabled),
        hasRefresh: previewRefreshHandlers.has(element)
      }
    }
  })
}

/** Reuse the selected preview's own controls without opening the overflow menu:
 * Markdown toggles via its header button, refresh invokes the registered handler. */
function fileAction(kind: 'refresh' | 'markdown'): boolean {
  const entries = previewSnapshots()
  const selected = selectWorkspacePreviewTarget(entries.map(entry => entry.snapshot))
  const panel = selected ? entries.find(entry => entry.snapshot === selected)?.element : undefined
  if (!panel) return false
  if (kind === 'markdown') {
    const toggle = findMarkdownToggle(panel)
    if (!toggle || toggle.disabled) return false
    toggle.click()
    return true
  }
  if (panel.dataset.fileReadStatus === 'loading' || !panel.dataset.documentPath) return false
  const refresh = previewRefreshHandlers.get(panel)
  if (!refresh) return false
  refresh()
  return true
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
  return workspacePreviewActionAvailability(previewSnapshots().map(entry => entry.snapshot), kind)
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
