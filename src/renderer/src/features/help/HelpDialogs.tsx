import { useState, useSyncExternalStore, type JSX } from 'react'
import { formatApplicationDiagnostics } from '@shared/application-diagnostics'
import { toast } from '@renderer/core/toast'
import { Dialog } from '@renderer/ui/Dialog'
import { closeHelpDialog, getHelpDialogState, subscribeHelpDialogs } from './help-store'
import { useT } from '@renderer/core/i18n'
import './help-dialog.css'

function CopyButton({ content, label }: { content: string; label: string }): JSX.Element {
  const t = useT()
  const [busy, setBusy] = useState(false)
  return <button type="button" className="btn btn--primary" disabled={busy} onClick={() => {
    setBusy(true)
    void navigator.clipboard.writeText(content)
      .then(() => toast.success(t('action.copiedToClipboard')), error => toast.error(error instanceof Error ? error.message : t('action.copyFailed')))
      .finally(() => setBusy(false))
  }}>{busy ? t('action.copying') : label}</button>
}

/** ApplicationShell owns this host. Commands only publish state to this store. */
export function HelpDialogs(): JSX.Element | null {
  const t = useT()
  const state = useSyncExternalStore(subscribeHelpDialogs, getHelpDialogState)
  if (!state) return null
  const summary = state.diagnostics ? formatApplicationDiagnostics(state.diagnostics) : null
  return <Dialog title={t('help.about.title')} width={560} className="modal--help" open onClose={closeHelpDialog}
    footer={summary ? <CopyButton content={summary} label={t('help.about.copyDiagnostics')} /> : undefined}>
    <p className="help-about__intro">{t('help.about.intro')}</p>
    {summary ? <pre className="help-diagnostics">{summary}</pre> : <p className="help-about__status">{state.error ?? t('help.about.loading')}</p>}
  </Dialog>
}
