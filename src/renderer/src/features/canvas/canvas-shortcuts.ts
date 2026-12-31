import { t } from '../../core/i18n'

export interface CanvasShortcutItem {
  readonly id: string
  readonly label: string
  /** Each entry is a key sequence joined by "+"; multiple entries represent alternatives separated by "/". */
  readonly combos: readonly (readonly string[])[]
}

export interface CanvasShortcutGroup {
  readonly id: string
  readonly title: string
  readonly items: readonly CanvasShortcutItem[]
}

export interface CanvasShortcutTitles {
  readonly pan: string
  readonly select: string
  readonly undo: string
  readonly clearSelection: string
  readonly zoomOut: string
  readonly zoomIn: string
  readonly fit: string
  readonly shortcuts: string
}

export function isMacPlatform(): boolean {
  return typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)
}

export function primaryModifierKey(mac = isMacPlatform()): string {
  return mac ? '⌘' : 'Ctrl'
}

export function canvasShortcutTitles(mac = isMacPlatform()): CanvasShortcutTitles {
  const mod = primaryModifierKey(mac)
  return {
    pan: t('canvas.shortcuts.tip.pan'),
    select: t('canvas.shortcuts.tip.select'),
    undo: t('canvas.shortcuts.tip.undo', { mod }),
    clearSelection: t('canvas.shortcuts.tip.clearSelection'),
    zoomOut: t('canvas.shortcuts.tip.zoomOut'),
    zoomIn: t('canvas.shortcuts.tip.zoomIn'),
    fit: t('canvas.shortcuts.tip.fit'),
    shortcuts: t('canvas.shortcuts.tip.shortcuts')
  }
}

export function canvasShortcutGroups(mac = isMacPlatform()): readonly CanvasShortcutGroup[] {
  const mod = primaryModifierKey(mac)
  const drag = t('canvas.shortcuts.key.drag')
  const wheel = t('canvas.shortcuts.key.wheel')
  const arrows = t('canvas.shortcuts.key.arrows')
  const marquee = t('canvas.shortcuts.key.marquee')
  const click = t('canvas.shortcuts.key.click')
  const doubleClick = t('canvas.shortcuts.key.doubleClick')
  const rightClick = t('canvas.shortcuts.key.rightClick')
  return [
    {
      id: 'view',
      title: t('canvas.shortcuts.group.view'),
      items: [
        { id: 'pan', label: t('canvas.shortcuts.item.pan'), combos: [['H'], ['Space', drag]] },
        { id: 'zoom', label: t('canvas.shortcuts.item.zoom'), combos: [['+'], ['-'], [wheel]] },
        { id: 'fit', label: t('canvas.shortcuts.item.fit'), combos: [['0']] },
        { id: 'pan-arrows', label: t('canvas.shortcuts.item.panArrows'), combos: [[arrows], ['Shift', arrows]] },
        { id: 'wheel-mod', label: t('canvas.shortcuts.item.wheelMod'), combos: [['Shift', wheel], [mod, wheel]] }
      ]
    },
    {
      id: 'selection',
      title: t('canvas.shortcuts.group.selection'),
      items: [
        { id: 'select', label: t('canvas.shortcuts.item.select'), combos: [['V'], ['Shift', drag]] },
        { id: 'multi-select', label: t('canvas.shortcuts.item.multiSelect'), combos: [[mod, marquee], [mod, click]] },
        { id: 'select-all', label: t('canvas.shortcuts.item.selectAll'), combos: [[mod, 'A']] },
        { id: 'nudge', label: t('canvas.shortcuts.item.nudge'), combos: [[arrows], ['Shift', arrows]] },
        { id: 'remove-undo', label: t('canvas.shortcuts.item.removeUndo'), combos: [['Delete'], ['Backspace'], [mod, 'Z']] },
        { id: 'clear-selection', label: t('canvas.shortcuts.item.clearSelection'), combos: [['Esc']] }
      ]
    },
    {
      id: 'cards',
      title: t('canvas.shortcuts.group.cards'),
      items: [
        { id: 'open-card', label: t('canvas.shortcuts.item.openCard'), combos: [['Enter'], [doubleClick]] },
        { id: 'prepare-note', label: t('canvas.shortcuts.item.prepareNote'), combos: [[mod, 'Enter']] },
        { id: 'context-menu', label: t('canvas.shortcuts.item.contextMenu'), combos: [['Shift', 'F10'], [rightClick]] },
        { id: 'media-seek', label: t('canvas.shortcuts.item.mediaSeek'), combos: [['←'], ['→'], ['Home'], ['End']] }
      ]
    }
  ]
}
