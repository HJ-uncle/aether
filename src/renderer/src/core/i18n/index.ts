export {
  APP_LANGUAGES,
  DEFAULT_LOCALE,
  FALLBACK_LOCALE,
  LANGUAGE_ENDONYMS,
  SUPPORTED_LOCALES,
  isAppLanguage,
  isSupportedLocale,
  normalizeAppLanguage,
  resolveLocale,
  tsLspLocale,
  type AppLanguage,
  type LocaleSnapshot,
  type SupportedLocale
} from '@shared/i18n'

export {
  applyLanguagePreference,
  applyLocaleSnapshot,
  ensureNamespaceLoaded,
  getI18nState,
  getLanguagePreference,
  getLocale,
  initI18n,
  isPseudoLocaleEnabled,
  onLocaleDidChange,
  registerNamespaceLoader,
  registerNamespaceMessages,
  setPseudoLocaleEnabled,
  subscribeI18n,
  syncLocaleFromMain,
  t,
  type CoreMessageKey,
  type CoreMessages,
  type RendererI18nState
} from './store'

export { useI18n, useT, type UseI18nResult } from './react'

export {
  compareLocaleText,
  formatDateTime,
  formatInteger,
  formatNumber,
  formatTime,
  getDateTimeFormatter,
  getLocaleCollator,
  getNumberFormatter
} from './formatters'

export { isMonacoReloadRequired, loadMonacoNls, markMonacoEvaluated } from './monaco-nls'
