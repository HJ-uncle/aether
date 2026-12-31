import { t } from '../i18n'
export interface WorkbenchOwner {
  source: number
  sessionId: string | null
  enabled: boolean
}

/** Mounted session owns its workbench bridge across source/session transitions. */
export function isWorkbenchOwnerCurrent(owner: WorkbenchOwner, latest: WorkbenchOwner, source: number, disposed: boolean): boolean {
  return !disposed && latest.enabled && owner.source === source && owner.source === latest.source &&
    owner.sessionId === latest.sessionId
}

export function deferredSessionPreview(path: string): Record<string, unknown> {
  return { path, opened: true, foreground: false, readStatus: 'not-confirmed', renderStatus: 'deferred-until-visible', visualVerification: false,
    message: t('core.workbench.backgroundPreviewQueued') }
}
