/**
 * Dynamic Monaco Editor NLS loader.
 *
 * Monaco 0.56 registers menus and command labels during module evaluation by
 * reading `globalThis._VSCODE_NLS_MESSAGES`. Loading the active language pack
 * before Monaco evaluates avoids bundling all locales eagerly and lets English
 * use Monaco's built-in strings cleanly.
 */
import { monacoNlsLocale, type SupportedLocale } from '@shared/i18n'
import { getLocale } from './store'

let monacoEvaluated = false
let monacoEvaluatedLocale: SupportedLocale | null = null

/** Load the matching Monaco NLS bundle prior to importing `monaco-editor`. */
export async function loadMonacoNls(locale: SupportedLocale): Promise<void> {
  if (monacoEvaluated) return
  const pack = monacoNlsLocale(locale)
  if (pack === 'zh-cn') {
    await import('monaco-editor/nls/lang/zh-cn')
  } else if (pack === 'zh-tw') {
    await import('monaco-editor/nls/lang/zh-tw')
  } else {
    delete (globalThis as { _VSCODE_NLS_MESSAGES?: unknown })._VSCODE_NLS_MESSAGES
  }
}

/** Called once from `monaco-setup.ts` when Monaco actually evaluates. */
export function markMonacoEvaluated(): void {
  if (monacoEvaluated) return
  monacoEvaluated = true
  monacoEvaluatedLocale = getLocale()
}

export function isMonacoReloadRequired(activeLocale: SupportedLocale = getLocale()): boolean {
  return monacoEvaluated && monacoEvaluatedLocale !== null && monacoEvaluatedLocale !== activeLocale
}
