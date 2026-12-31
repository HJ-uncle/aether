import type { BrowserElement, BrowserSnapshot } from '@shared/browser'
import { t } from '@renderer/core/i18n'
import { viewportScreenshot } from './tool-image'

export interface ToolBrowserSnapshot {
  title: string
  url: string
  text: string
  elements: BrowserElement[]
  loading?: boolean
  viewport?: { width: number; height: number }
  screenshot?: BrowserSnapshot['screenshot']
  screenshotUnavailable?: string
  snapshotUnavailable?: string
  interaction?: NonNullable<BrowserSnapshot['interaction']> & { screenshotUnavailable?: string }
  truncated: boolean
}

const ROLE_LABEL_KEYS: Readonly<Record<string, string>> = {
  rootwebarea: 'conversation.s1.browserRole.rootwebarea', webarea: 'conversation.s1.browserRole.webarea', document: 'conversation.s1.browserRole.document', application: 'conversation.s1.browserRole.application',
  statictext: 'conversation.s1.browserRole.text', inlinetextbox: 'conversation.s1.browserRole.inlinetextbox', text: 'conversation.s1.browserRole.text', labeltext: 'conversation.s1.browserRole.labeltext', generic: 'conversation.s1.browserRole.generic', none: 'conversation.s1.browserRole.none',
  textbox: 'conversation.s1.browserRole.textbox', textfield: 'conversation.s1.browserRole.textbox', searchbox: 'conversation.s1.browserRole.searchbox', button: 'conversation.s1.browserRole.button', togglebutton: 'conversation.s1.browserRole.togglebutton',
  link: 'conversation.s1.browserRole.link', heading: 'conversation.s1.browserRole.heading', image: 'conversation.s1.browserRole.image', img: 'conversation.s1.browserRole.image', imagebutton: 'conversation.s1.browserRole.imagebutton',
  checkbox: 'conversation.s1.browserRole.checkbox', radio: 'conversation.s1.browserRole.radio', radiogroup: 'conversation.s1.browserRole.radiogroup', switch: 'conversation.s1.browserRole.switch',
  combobox: 'conversation.s1.browserRole.combobox', listbox: 'conversation.s1.browserRole.listbox', option: 'conversation.s1.browserRole.option', listboxoption: 'conversation.s1.browserRole.option',
  menu: 'conversation.s1.browserRole.menu', menubar: 'conversation.s1.browserRole.menubar', menuitem: 'conversation.s1.browserRole.menuitem', menuitemcheckbox: 'conversation.s1.browserRole.menuitemcheckbox', menuitemradio: 'conversation.s1.browserRole.menuitemradio',
  tab: 'conversation.s1.browserRole.tab', tablist: 'conversation.s1.browserRole.tablist', tabpanel: 'conversation.s1.browserRole.tabpanel', tree: 'conversation.s1.browserRole.tree', treeitem: 'conversation.s1.browserRole.treeitem', treegrid: 'conversation.s1.browserRole.treegrid',
  grid: 'conversation.s1.browserRole.grid', gridcell: 'conversation.s1.browserRole.gridcell', row: 'conversation.s1.browserRole.row', rowgroup: 'conversation.s1.browserRole.rowgroup', cell: 'conversation.s1.browserRole.cell',
  table: 'conversation.s1.browserRole.table', columnheader: 'conversation.s1.browserRole.columnheader', rowheader: 'conversation.s1.browserRole.rowheader', caption: 'conversation.s1.browserRole.caption',
  layouttable: 'conversation.s1.browserRole.layouttable', layouttablerow: 'conversation.s1.browserRole.layouttablerow', layouttablecell: 'conversation.s1.browserRole.layouttablecell',
  scrollbar: 'conversation.s1.browserRole.scrollbar', slider: 'conversation.s1.browserRole.slider', spinbutton: 'conversation.s1.browserRole.spinbutton', progressbar: 'conversation.s1.browserRole.progressbar', meter: 'conversation.s1.browserRole.meter',
  separator: 'conversation.s1.browserRole.separator', splitter: 'conversation.s1.browserRole.splitter', toolbar: 'conversation.s1.browserRole.toolbar', tooltip: 'conversation.s1.browserRole.tooltip',
  alert: 'conversation.s1.browserRole.alert', alertdialog: 'conversation.s1.browserRole.alertdialog', dialog: 'conversation.s1.browserRole.dialog', status: 'conversation.s1.browserRole.status', log: 'conversation.s1.browserRole.log', marquee: 'conversation.s1.browserRole.marquee', timer: 'conversation.s1.browserRole.timer',
  form: 'conversation.s1.browserRole.form', search: 'conversation.s1.browserRole.search', navigation: 'conversation.s1.browserRole.navigation', main: 'conversation.s1.browserRole.main', contentinfo: 'conversation.s1.browserRole.contentinfo',
  banner: 'conversation.s1.browserRole.header', complementary: 'conversation.s1.browserRole.complementary', region: 'conversation.s1.browserRole.region', article: 'conversation.s1.browserRole.article', section: 'conversation.s1.browserRole.section',
  sectionheader: 'conversation.s1.browserRole.sectionheader', sectionfooter: 'conversation.s1.browserRole.sectionfooter', group: 'conversation.s1.browserRole.group', list: 'conversation.s1.browserRole.list', listitem: 'conversation.s1.browserRole.listitem', listmarker: 'conversation.s1.browserRole.listmarker',
  definition: 'conversation.s1.browserRole.definition', term: 'conversation.s1.browserRole.term', descriptionlist: 'conversation.s1.browserRole.descriptionlist', descriptionlistdetail: 'conversation.s1.browserRole.descriptionlistdetail', descriptionlistterm: 'conversation.s1.browserRole.descriptionlistterm',
  canvas: 'conversation.s1.browserRole.canvas', figure: 'conversation.s1.browserRole.figure', figcaption: 'conversation.s1.browserRole.figcaption', footer: 'conversation.s1.browserRole.footer', header: 'conversation.s1.browserRole.header',
  paragraph: 'conversation.s1.browserRole.paragraph', blockquote: 'conversation.s1.browserRole.blockquote', code: 'conversation.s1.browserRole.code', emphasis: 'conversation.s1.browserRole.emphasis', strong: 'conversation.s1.browserRole.strong', mark: 'conversation.s1.browserRole.mark',
  math: 'conversation.s1.browserRole.math', time: 'conversation.s1.browserRole.time', date: 'conversation.s1.browserRole.date', datetime: 'conversation.s1.browserRole.datetime', inputtime: 'conversation.s1.browserRole.inputtime',
  audio: 'conversation.s1.browserRole.audio', video: 'conversation.s1.browserRole.video', embeddedobject: 'conversation.s1.browserRole.embeddedobject', iframe: 'conversation.s1.browserRole.iframe',
  details: 'conversation.s1.browserRole.details', disclosuretriangle: 'conversation.s1.browserRole.disclosuretriangle', colorwell: 'conversation.s1.browserRole.colorwell',
  linebreak: 'conversation.s1.browserRole.linebreak', ruby: 'conversation.s1.browserRole.ruby', rubyannotation: 'conversation.s1.browserRole.rubyannotation',
  insertion: 'conversation.s1.browserRole.insertion', deletion: 'conversation.s1.browserRole.deletion', subscript: 'conversation.s1.browserRole.subscript', superscript: 'conversation.s1.browserRole.superscript',
  directory: 'conversation.s1.browserRole.directory', feed: 'conversation.s1.browserRole.feed', note: 'conversation.s1.browserRole.note', presentation: 'conversation.s1.browserRole.presentation'
}

/** AX role casing differs between Chromium versions; unknown extension roles remain identifiable. */
export function browserElementRoleLabel(role: string): string {
  const key = role.toLowerCase()
  return Object.prototype.hasOwnProperty.call(ROLE_LABEL_KEYS, key) ? t(ROLE_LABEL_KEYS[key]) : role
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** A stream budget marker is missing evidence, not corrupt pixels. Keep it
 * distinct from a failed page snapshot and never infer an image from its size. */
export function browserScreenshotOmission(value: unknown): string | undefined {
  const source = record(value)
  if (!source || Object.hasOwn(source, 'dataUrl') || source.retainedForDisplay !== true ||
      source.omittedFromStream !== true || source.retainedInHistory !== true || source.reason !== 'stream-byte-budget' ||
      !finiteNumber(source.width) || !Number.isInteger(source.width) || source.width < 1 || source.width > 1600 ||
      !finiteNumber(source.height) || !Number.isInteger(source.height) || source.height < 1 || source.height > 1600) return undefined
  return t('conversation.s1.browser.omittedScreenshot')
}

// This bounds untrusted display geometry, not browser tool execution. Finite doubles can still
// overflow coordinate formatting or SVG's numeric representation when restored from history.
const MAX_DRAW_COORDINATE = 2 ** 31 - 1

function drawableCoordinate(value: unknown): value is number {
  return finiteNumber(value) && Math.abs(value) <= MAX_DRAW_COORDINATE
}

function drawableViewportDimension(value: unknown): value is number {
  return drawableCoordinate(value) && Number.isInteger(value) && value >= 1
}

/** Missing geometry is old history; null records a completed lookup with no layout box. */
function parseElementBounds(value: unknown): BrowserElement['bounds'] {
  if (value === null) return null
  const bounds = record(value)
  if (!bounds || !drawableCoordinate(bounds.x) || !drawableCoordinate(bounds.y) ||
      !drawableCoordinate(bounds.width) || bounds.width < 0 ||
      !drawableCoordinate(bounds.height) || bounds.height < 0) return undefined
  return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
}

/** Click coordinates belong to the viewport before the click, which may navigate to a new page. */
function parseClickInteraction(value: unknown): ToolBrowserSnapshot['interaction'] {
  const source = record(value)
  const viewport = record(source?.viewport)
  if (!source || source.type !== 'click' || !viewport ||
      !drawableViewportDimension(viewport.width) || !drawableViewportDimension(viewport.height) ||
      !finiteNumber(viewport.deviceScaleFactor) || viewport.deviceScaleFactor <= 0 ||
      !finiteNumber(viewport.scrollX) || !finiteNumber(viewport.scrollY) ||
      !finiteNumber(source.x) || source.x < 0 || source.x >= viewport.width ||
      !finiteNumber(source.y) || source.y < 0 || source.y >= viewport.height ||
      !finiteNumber(source.navigationId) || !Number.isSafeInteger(source.navigationId) || source.navigationId < 0 ||
      typeof source.pageUrl !== 'string' || !source.pageUrl.trim()) return undefined

  let target: NonNullable<BrowserSnapshot['interaction']>['target']
  if (source.target !== undefined) {
    const candidate = record(source.target)
    if (!candidate) return undefined
    for (const key of ['name', 'role', 'ref', 'selector'] as const) {
      if (candidate[key] !== undefined && typeof candidate[key] !== 'string') return undefined
    }
    target = {
      ...(typeof candidate.name === 'string' ? { name: candidate.name } : {}),
      ...(typeof candidate.role === 'string' ? { role: candidate.role } : {}),
      ...(typeof candidate.ref === 'string' ? { ref: candidate.ref } : {}),
      ...(typeof candidate.selector === 'string' ? { selector: candidate.selector } : {})
    }
    if (candidate.bounds !== undefined) {
      const bounds = record(candidate.bounds)
      if (!bounds || !drawableCoordinate(bounds.x) || !drawableCoordinate(bounds.y) ||
          !drawableCoordinate(bounds.width) || bounds.width <= 0 ||
          !drawableCoordinate(bounds.height) || bounds.height <= 0) return undefined
      target.bounds = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
    }
  }

  const screenshot = viewportScreenshot(source.screenshot)
  const screenshotUnavailable = browserScreenshotOmission(source.screenshot) ??
    (typeof source.screenshotUnavailable === 'string' && source.screenshotUnavailable.trim() ? source.screenshotUnavailable.slice(0, 1000) : undefined)
  return {
    type: 'click', x: source.x, y: source.y,
    navigationId: source.navigationId, pageUrl: source.pageUrl,
    viewport: {
      width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.deviceScaleFactor,
      scrollX: viewport.scrollX, scrollY: viewport.scrollY
    },
    ...(target ? { target } : {}),
    ...(screenshot ? { screenshot } : {}),
    ...(screenshotUnavailable ? { screenshotUnavailable } : {})
  }
}

/** Snapshot text, element names and URLs remain opaque display data, never HTML or navigation actions. */
export function parseBrowserSnapshot(value: unknown): ToolBrowserSnapshot | null {
  const source = record(value)
  const tab = record(source?.tab)
  if (!source || !tab || typeof tab.url !== 'string' || !tab.url.trim() || typeof tab.title !== 'string' ||
      typeof source.text !== 'string' || !Array.isArray(source.elements)) return null
  if (source.truncated !== undefined && typeof source.truncated !== 'boolean') return null
  if (tab.loading !== undefined && typeof tab.loading !== 'boolean') return null

  const elements: ToolBrowserSnapshot['elements'] = []
  for (const candidate of source.elements) {
    const element = record(candidate)
    if (!element || typeof element.role !== 'string' || !element.role.trim() || typeof element.name !== 'string' ||
        (element.value !== undefined && typeof element.value !== 'string') ||
        (element.ref !== undefined && typeof element.ref !== 'string')) return null
    const bounds = parseElementBounds(element.bounds)
    elements.push({
      role: element.role,
      name: element.name,
      ...(element.value !== undefined ? { value: element.value as string } : {}),
      ...(element.ref !== undefined ? { ref: element.ref as string } : {}),
      ...(bounds !== undefined ? { bounds } : {})
    })
  }

  let viewport: ToolBrowserSnapshot['viewport']
  if (source.viewport !== undefined) {
    const bounds = record(source.viewport)
    if (!bounds || typeof bounds.width !== 'number' || !Number.isFinite(bounds.width) || bounds.width <= 0 ||
        typeof bounds.height !== 'number' || !Number.isFinite(bounds.height) || bounds.height <= 0) return null
    viewport = { width: bounds.width, height: bounds.height }
  }
  const interaction = parseClickInteraction(source.interaction)
  const screenshot = viewportScreenshot(source.screenshot)
  const screenshotUnavailable = browserScreenshotOmission(source.screenshot) ??
    (typeof source.screenshotUnavailable === 'string' && source.screenshotUnavailable.trim() ? source.screenshotUnavailable.slice(0, 1000) : undefined)

  return {
    title: tab.title,
    url: tab.url,
    text: source.text,
    elements,
    ...(typeof tab.loading === 'boolean' ? { loading: tab.loading } : {}),
    ...(viewport ? { viewport } : {}),
    ...(interaction ? { interaction } : {}),
    ...(screenshot ? { screenshot } : {}),
    ...(screenshotUnavailable ? { screenshotUnavailable } : {}),
    ...(typeof source.snapshotUnavailable === 'string' ? { snapshotUnavailable: source.snapshotUnavailable.slice(0, 1000) } : {}),
    truncated: source.truncated === true
  }
}
