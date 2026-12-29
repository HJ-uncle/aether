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

export type CoreMessages =
  typeof zhCNCommon &
  typeof zhCNSettings &
  typeof zhCNApp &
  typeof zhCNSessions &
  typeof zhCNComposer &
  typeof zhCNInteractions &
  typeof zhCNConversation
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
    ...zhCNConversation
  },
  'zh-TW': { ...zhTWCommon, ...zhTWSettings },
  'en-US': {
    ...enUSCommon,
    ...enUSSettings,
    ...enUSApp,
    ...enUSSessions,
    ...enUSComposer,
    ...enUSInteractions,
    ...enUSConversation
  }
}

const loadedNamespaces = new Set<string>([
  'common',
  'settings',
  'app',
  'sessions',
  'composer',
  'interactions',
  'conversation'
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
