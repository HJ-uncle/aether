import { useSyncExternalStore } from 'react'
import { getI18nState, subscribeI18n, t, type RendererI18nState } from './store'

export interface UseI18nResult extends RendererI18nState {
  locale: RendererI18nState['resolved']
  t: typeof t
}

/** React hook that re-renders subscribers when the active UI locale or catalog changes. */
export function useI18n(): UseI18nResult {
  const snapshot = useSyncExternalStore(subscribeI18n, getI18nState, getI18nState)
  return {
    ...snapshot,
    locale: snapshot.resolved,
    t
  }
}

export function useT(): typeof t {
  useSyncExternalStore(subscribeI18n, getI18nState, getI18nState)
  return t
}
