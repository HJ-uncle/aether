import { t } from '../i18n'
export interface WorkbenchOwner {
  source: number
  sessionId: string | null
  mode: 'work' | 'code'
  enabled: boolean
}

/** Foreground mode is presentation state; the mounted session still owns its bridge. */
export function isWorkbenchOwnerCurrent(owner: WorkbenchOwner, latest: WorkbenchOwner, source: number, disposed: boolean): boolean {
  return !disposed && latest.enabled && owner.source === source && owner.source === latest.source &&
    owner.sessionId === latest.sessionId && owner.mode === latest.mode
}

export function deferredSessionPreview(path: string): Record<string, unknown> {
  return { path, opened: true, foreground: false, readStatus: 'not-confirmed', renderStatus: 'deferred-until-visible', visualVerification: false,
    message: t('core.workbench.backgroundPreviewQueued') }
}
