/**
 * Locale-aware Intl formatters with per-locale caching.
 *
 * Replaces scattered hardcoded `'zh-CN'` / `'en-US'` `Intl.*` and `toLocaleString`
 * calls so dates, numbers, and alphabetical sorting follow the active UI locale.
 */
import type { SupportedLocale } from '@shared/i18n'
import { getLocale, onLocaleDidChange } from './store'

const numberFormatCache = new Map<string, Intl.NumberFormat>()
const dateTimeFormatCache = new Map<string, Intl.DateTimeFormat>()
const collatorCache = new Map<string, Intl.Collator>()

onLocaleDidChange(() => {
  numberFormatCache.clear()
  dateTimeFormatCache.clear()
  collatorCache.clear()
})

function optionsKey(locale: string, options?: object): string {
  if (!options) return locale
  const entries = Object.entries(options)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `${locale}:${JSON.stringify(entries)}`
}

export function getNumberFormatter(
  options?: Intl.NumberFormatOptions,
  locale: SupportedLocale = getLocale()
): Intl.NumberFormat {
  const key = optionsKey(locale, options)
  let formatter = numberFormatCache.get(key)
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, options)
    numberFormatCache.set(key, formatter)
  }
  return formatter
}

export function formatNumber(
  value: number,
  options?: Intl.NumberFormatOptions,
  locale: SupportedLocale = getLocale()
): string {
  return getNumberFormatter(options, locale).format(value)
}

export function formatInteger(value: number, locale: SupportedLocale = getLocale()): string {
  return formatNumber(value, { maximumFractionDigits: 0 }, locale)
}

export function getDateTimeFormatter(
  options?: Intl.DateTimeFormatOptions,
  locale: SupportedLocale = getLocale()
): Intl.DateTimeFormat {
  const key = optionsKey(locale, options)
  let formatter = dateTimeFormatCache.get(key)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options)
    dateTimeFormatCache.set(key, formatter)
  }
  return formatter
}

export function formatDateTime(
  value: number | Date,
  options?: Intl.DateTimeFormatOptions,
  locale: SupportedLocale = getLocale()
): string {
  try {
    return getDateTimeFormatter(options, locale).format(value)
  } catch {
    const { timeZone: _ignored, ...fallbackOptions } = options ?? {}
    return getDateTimeFormatter(
      Object.keys(fallbackOptions).length ? fallbackOptions : undefined,
      locale
    ).format(value)
  }
}

export function formatTime(
  value: number | Date,
  options: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false },
  locale: SupportedLocale = getLocale()
): string {
  return formatDateTime(value, options, locale)
}

export function getLocaleCollator(
  options?: Intl.CollatorOptions,
  locale: SupportedLocale = getLocale()
): Intl.Collator {
  const key = optionsKey(locale, options)
  let collator = collatorCache.get(key)
  if (!collator) {
    collator = new Intl.Collator(locale, options)
    collatorCache.set(key, collator)
  }
  return collator
}

export function compareLocaleText(
  left: string,
  right: string,
  options?: Intl.CollatorOptions,
  locale: SupportedLocale = getLocale()
): number {
  return getLocaleCollator(options, locale).compare(left, right)
}
