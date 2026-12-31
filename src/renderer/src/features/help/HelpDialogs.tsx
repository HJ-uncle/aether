import { useState, useSyncExternalStore, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { executeCommand } from '@renderer/core/platform/commands'
import { Dialog } from '@renderer/ui/Dialog'
import { AboutDialog } from './AboutDialog'
import { closeHelpDialog, getHelpDialogState, openDiagnosticsDialog, subscribeHelpDialogs } from './help-store'
import './help-dialog.css'

export function HelpDialogs(): JSX.Element | null {
  const t = useT()
  const [busy, setBusy] = useState(false)
  const state = useSyncExternalStore(subscribeHelpDialogs, getHelpDialogState)
  if (!state) return null
  if (state.kind === 'about') return <AboutDialog />
  const copy = (): void => {
    setBusy(true)
    void executeCommand('aether.help.copyDiagnostics').finally(() => setBusy(false))
  }
  return <Dialog title={t('help.diagnostics.title')} width={560} className="modal--help" open onClose={closeHelpDialog}
    footer={state.summary && <button type="button" className="btn btn--primary" disabled={busy} onClick={copy}>
      {t(busy ? 'action.copying' : 'help.cmd.copyDiagnostics')}
    </button>}>
    <p className="help-diagnostics__intro">{t('help.diagnostics.intro')}</p>
    {state.summary ? <pre className="help-diagnostics" tabIndex={0}>{state.summary}</pre>
      : state.failed ? <div role="alert">{t('help.cmd.diagnosticsReadFailed')} <button type="button" className="btn" onClick={openDiagnosticsDialog}>{t('action.retry')}</button></div>
        : <div role="status">{t('help.diagnostics.loading')}</div>}
  </Dialog>
}
