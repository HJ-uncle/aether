import type { JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { SettingsGroup, SettingsRow, Toggle } from './SettingsGroup'
import {
  DEFAULT_TERMINAL_PREFERENCES,
  resetTerminalPreferences,
  setTerminalPreferences,
  useTerminalPreferences
} from '@renderer/features/terminal/terminal-preferences'
import './settings-pages.css'
import './terminal-settings.css'

export function TerminalSettingsView(): JSX.Element {
  const t = useT()
  const preferences = useTerminalPreferences()
  return (
    <div className="settings-view settings-view--terminal">
      <SettingsGroup title={t('settings.terminal.groupTitle')} footer={t('settings.terminal.footer')}>
        <SettingsRow label={t('settings.terminal.fontFamily.label')} description={t('settings.terminal.fontFamily.description')}>
          <input
            className="field__input terminal-settings__font"
            aria-label={t('settings.terminal.fontFamily.aria')}
            value={preferences.fontFamily}
            onChange={(event) => setTerminalPreferences({ fontFamily: event.target.value })}
          />
        </SettingsRow>
        <SettingsRow label={t('settings.terminal.fontSize.label')} description={t('settings.terminal.fontSize.description')}>
          <input
            className="field__input terminal-settings__number"
            type="number"
            min={8}
            max={32}
            aria-label={t('settings.terminal.fontSize.aria')}
            value={preferences.fontSize}
            onChange={(event) => setTerminalPreferences({ fontSize: Number(event.target.value) })}
          />
        </SettingsRow>
        <SettingsRow label={t('settings.terminal.lineHeight.label')} description={t('settings.terminal.lineHeight.description')}>
          <input
            className="field__input terminal-settings__number"
            type="number"
            min={1}
            max={2.5}
            step={0.05}
            aria-label={t('settings.terminal.lineHeight.aria')}
            value={preferences.lineHeight}
            onChange={(event) => setTerminalPreferences({ lineHeight: Number(event.target.value) })}
          />
        </SettingsRow>
        <SettingsRow label={t('settings.terminal.cursorBlink.label')} description={t('settings.terminal.cursorBlink.description')}>
          <Toggle checked={preferences.cursorBlink} label={t('settings.terminal.cursorBlink.label')} onChange={(cursorBlink) => setTerminalPreferences({ cursorBlink })} />
        </SettingsRow>
        <SettingsRow label={t('settings.terminal.scrollback.label')} description={t('settings.terminal.scrollback.description')}>
          <input
            className="field__input terminal-settings__number"
            type="number"
            min={500}
            max={50000}
            step={500}
            aria-label={t('settings.terminal.scrollback.label')}
            value={preferences.scrollback}
            onChange={(event) => setTerminalPreferences({ scrollback: Number(event.target.value) })}
          />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup title={t('settings.terminal.preview.title')} ariaLabel={t('settings.terminal.preview.groupAria')}>
        <div className="terminal-settings__preview-wrap">
          <pre
            className="terminal-settings__preview"
            aria-label={t('settings.terminal.preview.aria')}
            style={{
              fontFamily: preferences.fontFamily,
              fontSize: preferences.fontSize,
              lineHeight: preferences.lineHeight
            }}
          >
            {'$ npm run typecheck:web\n✓ 0 errors · ready in 1.8s\n$ '}
            <span className={`terminal-settings__cursor${preferences.cursorBlink ? ' is-blink' : ''}`} aria-hidden="true">▌</span>
          </pre>
        </div>
      </SettingsGroup>
      <div className="settings-view__actions">
        <button type="button" className="btn" onClick={resetTerminalPreferences}>
          {t('settings.terminal.reset', { fontSize: DEFAULT_TERMINAL_PREFERENCES.fontSize })}
        </button>
      </div>
    </div>
  )
}
