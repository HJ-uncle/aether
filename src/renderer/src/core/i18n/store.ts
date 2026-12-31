/**
 * Renderer i18n store.
 *
 * Single source of truth for the active UI locale in the renderer process.
 * Works both inside React (`useI18n` / `useT` via `useSyncExternalStore`) and
 * in module-level code (`getLocale()` / `t()`).
 */
import {
  DEFAULT_LOCALE,
  isSupportedLocale,
  normalizeAppLanguage,
  resolveLocale,
  translateFromCatalogs,
  type AppLanguage,
  type LocaleCatalogMap,
  type LocaleSnapshot,
  type MessageDictionary,
  type SupportedLocale,
  type TranslationParams
} from '@shared/i18n'
import zhCNCommon from './messages/zh-CN/common.json'
import zhTWCommon from './messages/zh-TW/common.json'
import enUSCommon from './messages/en-US/common.json'
import zhCNSettings from './messages/zh-CN/settings.json'
import zhTWSettings from './messages/zh-TW/settings.json'
import enUSSettings from './messages/en-US/settings.json'
import zhCNApp from './messages/zh-CN/app.json'
import enUSApp from './messages/en-US/app.json'
import zhCNSessions from './messages/zh-CN/sessions.json'
import enUSSessions from './messages/en-US/sessions.json'
import zhCNComposer from './messages/zh-CN/composer.json'
import enUSComposer from './messages/en-US/composer.json'
import zhCNInteractions from './messages/zh-CN/interactions.json'
import enUSInteractions from './messages/en-US/interactions.json'
import zhCNConversation from './messages/zh-CN/conversation.json'
import enUSConversation from './messages/en-US/conversation.json'
import zhCNWorkspace from './messages/zh-CN/workspace.json'
import enUSWorkspace from './messages/en-US/workspace.json'
import zhCNArtifacts from './messages/zh-CN/artifacts.json'
import enUSArtifacts from './messages/en-US/artifacts.json'
import zhCNProjects from './messages/zh-CN/projects.json'
import enUSProjects from './messages/en-US/projects.json'
import zhCNGit from './messages/zh-CN/git.json'
import enUSGit from './messages/en-US/git.json'
import zhCNModels from './messages/zh-CN/models.json'
import enUSModels from './messages/en-US/models.json'
import zhCNPlugins from './messages/zh-CN/plugins.json'
import enUSPlugins from './messages/en-US/plugins.json'
import zhCNBrowser from './messages/zh-CN/browser.json'
import enUSBrowser from './messages/en-US/browser.json'
import zhCNAutomations from './messages/zh-CN/automations.json'
import enUSAutomations from './messages/en-US/automations.json'
import zhCNCanvas from './messages/zh-CN/canvas.json'
import enUSCanvas from './messages/en-US/canvas.json'
import zhCNAccount from './messages/zh-CN/account.json'
import enUSAccount from './messages/en-US/account.json'
import zhCNMonitoring from './messages/zh-CN/monitoring.json'
import enUSMonitoring from './messages/en-US/monitoring.json'
import zhCNDocuments from './messages/zh-CN/documents.json'
import enUSDocuments from './messages/en-US/documents.json'
import zhCNMaterials from './messages/zh-CN/materials.json'
import enUSMaterials from './messages/en-US/materials.json'
import zhCNAgents from './messages/zh-CN/agents.json'
import enUSAgents from './messages/en-US/agents.json'
import zhCNCollaboration from './messages/zh-CN/collaboration.json'
import enUSCollaboration from './messages/en-US/collaboration.json'
import zhCNExtensions from './messages/zh-CN/extensions.json'
import enUSExtensions from './messages/en-US/extensions.json'
import zhCNMesh from './messages/zh-CN/mesh.json'
import enUSMesh from './messages/en-US/mesh.json'
import zhCNTerminal from './messages/zh-CN/terminal.json'
import enUSTerminal from './messages/en-US/terminal.json'
import zhCNSecurity from './messages/zh-CN/security.json'
import enUSSecurity from './messages/en-US/security.json'
import zhCNSearch from './messages/zh-CN/search.json'
import enUSSearch from './messages/en-US/search.json'
import zhCNNotes from './messages/zh-CN/notes.json'
import enUSNotes from './messages/en-US/notes.json'
import zhCNEditor from './messages/zh-CN/editor.json'
import enUSEditor from './messages/en-US/editor.json'
import zhCNCore from './messages/zh-CN/core.json'
import enUSCore from './messages/en-US/core.json'

export type CoreMessages =
  typeof zhCNCommon &
  typeof zhCNSettings &
  typeof zhCNApp &
  typeof zhCNSessions &
  typeof zhCNComposer &
  typeof zhCNInteractions &
  typeof zhCNConversation &
  typeof zhCNWorkspace &
  typeof zhCNArtifacts &
  typeof zhCNProjects &
  typeof zhCNGit &
  typeof zhCNModels &
  typeof zhCNPlugins &
  typeof zhCNBrowser &
  typeof zhCNAutomations &
  typeof zhCNCanvas &
  typeof zhCNAccount &
  typeof zhCNMonitoring &
  typeof zhCNDocuments &
  typeof zhCNMaterials &
  typeof zhCNAgents &
  typeof zhCNCollaboration &
  typeof zhCNExtensions &
  typeof zhCNMesh &
  typeof zhCNTerminal &
  typeof zhCNSecurity &
  typeof zhCNSearch &
  typeof zhCNNotes &
  typeof zhCNEditor &
  typeof zhCNCore
export type CoreMessageKey = keyof CoreMessages & string

const PSEUDO_STORAGE_KEY = 'aether.dev.pseudoLocale'

const mutableCatalogs: Record<SupportedLocale, Record<string, string>> = {
  'zh-CN': {
    ...zhCNCommon,
    ...zhCNSettings,
    ...zhCNApp,
    ...zhCNSessions,
    ...zhCNComposer,
    ...zhCNInteractions,
    ...zhCNConversation,
    ...zhCNWorkspace,
    ...zhCNArtifacts,
    ...zhCNProjects,
    ...zhCNGit,
    ...zhCNModels,
    ...zhCNPlugins,
    ...zhCNBrowser,
    ...zhCNAutomations,
    ...zhCNCanvas,
    ...zhCNAccount,
    ...zhCNMonitoring,
    ...zhCNDocuments,
    ...zhCNMaterials,
    ...zhCNAgents,
    ...zhCNCollaboration,
    ...zhCNExtensions,
    ...zhCNMesh,
    ...zhCNTerminal,
    ...zhCNSecurity,
    ...zhCNSearch,
    ...zhCNNotes,
    ...zhCNEditor,
    ...zhCNCore
  },
  'zh-TW': { ...zhTWCommon, ...zhTWSettings },
  'en-US': {
    ...enUSCommon,
    ...enUSSettings,
    ...enUSApp,
    ...enUSSessions,
    ...enUSComposer,
    ...enUSInteractions,
    ...enUSConversation,
    ...enUSWorkspace,
    ...enUSArtifacts,
    ...enUSProjects,
    ...enUSGit,
    ...enUSModels,
    ...enUSPlugins,
    ...enUSBrowser,
    ...enUSAutomations,
    ...enUSCanvas,
    ...enUSAccount,
    ...enUSMonitoring,
    ...enUSDocuments,
    ...enUSMaterials,
    ...enUSAgents,
    ...enUSCollaboration,
    ...enUSExtensions,
    ...enUSMesh,
    ...enUSTerminal,
    ...enUSSecurity,
    ...enUSSearch,
    ...enUSNotes,
    ...enUSEditor,
    ...enUSCore
  }
}

const loadedNamespaces = new Set<string>([
  'common',
  'settings',
  'app',
  'sessions',
  'composer',
  'interactions',
  'conversation',
  'workspace',
  'artifacts',
  'projects',
  'git',
  'models',
  'plugins',
  'browser',
  'automations',
  'canvas',
  'account',
  'monitoring',
  'documents',
  'materials',
  'agents',
  'collaboration',
  'extensions',
  'mesh',
  'terminal',
  'security',
  'search',
  'notes',
  'editor',
  'core'
])
const namespaceLoaders = new Map<string, (locale: SupportedLocale) => Promise<MessageDictionary>>()
const listeners = new Set<() => void>()
const localeChangeHooks = new Set<(locale: SupportedLocale) => void>()

export interface RendererI18nState {
  preference: AppLanguage
  resolved: SupportedLocale
  systemLocales: readonly string[]
  pseudo: boolean
  revision: number
}

function browserSystemLocales(): string[] {
  if (typeof navigator === 'undefined') return []
  const list: string[] = []
  if (Array.isArray(navigator.languages)) {
    for (const lang of navigator.languages) {
      if (typeof lang === 'string' && lang.trim() && !list.includes(lang.trim())) {
        list.push(lang.trim())
      }
    }
  }
  if (typeof navigator.language === 'string' && navigator.language.trim() && !list.includes(navigator.language.trim())) {
    list.push(navigator.language.trim())
  }
  return list
}

function readInitialPseudoFlag(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(PSEUDO_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function readInitialLocale(): SupportedLocale {
  const preloadLocale = typeof window !== 'undefined'
    ? (window as { aether?: { i18n?: { initialLocale?: unknown } } }).aether?.i18n?.initialLocale
    : undefined
  if (isSupportedLocale(preloadLocale)) return preloadLocale
  const detected = browserSystemLocales()
  return detected.length > 0 ? resolveLocale('system', detected) : DEFAULT_LOCALE
}

function applyDocumentLang(locale: SupportedLocale): void {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = locale
  }
}

let state: RendererI18nState = {
  preference: 'system',
  resolved: DEFAULT_LOCALE,
  systemLocales: [],
  pseudo: false,
  revision: 0
}
let initialized = false

function emit(): void {
  for (const listener of listeners) listener()
}

/** Synchronously seed locale before React mounts so first paint has zero language flash. */
export function initI18n(): SupportedLocale {
  if (!initialized) {
    initialized = true
    const resolved = readInitialLocale()
    const systemLocales = browserSystemLocales()
    state = {
      preference: 'system',
      resolved,
      systemLocales,
      pseudo: readInitialPseudoFlag(),
      revision: state.revision + 1
    }
    applyDocumentLang(resolved)
  }
  return state.resolved
}

export function getI18nState(): RendererI18nState {
  if (!initialized) initI18n()
  return state
}

export function getLocale(): SupportedLocale {
  return getI18nState().resolved
}

export function getLanguagePreference(): AppLanguage {
  return getI18nState().preference
}

export function isPseudoLocaleEnabled(): boolean {
  return getI18nState().pseudo
}

export function setPseudoLocaleEnabled(enabled: boolean): void {
  const current = getI18nState()
  if (current.pseudo === enabled) return
  try {
    if (typeof localStorage !== 'undefined') {
      if (enabled) localStorage.setItem(PSEUDO_STORAGE_KEY, '1')
      else localStorage.removeItem(PSEUDO_STORAGE_KEY)
    }
  } catch { /* optional persistence */ }
  state = { ...current, pseudo: enabled, revision: current.revision + 1 }
  emit()
}

export function applyLocaleSnapshot(snapshot: LocaleSnapshot): void {
  const current = getI18nState()
  const preference = normalizeAppLanguage(snapshot.preference)
  const systemLocales = Array.isArray(snapshot.systemLocales) && snapshot.systemLocales.length > 0
    ? [...snapshot.systemLocales]
    : current.systemLocales
  const resolved = isSupportedLocale(snapshot.resolved)
    ? snapshot.resolved
    : resolveLocale(preference, systemLocales)
  const localeChanged = resolved !== current.resolved
  const sameSystems =
    systemLocales.length === current.systemLocales.length &&
    systemLocales.every((value, idx) => value === current.systemLocales[idx])
  if (!localeChanged && preference === current.preference && sameSystems) return

  state = {
    ...current,
    preference,
    resolved,
    systemLocales,
    revision: current.revision + 1
  }
  applyDocumentLang(resolved)
  if (localeChanged) {
    for (const hook of localeChangeHooks) {
      try { hook(resolved) } catch { /* isolate hook errors */ }
    }
  }
  emit()
}

/** Update preference locally (e.g. immediately after AppSettings loads/saves). */
export function applyLanguagePreference(preference: AppLanguage): void {
  const current = getI18nState()
  const normalized = normalizeAppLanguage(preference)
  const systemLocales = current.systemLocales.length > 0 ? current.systemLocales : browserSystemLocales()
  const resolved = resolveLocale(normalized, systemLocales)
  applyLocaleSnapshot({ preference: normalized, resolved, systemLocales: [...systemLocales] })
}

/** Subscribe to main-process locale broadcasts and hydrate the full snapshot. */
export function syncLocaleFromMain(): () => void {
  initI18n()
  const bridge = typeof window !== 'undefined'
    ? (window as { aether?: { i18n?: { getSnapshot?: () => Promise<LocaleSnapshot>; onChanged?: (cb: (s: LocaleSnapshot) => void) => () => void } } }).aether?.i18n
    : undefined
  if (!bridge) return () => {}
  let active = true
  const unsub = bridge.onChanged?.((snapshot) => {
    if (active) applyLocaleSnapshot(snapshot)
  })
  void bridge.getSnapshot?.().then((snapshot) => {
    if (active && snapshot) applyLocaleSnapshot(snapshot)
  }).catch(() => undefined)
  return () => {
    active = false
    unsub?.()
  }
}

export function subscribeI18n(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function onLocaleDidChange(hook: (locale: SupportedLocale) => void): () => void {
  localeChangeHooks.add(hook)
  return () => localeChangeHooks.delete(hook)
}

/** Register static or lazy namespace catalogs for feature-level migration in later phases. */
export function registerNamespaceMessages(
  namespace: string,
  catalogs: LocaleCatalogMap<MessageDictionary>
): void {
  for (const locale of ['zh-CN', 'zh-TW', 'en-US'] as const) {
    const entries = catalogs[locale]
    if (entries) Object.assign(mutableCatalogs[locale], entries)
  }
  loadedNamespaces.add(namespace)
  state = { ...getI18nState(), revision: getI18nState().revision + 1 }
  emit()
}

export function registerNamespaceLoader(
  namespace: string,
  loader: (locale: SupportedLocale) => Promise<MessageDictionary>
): void {
  namespaceLoaders.set(namespace, loader)
}

export async function ensureNamespaceLoaded(namespace: string, locale: SupportedLocale = getLocale()): Promise<void> {
  const key = `${namespace}:${locale}`
  if (loadedNamespaces.has(namespace) || loadedNamespaces.has(key)) return
  const loader = namespaceLoaders.get(namespace)
  if (!loader) return
  const dict = await loader(locale)
  Object.assign(mutableCatalogs[locale], dict)
  loadedNamespaces.add(key)
  state = { ...getI18nState(), revision: getI18nState().revision + 1 }
  emit()
}

/** Translate a registered core key (compile-time checked) or an extended namespace key. */
export function t(key: CoreMessageKey, params?: TranslationParams): string
export function t(key: string, params?: TranslationParams): string
export function t(key: string, params?: TranslationParams): string {
  const current = getI18nState()
  return translateFromCatalogs(mutableCatalogs, current.resolved, key, params, {
    pseudo: current.pseudo
  })
}
