/**
 * Shared internationalization locale definitions and BCP-47 resolution.
 *
 * Pure and zero-dependency so both the Electron main process, preload bridge,
 * and renderer share identical locale normalization and fallback rules.
 */

export const SUPPORTED_LOCALES = ['zh-CN', 'zh-TW', 'en-US'] as const
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number]

export const APP_LANGUAGES = ['system', ...SUPPORTED_LOCALES] as const
export type AppLanguage = (typeof APP_LANGUAGES)[number]

export const DEFAULT_LOCALE: SupportedLocale = 'zh-CN'
export const FALLBACK_LOCALE: SupportedLocale = 'en-US'

/** Endonyms stay in their native script regardless of the active UI language. */
export const LANGUAGE_ENDONYMS: Readonly<Record<SupportedLocale, string>> = {
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  'en-US': 'English'
}

export interface LocaleSnapshot {
  preference: AppLanguage
  resolved: SupportedLocale
  systemLocales: string[]
}

const SUPPORTED_SET: ReadonlySet<string> = new Set(SUPPORTED_LOCALES)

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return typeof value === 'string' && SUPPORTED_SET.has(value)
}

export function isAppLanguage(value: unknown): value is AppLanguage {
  return value === 'system' || isSupportedLocale(value)
}

/** Map any BCP-47 / POSIX locale tag (e.g. zh_Hant_HK, en-GB) to a supported UI locale. */
export function matchSupportedLocale(tag: string | null | undefined): SupportedLocale | null {
  if (typeof tag !== 'string') return null
  const normalized = tag.trim().replace(/_/g, '-').toLowerCase()
  if (!normalized) return null

  if (normalized === 'zh-cn' || normalized === 'zh-sg' || normalized === 'zh' || normalized.startsWith('zh-hans')) {
    return 'zh-CN'
  }
  if (
    normalized === 'zh-tw' ||
    normalized === 'zh-hk' ||
    normalized === 'zh-mo' ||
    normalized.startsWith('zh-hant')
  ) {
    return 'zh-TW'
  }
  if (normalized.startsWith('zh-')) {
    return 'zh-CN'
  }
  if (normalized === 'en' || normalized.startsWith('en-')) {
    return 'en-US'
  }
  return null
}

/**
 * Locales exposed to users today. `zh-TW` remains a partial overlay and is
 * temporarily hidden/mapped to `zh-CN` until its translation coverage is complete.
 */
export const SELECTABLE_LOCALES = ['zh-CN', 'en-US'] as const
export type SelectableLocale = (typeof SELECTABLE_LOCALES)[number]

const toSelectableLocale = (locale: SupportedLocale): SupportedLocale =>
  locale === 'zh-TW' ? DEFAULT_LOCALE : locale

/** Normalize persisted or external language preferences without throwing on legacy/unknown values. */
export function normalizeAppLanguage(value: unknown): AppLanguage {
  if (value === 'system') return 'system'
  if (isSupportedLocale(value)) return toSelectableLocale(value)
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase()
    if (trimmed === 'system' || trimmed === 'auto') return 'system'
    const matched = matchSupportedLocale(trimmed)
    if (matched) return toSelectableLocale(matched)
  }
  return 'system'
}

/**
 * Resolve the effective UI locale from user preference and OS language list.
 *
 * - Explicit user selection always wins (incomplete `zh-TW` falls back to `zh-CN`).
 * - `'system'` walks `systemLanguages` in preference order; the first match wins.
 * - When the OS reports languages none of which are supported (e.g. `fr-FR`),
 *   fall back to `en-US` (international default).
 * - When no OS locale could be probed (empty list), fall back to `zh-CN`.
 */
export function resolveLocale(
  preference: AppLanguage,
  systemLanguages: readonly string[] = []
): SupportedLocale {
  if (preference !== 'system') return toSelectableLocale(preference)
  const candidates = systemLanguages.filter((item) => typeof item === 'string' && item.trim().length > 0)
  if (candidates.length === 0) return DEFAULT_LOCALE
  for (const tag of candidates) {
    const matched = matchSupportedLocale(tag)
    if (matched) return toSelectableLocale(matched)
  }
  return FALLBACK_LOCALE
}

/** Ordered fallback lookup chain for message keys. */
export function localeFallbackChain(locale: SupportedLocale): readonly SupportedLocale[] {
  const chain: SupportedLocale[] = [locale]
  if (!chain.includes(FALLBACK_LOCALE)) chain.push(FALLBACK_LOCALE)
  if (!chain.includes(DEFAULT_LOCALE)) chain.push(DEFAULT_LOCALE)
  return chain
}

/** Monaco 0.56 bundles English as built-in default (null = do not import extra NLS pack). */
export function monacoNlsLocale(locale: SupportedLocale): 'zh-cn' | 'zh-tw' | null {
  if (locale === 'zh-CN') return 'zh-cn'
  if (locale === 'zh-TW') return 'zh-tw'
  return null
}

/** Locale string understood by typescript-language-server / tsserver. */
export function tsLspLocale(locale: SupportedLocale): string {
  if (locale === 'zh-CN') return 'zh-CN'
  if (locale === 'zh-TW') return 'zh-TW'
  return 'en'
}
