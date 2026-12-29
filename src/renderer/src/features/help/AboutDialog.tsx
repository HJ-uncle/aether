import { useState, type JSX } from 'react'
import license from '../../../../../LICENSE?raw'
import brandIcon from '@renderer/assets/icon.png'
import { useT, t } from '@renderer/core/i18n'
import { executeCommand } from '@renderer/core/platform/commands'
import { toast } from '@renderer/core/toast'
import { openAppSettings } from '@renderer/features/settings/app-settings-navigation'
import { useUpdateState } from '@renderer/features/settings/use-update-snapshot'
import { Dialog } from '@renderer/ui/Dialog'
import { Icon } from '@renderer/ui/icons'
import type { UpdateSnapshot } from '@shared/updates'
import { closeHelpDialog } from './help-store'

const links = [
  ['aether.help.releases', 'help.cmd.releases'],
  ['aether.help.docs', 'help.about.docs'],
  ['aether.help.feedback', 'help.cmd.feedback'],
  ['aether.help.github', 'help.about.home']
] as const

type UpdateAction = 'check' | 'download' | 'openDownload' | 'settings' | 'releases' | 'wait'

function updateRow(snapshot: UpdateSnapshot): { status?: string; label: string; action: UpdateAction } {
  const { phase, targetVersion, checkedAt, totalBytes, receivedBytes, mode, releaseUrl } = snapshot
  const version = targetVersion ?? ''
  switch (phase) {
    case 'idle': return checkedAt
      ? { status: t('help.about.latest'), label: t('help.about.recheck'), action: 'check' }
      : { label: t('help.about.check'), action: 'check' }
    case 'checking': return { label: t('help.about.checking'), action: 'wait' }
    case 'disabled': return { status: t('help.about.disabled'), label: t('help.about.releases'), action: 'releases' }
    case 'available': {
      const status = t('help.about.available', { version })
      return mode === 'github-releases'
        ? { status, label: t('help.about.downloadPage'), action: releaseUrl ? 'openDownload' : 'releases' }
        : { status, label: t('help.about.download'), action: 'download' }
    }
    case 'downloading': {
      const progress = totalBytes && totalBytes > 0 ? ` · ${Math.min(100, Math.floor(receivedBytes * 100 / totalBytes))}%` : ''
      return { status: t('help.about.downloading', { version }) + progress, label: t('help.about.progress'), action: 'settings' }
    }
    case 'verifying': return { status: t('help.about.verifying'), label: t('help.about.progress'), action: 'settings' }
    case 'preparing': return { label: t('help.about.preparing'), action: 'wait' }
    case 'ready': return { status: t('help.about.ready'), label: t('help.about.details'), action: 'settings' }
    case 'deferred': return { status: t('help.about.deferred'), label: t('help.about.details'), action: 'settings' }
    case 'failed': return { status: snapshot.error || t('help.about.failed'), label: t('action.retry'), action: 'check' }
  }
}

function VersionRow(): JSX.Element {
  const tr = useT()
  const { snapshot, accept, failed, reload } = useUpdateState()
  const [pending, setPending] = useState(false)
  if (!snapshot) return <div className="about-version" role="status">
    {tr(failed ? 'help.about.readFailed' : 'help.about.loading')}
    {failed && <button type="button" className="btn" onClick={reload}>{tr('action.retry')}</button>}
  </div>
  const { currentVersion } = snapshot
  const { status, label, action } = updateRow(snapshot)
  async function run(): Promise<void> {
    if (action === 'settings') { closeHelpDialog(); openAppSettings('updates'); return }
    if (action === 'wait' || pending) return
    if (action === 'releases') { await executeCommand('aether.help.releases'); return }
    setPending(true)
    try {
      const api = window.aether.updates
      if (action === 'openDownload') await api.openDownload()
      else accept(await api[action]())
    } catch {
      toast.error(tr(action === 'check' ? 'help.about.failed' : action === 'download' ? 'help.about.downloadFailed' : 'help.cmd.linkFailed'))
    } finally { setPending(false) }
  }
  return <div className="about-version">
    <div className="about-version__info">
      <div className="about-version__number">
        {tr('help.about.version')} <strong>{currentVersion}</strong>
      </div>
      <div role="status">{status}</div>
    </div>
    <button type="button" className="btn btn--primary" disabled={action === 'wait' || (pending && action !== 'settings')} onClick={run}>{label}</button>
  </div>
}

export function AboutDialog(): JSX.Element {
  const tr = useT()
  const [showLicense, setShowLicense] = useState(false)
  return <>
    <Dialog title={tr('help.about.title')} width={468} className="modal--about" hideHeader open onClose={closeHelpDialog}>
      <button className="modal__close about-close" type="button" aria-label={tr('action.close')} onClick={closeHelpDialog}><Icon name="close" size={16} /></button>
      <div className="about-brand">
        <img src={brandIcon} width={64} height={64} alt="" draggable={false} />
        <h2>Aether</h2>
        <p>{tr('help.about.tagline')}</p>
      </div>
      <VersionRow />
      <div className="about-links">
        {links.map(([command, key]) => <button type="button" key={command} onClick={() => void executeCommand(command)}>
          {tr(key)}{command !== 'aether.help.docs' && <Icon name="open-in-new" size={12} />}
        </button>)}
      </div>
      <div className="about-copyright">© 2026 HJ-uncle <span aria-hidden="true">·</span>
        <button type="button" onClick={() => setShowLicense(true)}>{tr('help.about.license')}</button>
      </div>
    </Dialog>
    {showLicense && <Dialog title={tr('help.about.license')} width={560} onClose={() => setShowLicense(false)}>
      <pre className="about-license" tabIndex={0}>{license}</pre>
    </Dialog>}
  </>
}
