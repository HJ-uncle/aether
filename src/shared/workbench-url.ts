/** Workbench privileges belong to one document, not every URL in its window.
 * Hash and query changes retain that document; sibling paths and credentials
 * do not. Keep this check usable by both the main process and trusted preload. */
import { isSupportedLocale, type SupportedLocale } from './i18n/locales'

export const WORKBENCH_ENTRY_ARG_PREFIX = '--aether-workbench-entry-url='
export const WORKBENCH_DEV_INSTANCE_ARG = '--aether-dev-instance=1'
export const WORKBENCH_LOCALE_ARG_PREFIX = '--aether-locale='

export interface WorkbenchPreloadArgs {
  entryUrl: string | null
  isDevInstance: boolean
  initialLocale: SupportedLocale | null
}

export function parseWorkbenchPreloadArgs(argv: readonly string[]): WorkbenchPreloadArgs {
  let entryUrl: string | null = null
  let isDevInstance = false
  let initialLocale: SupportedLocale | null = null
  for (const arg of argv) {
    if (arg.startsWith(WORKBENCH_ENTRY_ARG_PREFIX)) {
      const value = arg.slice(WORKBENCH_ENTRY_ARG_PREFIX.length)
      if (value) entryUrl = value
    } else if (arg === WORKBENCH_DEV_INSTANCE_ARG) {
      isDevInstance = true
    } else if (arg.startsWith(WORKBENCH_LOCALE_ARG_PREFIX)) {
      const value = arg.slice(WORKBENCH_LOCALE_ARG_PREFIX.length)
      if (isSupportedLocale(value)) initialLocale = value
    }
  }
  return { entryUrl, isDevInstance, initialLocale }
}

export function isTrustedPreloadDocument(
  isMainFrame: boolean,
  actualUrl: string,
  args: Pick<WorkbenchPreloadArgs, 'entryUrl'>
): boolean {
  return isMainFrame && Boolean(args.entryUrl) && isTrustedWorkbenchUrl(actualUrl, args.entryUrl!)
}

export function isTrustedWorkbenchUrl(actual: string, expected: string): boolean {
  try {
    const target = new URL(actual), entry = new URL(expected)
    return ['file:', 'http:', 'https:'].includes(entry.protocol) &&
      !target.username && !target.password && !entry.username && !entry.password &&
      target.protocol === entry.protocol && target.host === entry.host && target.pathname === entry.pathname
  } catch { return false }
}
