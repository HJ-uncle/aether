/**
 * Pure Node main-process translation catalog and resolver hook (zero `electron` imports).
 *
 * Shared between Electron's main process (`src/main/i18n.ts`), `settings-store.ts`,
 * and pure-Node worker entries such as `background-utility.ts`.
 * - In the main process, `src/main/i18n.ts` registers a live locale resolver.
 * - In `utilityProcess` / pure-Node workers, main pushes locale updates via
 *   `setMainLocaleFallback(...)` over the control port.
 */
import {
  DEFAULT_LOCALE,
  isSupportedLocale,
  translateFromCatalogs,
  type LocaleCatalogMap,
  type SupportedLocale,
  type TranslationParams
} from '../shared/i18n'
import zhCNMain from '../shared/i18n/messages/zh-CN/main.json'
import zhTWMain from '../shared/i18n/messages/zh-TW/main.json'
import enUSMain from '../shared/i18n/messages/en-US/main.json'

export type MainMessageKey = keyof typeof zhCNMain & string

export const MAIN_CATALOGS: LocaleCatalogMap<typeof zhCNMain> = {
  'zh-CN': zhCNMain,
  'zh-TW': zhTWMain,
  'en-US': enUSMain
}

let fallbackLocale: SupportedLocale = DEFAULT_LOCALE
let localeResolver: (() => SupportedLocale) | null = null

export function setMainLocaleFallback(locale: SupportedLocale): void {
  if (isSupportedLocale(locale)) {
    fallbackLocale = locale
  }
}

export function getMainLocaleFallback(): SupportedLocale {
  return fallbackLocale
}

export function registerMainLocaleResolver(resolver: (() => SupportedLocale) | null): void {
  localeResolver = resolver
}

export function translateMain(
  key: MainMessageKey,
  params?: TranslationParams,
  locale?: SupportedLocale
): string {
  const effective = locale ?? (localeResolver ? localeResolver() : fallbackLocale)
  return translateFromCatalogs(MAIN_CATALOGS, effective, key, params)
}
