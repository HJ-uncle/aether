/**
 * Main-process i18n state and translator.
 *
 * Mirrors `src/main/graphics.ts`: resolves the effective UI locale from
 * persisted `settings.json` + OS preferred languages, notifies main-process
 * subscribers (e.g. tray menu) and broadcasts `IPC.event.localeChanged` to
 * renderer windows whenever the language preference changes.
 */
import { app } from 'electron'
import {
  resolveLocale,
  translateFromCatalogs,
  type LocaleCatalogMap,
  type LocaleSnapshot,
  type SupportedLocale,
  type TranslationParams
} from '../shared/i18n'
import zhCNMain from '../shared/i18n/messages/zh-CN/main.json'
import zhTWMain from '../shared/i18n/messages/zh-TW/main.json'
import enUSMain from '../shared/i18n/messages/en-US/main.json'
import { getSettings } from './settings-store'

export type MainMessageKey = keyof typeof zhCNMain & string

const MAIN_CATALOGS: LocaleCatalogMap<typeof zhCNMain> = {
  'zh-CN': zhCNMain,
  'zh-TW': zhTWMain,
  'en-US': enUSMain
}

const listeners = new Set<(snapshot: LocaleSnapshot) => void>()
let lastPublishedKey = ''

export function getSystemLocales(): string[] {
  const result: string[] = []
  try {
    const preferred = app?.getPreferredSystemLanguages?.()
    if (Array.isArray(preferred)) {
      for (const item of preferred) {
        if (typeof item === 'string' && item.trim() && !result.includes(item.trim())) {
          result.push(item.trim())
        }
      }
    }
  } catch { /* app may not be ready in early bootstrap or headless tests */ }
  try {
    const locale = app?.getLocale?.()
    if (typeof locale === 'string' && locale.trim() && !result.includes(locale.trim())) {
      result.push(locale.trim())
    }
  } catch { /* ignore */ }
  return result
}

export function getLocaleSnapshot(): LocaleSnapshot {
  let preference: ReturnType<typeof getSettings>['language'] = 'system'
  try {
    preference = getSettings().language
  } catch { /* app/settings-store may not be ready in early bootstrap or headless unit tests */ }
  const systemLocales = getSystemLocales()
  const resolved = resolveLocale(preference, systemLocales)
  return { preference, resolved, systemLocales }
}

export function getResolvedMainLocale(): SupportedLocale {
  return getLocaleSnapshot().resolved
}

export function tMain(key: MainMessageKey, params?: TranslationParams): string {
  return translateFromCatalogs(MAIN_CATALOGS, getResolvedMainLocale(), key, params)
}

export function onLocaleChanged(listener: (snapshot: LocaleSnapshot) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function publishLocaleSnapshot(): LocaleSnapshot {
  const snapshot = getLocaleSnapshot()
  const key = `${snapshot.preference}|${snapshot.resolved}|${snapshot.systemLocales.join(',')}`
  if (key === lastPublishedKey) return snapshot
  lastPublishedKey = key
  for (const listener of listeners) {
    try {
      listener(snapshot)
    } catch (error) {
      console.error('[i18n] locale listener failed:', error)
    }
  }
  return snapshot
}
