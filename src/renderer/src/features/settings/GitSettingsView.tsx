import { useSyncExternalStore, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { SettingsGroup, SettingsRow, Toggle } from './SettingsGroup'
import {
  DEFAULT_GIT_AUTO_FETCH,
  DEFAULT_GIT_AUTO_FETCH_INTERVAL_MS,
  getGitPreferences,
  onGitPreferencesChanged,
  setGitAutoFetch,
  setGitAutoFetchIntervalMs
} from '@renderer/core/git/git-pref'
import './settings-pages.css'

export function GitSettingsView(): JSX.Element {
  const t = useT()
  const preferences = useSyncExternalStore(onGitPreferencesChanged, getGitPreferences)
  const intervalMinutes = Math.round(preferences.autoFetchIntervalMs / 60000)

  return (
    <div className="settings-view settings-view--git">
      <SettingsGroup title={null} ariaLabel={t('settings.git.groupAria')} footer={t('settings.git.footer')}>
        <SettingsRow label={t('settings.git.autoFetch.label')} description={t('settings.git.autoFetch.description')}>
          <Toggle checked={preferences.autoFetch} label={t('settings.git.autoFetch.label')} onChange={setGitAutoFetch} />
        </SettingsRow>
        <SettingsRow label={t('settings.git.interval.label')} description={t('settings.git.interval.description')}>
          <div className="settings-inline-control">
            <input
              className="field__input settings-number-input"
              type="number"
              min={1}
              max={60}
              step={1}
              value={intervalMinutes}
              aria-label={t('settings.git.interval.aria')}
              onChange={(event) => setGitAutoFetchIntervalMs(Number(event.target.value) * 60000)}
            />
            <span className="settings-unit">{t('settings.git.interval.unit')}</span>
          </div>
        </SettingsRow>
        <div className="settings-card-footer">
          <button
            type="button"
            className="btn"
            onClick={() => {
              setGitAutoFetch(DEFAULT_GIT_AUTO_FETCH)
              setGitAutoFetchIntervalMs(DEFAULT_GIT_AUTO_FETCH_INTERVAL_MS)
            }}
          >
            {t('settings.git.reset')}
          </button>
        </div>
      </SettingsGroup>
    </div>
  )
}
