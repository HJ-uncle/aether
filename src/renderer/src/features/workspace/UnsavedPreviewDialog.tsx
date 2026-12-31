import { useSyncExternalStore, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { Dialog } from '@renderer/ui/Dialog'
import {
  formatUnsavedFileSummary,
  getUnsavedPreviewDialogState,
  resolveUnsavedPreviewDialog,
  subscribeUnsavedPreviewDialog
} from './unsaved-preview-guard'

export function UnsavedPreviewDialog(): JSX.Element | null {
  const t = useT()
  const state = useSyncExternalStore(subscribeUnsavedPreviewDialog, getUnsavedPreviewDialogState)
  if (!state) return null
  const isSwitch = state.kind === 'switch-session'
  const actionLabel = isSwitch ? t('workspace.unsaved.actionSwitch') : t('workspace.unsaved.actionClose')
  const prompt = isSwitch
    ? t('workspace.unsaved.promptSwitchSession')
    : state.kind === 'close-tab'
      ? t('workspace.unsaved.promptCloseTab')
      : t('workspace.unsaved.promptClosePanel')
  const { visible, extraCount } = formatUnsavedFileSummary(state.files.map(file => file.name), 5)

  return <Dialog
    open
    title={t('workspace.unsaved.title', { count: state.files.length })}
    width={440}
    closeDisabled={state.saving}
    onClose={() => { if (!state.saving) void resolveUnsavedPreviewDialog('cancel') }}
    footer={<>
      <button type="button" className="btn btn--ghost" disabled={state.saving}
        onClick={() => void resolveUnsavedPreviewDialog('cancel')}>{t('workspace.unsaved.cancel')}</button>
      <button type="button" className="btn btn--ghost" disabled={state.saving}
        onClick={() => void resolveUnsavedPreviewDialog('discard')}>{t('workspace.unsaved.discardAndAction', { action: actionLabel })}</button>
      <button type="button" className="btn btn--primary" disabled={state.saving}
        onClick={() => void resolveUnsavedPreviewDialog('save')}>{state.saving ? t('workspace.unsaved.saving') : t('workspace.unsaved.saveAndAction', { action: actionLabel })}</button>
    </>}
  >
    <p>{prompt}</p>
    <ul className="work-code-preview__unsaved-list">
      {visible.map((name, index) => <li key={`${name}:${index}`}>{name}</li>)}
      {extraCount > 0 ? <li>{t('workspace.unsaved.moreFiles', { count: state.files.length })}</li> : null}
    </ul>
    {state.error ? <p className="work-code-preview__unsaved-error" role="alert">{state.error}</p> : null}
  </Dialog>
}
