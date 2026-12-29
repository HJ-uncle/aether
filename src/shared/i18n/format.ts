/**
 * Zero-dependency message formatting, plural selection, fallback chain, and
 * development pseudo-localization helper.
 */
import { localeFallbackChain, type SupportedLocale } from './locales'

export type MessageDictionary = Readonly<Record<string, string>>
export type LocaleCatalogMap<T extends MessageDictionary = MessageDictionary> = Readonly<
  Partial<Record<SupportedLocale, Partial<T>>>
>
export type TranslationParams = Readonly<Record<string, string | number | boolean | null | undefined>>

const pluralRulesCache = new Map<SupportedLocale, Intl.PluralRules>()

function getPluralRules(locale: SupportedLocale): Intl.PluralRules | null {
  const cached = pluralRulesCache.get(locale)
  if (cached) return cached
  try {
    const rules = new Intl.PluralRules(locale)
    pluralRulesCache.set(locale, rules)
    return rules
  } catch {
    return null
  }
}

/** Replace `{name}` placeholders without throwing on missing or extra parameters. */
export function interpolateMessage(template: string, params?: TranslationParams): string {
  if (!params) return template
  return template.replace(/\{([a-zA-Z0-9_.-]+)\}/g, (match, token: string) => {
    if (!Object.prototype.hasOwnProperty.call(params, token)) return match
    const value = params[token]
    return value === null || value === undefined ? '' : String(value)
  })
}

const PSEUDO_MAP: Readonly<Record<string, string>> = {
  a: 'à', b: 'ƀ', c: 'ç', d: 'ð', e: 'é', f: 'ƒ', g: 'ĝ', h: 'ĥ', i: 'î',
  j: 'ĵ', k: 'ķ', l: 'ļ', m: 'ɱ', n: 'ñ', o: 'ô', p: 'þ', q: 'ǫ', r: 'ŕ',
  s: 'š', t: 'ţ', u: 'û', v: 'ṽ', w: 'ŵ', x: 'ẋ', y: 'ÿ', z: 'ž',
  A: 'À', B: 'Ɓ', C: 'Ç', D: 'Ð', E: 'É', F: 'Ƒ', G: 'Ĝ', H: 'Ĥ', I: 'Î',
  J: 'Ĵ', K: 'Ķ', L: 'Ļ', M: 'Ṁ', N: 'Ñ', O: 'Ô', P: 'Þ', Q: 'Ǫ', R: 'Ŕ',
  S: 'Š', T: 'Ţ', U: 'Û', V: 'Ṽ', W: 'Ŵ', X: 'Ẋ', Y: 'Ÿ', Z: 'Ž'
}

/**
 * Pseudo-localize a rendered string while keeping `{placeholders}` intact.
 * Adds ~35% length expansion and brackets so truncation/overflow and missed
 * hardcoded strings stand out immediately during layout verification.
 */
export function toPseudoLocale(input: string): string {
  if (!input) return input
  let transformed = ''
  let index = 0
  let visibleChars = 0
  while (index < input.length) {
    if (input[index] === '{') {
      const end = input.indexOf('}', index + 1)
      if (end > index) {
        transformed += input.slice(index, end + 1)
        index = end + 1
        continue
      }
    }
    const ch = input[index]
    transformed += PSEUDO_MAP[ch] ?? ch
    if (!/\s/.test(ch)) visibleChars++
    index++
  }
  const padCount = Math.max(2, Math.ceil(visibleChars * 0.35))
  const pad = '·'.repeat(padCount)
  return `[${transformed} ${pad}]`
}

function pickTemplate(
  dict: Readonly<Record<string, string | undefined>>,
  key: string,
  locale: SupportedLocale,
  params?: TranslationParams
): string | undefined {
  const count = params?.count
  if (typeof count === 'number' && Number.isFinite(count)) {
    if (count === 0 && typeof dict[`${key}_zero`] === 'string') {
      return dict[`${key}_zero`]
    }
    const category = getPluralRules(locale)?.select(count)
    if (category && typeof dict[`${key}_${category}`] === 'string') {
      return dict[`${key}_${category}`]
    }
    if (typeof dict[`${key}_other`] === 'string') {
      return dict[`${key}_other`]
    }
  }
  const exact = dict[key]
  return typeof exact === 'string' ? exact : undefined
}

export interface TranslateOptions {
  pseudo?: boolean
}

/**
 * Translate a key using the locale fallback chain (`locale -> en-US -> zh-CN -> key`).
 * Never throws; always returns a displayable string.
 */
export function translateFromCatalogs<T extends MessageDictionary>(
  catalogs: LocaleCatalogMap<T>,
  locale: SupportedLocale,
  key: keyof T & string,
  params?: TranslationParams,
  options?: TranslateOptions
): string {
  let template: string | undefined
  for (const candidate of localeFallbackChain(locale)) {
    const dict = catalogs[candidate] as Readonly<Record<string, string | undefined>> | undefined
    if (!dict) continue
    template = pickTemplate(dict, key, candidate, params)
    if (template !== undefined) break
  }
  if (template === undefined) return key
  const rendered = interpolateMessage(template, params)
  return options?.pseudo ? toPseudoLocale(rendered) : rendered
}
