import { useEffect, useState, type JSX } from 'react'
import { t as tr, useT } from '@renderer/core/i18n'
import type { UpdateSnapshot } from '@shared/updates'
import { Segmented, SettingsGroup, SettingsRow, Toggle } from './SettingsGroup'

type UpdateActionKey =
  | 'readStatus'
  | 'check'
  | 'openDownload'
  | 'download'
  | 'cancelDownload'
  | 'scheduleInstall'
  | 'restartInstall'
  | 'switchChannel'
  | 'savePrefs'

function updateStatus(
  { phase, targetVersion, receivedBytes, totalBytes, error, preferences, mode, checkedAt }: UpdateSnapshot,
  t: typeof tr
): string {
  const version = targetVersion ?? ''
  switch (phase) {
    case 'disabled': return error || t('settings.updates.status.disabled')
    case 'idle':
      if (mode === 'github-releases') return checkedAt ? t('settings.updates.status.upToDate') : t('settings.updates.status.notChecked')
      return t('settings.updates.status.noInfo')
    case 'checking': return t('settings.updates.status.checking')
    case 'available': return t('settings.updates.status.available', { version })
    case 'downloading': {
      const progress = totalBytes && totalBytes > 0
        ? `${Math.min(100, Math.floor(receivedBytes / totalBytes * 100))}%`
        : t('settings.updates.status.downloadedSize', { size: (receivedBytes / 1048576).toFixed(1) })
      return t('settings.updates.status.downloading', { version, progress })
    }
    case 'verifying': return t('settings.updates.status.verifying', { version })
    case 'ready': return t('settings.updates.status.ready', {
      version,
      installOnExitNote: preferences.installOnExit ? t('settings.updates.status.installOnExitNote') : '',
      error: error ?? ''
    })
    case 'deferred': return t('settings.updates.status.deferred', { version, detail: error ?? t('settings.updates.status.retryLater') })
    case 'preparing': return t('settings.updates.status.preparing', { version })
    case 'failed': return error || t('settings.updates.status.failed')
  }
}

export function UpdateSettingsView(): JSX.Element {
  const t = useT()
  const api = window.aether.updates
  const [snapshot, setSnapshot] = useState<UpdateSnapshot>()
  const [pending, setPending] = useState<UpdateActionKey>()
  const [failure, setFailure] = useState<{ kind: 'read' } | { kind: 'action'; action: UpdateActionKey }>()

  // Initial reads and long-running commands can resolve after a newer broadcast.
  function accept(next: UpdateSnapshot): void {
    setSnapshot(current => current && current.revision >= next.revision ? current : next)
  }

  useEffect(() => {
    let active = true
    const unsubscribe = api.onChanged(accept)
    void api.getSnapshot().then(next => {
      if (active) accept(next)
    }, () => {
      if (active) setFailure({ kind: 'read' })
    })
    return () => { active = false; unsubscribe() }
  }, [api])

  async function run(action: UpdateActionKey, request: () => Promise<UpdateSnapshot>): Promise<void> {
    setPending(action)
    setFailure(undefined)
    try {
      accept(await request())
    } catch {
      setFailure({ kind: 'action', action })
    } finally {
      setPending(current => current === action ? undefined : current)
    }
  }

  async function openDownload(): Promise<void> {
    setPending('openDownload')
    setFailure(undefined)
    try {
      await api.openDownload()
    } catch {
      setFailure({ kind: 'action', action: 'openDownload' })
    } finally {
      setPending(current => current === 'openDownload' ? undefined : current)
    }
  }

  const failureText = !failure ? undefined
    : failure.kind === 'read' ? t('settings.updates.error.readFailed')
    : t('settings.updates.error.actionFailed', { action: t(`settings.updates.action.${failure.action}`) })

  const phase = snapshot?.phase
  const isGithubReleases = snapshot?.mode === 'github-releases'
  const preferences = snapshot?.preferences
  const version = snapshot?.targetVersion
  const locked = !!pending || phase === 'disabled' || phase === 'checking' || phase === 'downloading'
    || phase === 'verifying' || phase === 'preparing'
  const options: ReadonlyArray<readonly ['autoCheck' | 'autoDownload' | 'installOnExit', string]> = isGithubReleases
    ? [['autoCheck', t('settings.updates.pref.autoCheck')]]
    : [
        ['autoCheck', t('settings.updates.pref.autoCheck')],
        ['autoDownload', t('settings.updates.pref.autoDownload')],
        ['installOnExit', t('settings.updates.pref.installOnExit')]
      ]

  return (
    <div className="settings-view settings-view--updates">
      <SettingsGroup title={t('settings.updates.group.desktop')}>
        <SettingsRow
          label={snapshot ? t('settings.updates.currentVersion', { version: snapshot.currentVersion }) : t('settings.updates.appVersion')}
          description={<span role="status">{snapshot ? updateStatus(snapshot, t) : failure ? null : t('settings.updates.loadingVersion')}</span>}
        >
          {!snapshot && failure && <button type="button" className="btn" disabled={!!pending} onClick={() => run('readStatus', api.getSnapshot)}>{t('settings.updates.retry')}</button>}
          {(phase === 'disabled' || phase === 'idle' || phase === 'failed' || phase === 'checking' || (isGithubReleases && phase === 'available')) && (
            <button type="button" className="btn" disabled={locked} onClick={() => run('check', api.check)}>{t('settings.updates.button.check')}</button>
          )}
          {isGithubReleases && phase === 'available' && snapshot?.releaseUrl && (
            <button type="button" className="btn btn--primary" disabled={locked} onClick={() => void openDownload()}>{t('settings.updates.button.openDownload')}</button>
          )}
          {!isGithubReleases && phase === 'available' && <button type="button" className="btn" disabled={locked} onClick={() => run('download', api.download)}>{t('settings.updates.button.download')}</button>}
          {(phase === 'downloading' || phase === 'verifying') && (
            <button type="button" className="btn" disabled={pending === 'cancelDownload'} onClick={() => run('cancelDownload', api.cancelDownload)}>{t('settings.updates.button.cancelDownload')}</button>
          )}
          {(phase === 'ready' || phase === 'deferred') && version && !preferences?.installOnExit && (
            <button type="button" className="btn" disabled={locked} onClick={() => run('scheduleInstall', () => api.install({ mode: 'on-exit', expectedVersion: version }))}>{t('settings.updates.button.installOnExit')}</button>
          )}
          {(phase === 'ready' || phase === 'deferred') && version && (
            <button type="button" className="btn" disabled={locked} onClick={() => run('restartInstall', () => api.install({ mode: 'restart', expectedVersion: version }))}>{t('settings.updates.button.restartAndInstall')}</button>
          )}
        </SettingsRow>
        {failureText && <SettingsRow label={<span role="alert">{failureText}</span>} />}
      </SettingsGroup>
      {preferences && phase !== 'disabled' && (
        <SettingsGroup title={t('settings.updates.group.preferences')}>
          {!isGithubReleases && (
            <SettingsRow label={t('settings.updates.channel.label')} description={t('settings.updates.channel.description')}>
              <Segmented
                ariaLabel={t('settings.updates.channel.label')}
                value={preferences.channel}
                options={[{ label: t('settings.updates.channel.stable'), value: 'stable' }, { label: t('settings.updates.channel.beta'), value: 'beta' }]}
                disabled={locked}
                onChange={channel => run('switchChannel', () => api.configure({ channel }))}
              />
            </SettingsRow>
          )}
          {options.map(([key, label]) => (
            <SettingsRow key={key} label={label} description={isGithubReleases ? t('settings.updates.githubCheckDesc') : undefined}>
              <Toggle label={label} checked={preferences[key]} disabled={locked}
                onChange={value => run('savePrefs', () => api.configure({ [key]: value }))} />
            </SettingsRow>
          ))}
        </SettingsGroup>
      )}
    </div>
  )
}
