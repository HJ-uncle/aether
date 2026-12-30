import { useEffect, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import type {
  BrowserConnectionMode,
  BrowserExternalChannel,
  ExternalBrowserLaunchCommand,
  ExternalBrowserStatus
} from '../../../../shared/browser'
import { SettingsGroup, SettingsRow, Toggle } from '../settings/SettingsGroup'
import { Select } from '@renderer/ui/Select'
import { InlineNotice, useDismissedValue } from '@renderer/ui/InlineNotice'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { writeClipboardText } from '@renderer/core/clipboard'
import { toast } from '@renderer/core/toast'
import {
  browserAction,
  initializeBrowser,
  openBrowser,
  refreshBrowserSettings,
  updateBrowserSettings,
  useBrowserState
} from './browser-store'
import '../settings/settings-pages.css'
import './browser.css'
import {
  PHONE_VIEWPORT,
  DESKTOP_VIEWPORT,
  viewportPreset,
  customViewportLabel
} from './viewport-display'
import { ChromeImportDialog } from './ChromeImportBanner'

export function BrowserSettingsView(): JSX.Element {
  const t = useT()
  const { settings, ready, error } = useBrowserState()
  const [homeUrl, setHomeUrl] = useState(settings.homeUrl)
  const [cdpUrl, setCdpUrl] = useState(settings.cdpUrl)
  const [saving, setSaving] = useState(false)
  const [savingCdp, setSavingCdp] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [externalStatus, setExternalStatus] = useState<ExternalBrowserStatus | null>(null)
  const [launchInfo, setLaunchInfo] = useState<ExternalBrowserLaunchCommand | null>(null)
  const [externalBusy, setExternalBusy] = useState<'' | 'launch' | 'test' | 'disconnect' | 'copy'>('')
  const [chromeImportOpen, setChromeImportOpen] = useState(false)
  const storeError = useDismissedValue(error, 'browser-settings')
  const visibleError = saveError || (storeError.visible ? storeError.value : '')
  useEffect(() => {
    void initializeBrowser().then(refreshBrowserSettings)
    void window.aether.browser
      .externalStatus()
      .then((status) => setExternalStatus(status))
      .catch(() => undefined)
  }, [])
  useEffect(() => {
    if (settings.connectionMode === 'builtin') return
    void window.aether.browser
      .externalLaunchCommand({ channel: settings.externalChannel, cdpUrl: settings.cdpUrl })
      .then((info) => setLaunchInfo(info))
      .catch(() => undefined)
  }, [settings.connectionMode, settings.externalChannel, settings.cdpUrl])
  const [observedHomeUrl, setObservedHomeUrl] = useState(settings.homeUrl)
  if (observedHomeUrl !== settings.homeUrl) {
    setObservedHomeUrl(settings.homeUrl)
    setHomeUrl(settings.homeUrl)
  }
  const [observedCdpUrl, setObservedCdpUrl] = useState(settings.cdpUrl)
  if (observedCdpUrl !== settings.cdpUrl) {
    setObservedCdpUrl(settings.cdpUrl)
    setCdpUrl(settings.cdpUrl)
  }
  const saveHome = async (): Promise<void> => {
    setSaving(true)
    setSaveError('')
    try {
      await updateBrowserSettings({ homeUrl: homeUrl.trim() || 'about:blank' })
    } catch (reason: unknown) {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSaving(false)
    }
  }
  const saveCdpUrl = async (): Promise<void> => {
    setSavingCdp(true)
    setSaveError('')
    try {
      await updateBrowserSettings({ cdpUrl: cdpUrl.trim() })
      const status = await window.aether.browser.externalStatus()
      setExternalStatus(status)
      toast.success(t('browser.settings.cdpSaved'))
    } catch (reason: unknown) {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSavingCdp(false)
    }
  }
  const handleModeChange = async (connectionMode: BrowserConnectionMode): Promise<void> => {
    setSaveError('')
    try {
      await updateBrowserSettings({ connectionMode })
      const status = await window.aether.browser.externalStatus()
      setExternalStatus(status)
    } catch (reason: unknown) {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
    }
  }
  const handleChannelChange = async (externalChannel: BrowserExternalChannel): Promise<void> => {
    setSaveError('')
    try {
      await updateBrowserSettings({ externalChannel })
      const status = await window.aether.browser.externalStatus()
      setExternalStatus(status)
    } catch (reason: unknown) {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
    }
  }
  const handleLaunchLoginWindow = async (): Promise<void> => {
    setExternalBusy('launch')
    setSaveError('')
    try {
      const status = await window.aether.browser.externalLaunchLoginWindow({
        channel: settings.externalChannel
      })
      setExternalStatus(status)
      toast.success(t('browser.settings.loginWindowOpened'))
    } catch (reason: unknown) {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setExternalBusy('')
    }
  }
  const handleTestConnection = async (): Promise<void> => {
    setExternalBusy('test')
    setSaveError('')
    try {
      const status = await window.aether.browser.externalTestConnection({
        connectionMode: settings.connectionMode,
        externalChannel: settings.externalChannel,
        cdpUrl: cdpUrl.trim() || settings.cdpUrl
      })
      setExternalStatus(status)
      if (status.connected) {
        toast.success(
          t('browser.settings.externalConnected', {
            target: status.browserProduct || status.cdpEndpoint || t('browser.settings.externalReadyFallback')
          })
        )
      } else if (status.errorMessage) {
        setSaveError(status.errorMessage)
      }
    } catch (reason: unknown) {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setExternalBusy('')
    }
  }
  const handleDisconnectExternal = async (): Promise<void> => {
    setExternalBusy('disconnect')
    setSaveError('')
    try {
      const status = await window.aether.browser.externalDisconnect()
      setExternalStatus(status)
      toast.success(t('browser.settings.externalDisconnected'))
    } catch (reason: unknown) {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setExternalBusy('')
    }
  }
  const handleCopyLaunchCommand = async (): Promise<void> => {
    setExternalBusy('copy')
    setSaveError('')
    try {
      const info = await window.aether.browser.externalLaunchCommand({
        channel: settings.externalChannel,
        cdpUrl: cdpUrl.trim() || settings.cdpUrl
      })
      setLaunchInfo(info)
      await writeClipboardText(info.command)
      toast.success(t('browser.settings.launchCommandCopied'))
    } catch (reason: unknown) {
      setSaveError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setExternalBusy('')
    }
  }
  const detectedLabel =
    externalStatus && externalStatus.installedBrowsers.length > 0
      ? t('browser.settings.detectedPrefix', {
          browsers: externalStatus.installedBrowsers
            .map((item) => item.displayName)
            .join(t('browser.settings.detectedSeparator'))
        })
      : t('browser.settings.detectedNone')
  const effectiveLaunchCommand = externalStatus?.launchCommand || launchInfo?.command || ''
  const clear = async (): Promise<void> => {
    const confirmed = await confirmDialog({
      title: t('browser.settings.clearConfirmTitle'),
      body: t('browser.settings.clearConfirmBody'),
      confirmText: t('browser.settings.clearConfirmButton'),
      danger: true
    })
    if (!confirmed) return
    await window.aether.browser.clearData()
    toast.success(t('browser.settings.dataCleared'))
  }
  return (
    <div className="settings-view browser-settings">
      <SettingsGroup
        title={t('browser.settings.groupOpen')}
        footer={t('browser.settings.groupOpenFooter')}
      >
        <SettingsRow
          label={t('browser.settings.homeUrlLabel')}
          description={t('browser.settings.homeUrlDescription')}
        >
          <form
            className="browser-settings__address"
            onSubmit={(event) => {
              event.preventDefault()
              void saveHome()
            }}
          >
            <input
              className="field__input"
              aria-label={t('browser.settings.registry.homeUrl.label')}
              value={homeUrl}
              onChange={(event) => setHomeUrl(event.target.value)}
              placeholder="http://localhost:5173"
            />
            <button
              type="submit"
              className="btn"
              disabled={!ready || saving || homeUrl === settings.homeUrl}
            >
              {saving ? t('browser.common.saving') : t('browser.common.save')}
            </button>
          </form>
        </SettingsRow>
        <SettingsRow label={t('browser.settings.registry.zoomFactor.label')} description={t('browser.settings.zoomDescription')}>
          <Select
            value={String(settings.zoomFactor)}
            title={t('browser.settings.registry.zoomFactor.label')}
            options={[...new Set([0.5, 0.75, 1, 1.25, 1.5, 2, settings.zoomFactor])]
              .sort((a, b) => a - b)
              .map((value) => ({ value: String(value), label: `${Math.round(value * 100)}%` }))}
            disabled={!ready}
            onChange={(value) =>
              browserAction(() => updateBrowserSettings({ zoomFactor: Number(value) }))
            }
          />
        </SettingsRow>
        <SettingsRow
          label={t('browser.settings.defaultViewportLabel')}
          description={t('browser.settings.defaultViewportDescription')}
        >
          <Select
            value={viewportPreset(settings.defaultViewport)}
            title={t('browser.settings.registry.defaultViewport.label')}
            options={[
              { value: 'fit', label: t('browser.viewport.fitEditor') },
              { value: 'desktop', label: t('browser.viewport.desktop') },
              { value: 'phone', label: t('browser.viewport.phone') },
              ...(viewportPreset(settings.defaultViewport) === 'custom'
                ? [{ value: 'custom', label: customViewportLabel(settings.defaultViewport) }]
                : [])
            ]}
            disabled={!ready}
            onChange={(value) => {
              if (value === 'custom') return
              browserAction(() =>
                updateBrowserSettings({
                  defaultViewport:
                    value === 'fit' ? null : value === 'phone' ? PHONE_VIEWPORT : DESKTOP_VIEWPORT
                })
              )
            }}
          />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup title={t('browser.settings.groupSessionAi')}>
        <SettingsRow
          label={t('browser.settings.registry.persistSession.label')}
          description={t('browser.settings.persistSessionDescription')}
        >
          <Toggle
            checked={settings.persistSession}
            label={t('browser.settings.registry.persistSession.label')}
            disabled={!ready}
            onChange={(persistSession) =>
              browserAction(() => updateBrowserSettings({ persistSession }))
            }
          />
        </SettingsRow>
        <SettingsRow
          label={t('browser.settings.registry.aiEnabled.label')}
          description={t('browser.settings.aiEnabledDescription')}
        >
          <Toggle
            checked={settings.aiEnabled}
            label={t('browser.settings.registry.aiEnabled.label')}
            disabled={!ready}
            onChange={(aiEnabled) => browserAction(() => updateBrowserSettings({ aiEnabled }))}
          />
        </SettingsRow>
        <SettingsRow label={t('browser.settings.chromeSyncLabel')} description={t('browser.settings.chromeSyncDescription')}>
          <button type="button" className="btn" onClick={() => setChromeImportOpen(true)}>
            {t('browser.settings.chromeSyncButton')}
          </button>
        </SettingsRow>
        <SettingsRow label={t('browser.settings.siteDataLabel')} description={t('browser.settings.siteDataDescription')}>
          <button type="button" className="btn" onClick={() => browserAction(clear)}>
            {t('browser.settings.clearDataButton')}
          </button>
        </SettingsRow>
      </SettingsGroup>
      <ChromeImportDialog open={chromeImportOpen} onClose={() => setChromeImportOpen(false)} />
      <SettingsGroup
        title={t('browser.settings.registry.connectionMode.label')}
        footer={t('browser.settings.groupConnectionFooter')}
      >
        <SettingsRow
          label={t('browser.settings.connectionModeLabel')}
          description={t('browser.settings.connectionModeDescription')}
        >
          <Select
            value={settings.connectionMode}
            title={t('browser.settings.connectionModeTitle')}
            options={[
              { value: 'builtin', label: t('browser.settings.modeBuiltin') },
              { value: 'persistent-profile', label: t('browser.settings.modePersistent') },
              { value: 'external-cdp', label: t('browser.settings.modeExternalCdp') }
            ]}
            disabled={!ready}
            onChange={(value) => {
              void handleModeChange(value as BrowserConnectionMode)
            }}
          />
        </SettingsRow>
        {settings.connectionMode !== 'builtin' ? (
          <>
            <SettingsRow label={t('browser.settings.channelLabel')} description={detectedLabel}>
              <Select
                value={settings.externalChannel}
                title={t('browser.settings.registry.externalChannel.label')}
                options={[
                  { value: 'auto', label: t('browser.settings.channelAuto') },
                  { value: 'chrome', label: 'Google Chrome' },
                  { value: 'msedge', label: 'Microsoft Edge' }
                ]}
                disabled={!ready}
                onChange={(value) => {
                  void handleChannelChange(value as BrowserExternalChannel)
                }}
              />
            </SettingsRow>
            {settings.connectionMode === 'external-cdp' ? (
              <SettingsRow
                label={t('browser.settings.cdpLabel')}
                description={t('browser.settings.cdpDescription')}
              >
                <form
                  className="browser-settings__address"
                  onSubmit={(event) => {
                    event.preventDefault()
                    void saveCdpUrl()
                  }}
                >
                  <input
                    className="field__input"
                    aria-label={t('browser.settings.registry.cdpUrl.label')}
                    value={cdpUrl}
                    onChange={(event) => setCdpUrl(event.target.value)}
                    placeholder="http://127.0.0.1:9222"
                  />
                  <button
                    type="submit"
                    className="btn"
                    disabled={!ready || savingCdp || cdpUrl.trim() === settings.cdpUrl}
                  >
                    {savingCdp ? t('browser.common.saving') : t('browser.common.save')}
                  </button>
                </form>
              </SettingsRow>
            ) : null}
            <SettingsRow
              label={t('browser.settings.autoAttachLabel')}
              description={t('browser.settings.autoAttachDescription')}
            >
              <Toggle
                checked={settings.externalAutoAttachExistingTabs}
                label={t('browser.settings.autoAttachLabel')}
                disabled={!ready}
                onChange={(externalAutoAttachExistingTabs) =>
                  browserAction(() => updateBrowserSettings({ externalAutoAttachExistingTabs }))
                }
              />
            </SettingsRow>
            <SettingsRow
              label={t('browser.settings.connectionManageLabel')}
              description={
                externalStatus?.connected
                  ? `${t('browser.settings.statusConnected')}${externalStatus.browserProduct ? ` · ${externalStatus.browserProduct}` : ''}${externalStatus.cdpEndpoint ? ` (${externalStatus.cdpEndpoint})` : ''} · ${t('browser.settings.statusVisibleTabs', { visible: externalStatus.visibleTabCount, owned: externalStatus.ownedTabCount })}`
                  : t('browser.settings.statusDisconnected')
              }
            >
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={!ready || externalBusy !== ''}
                  onClick={() => void handleLaunchLoginWindow()}
                >
                  {externalBusy === 'launch' ? t('browser.settings.openingWindow') : t('browser.settings.openLoginWindow')}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={!ready || externalBusy !== ''}
                  onClick={() => void handleTestConnection()}
                >
                  {externalBusy === 'test' ? t('browser.settings.testing') : t('browser.settings.testConnection')}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={!ready || externalBusy !== '' || !externalStatus?.connected}
                  onClick={() => void handleDisconnectExternal()}
                >
                  {externalBusy === 'disconnect' ? t('browser.settings.disconnecting') : t('browser.settings.disconnectOnly')}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={!ready || externalBusy !== ''}
                  onClick={() => void handleCopyLaunchCommand()}
                >
                  {externalBusy === 'copy' ? t('browser.settings.copying') : t('browser.settings.copyLaunchCommand')}
                </button>
              </div>
            </SettingsRow>
            {(settings.connectionMode === 'external-cdp' || externalStatus?.chrome136HintNeeded) &&
            effectiveLaunchCommand ? (
              <SettingsRow
                label={t('browser.settings.chrome136Label')}
                description={t('browser.settings.chrome136Description')}
              >
                <code
                  style={{
                    display: 'block',
                    maxWidth: '420px',
                    padding: '6px 8px',
                    fontSize: '12px',
                    lineHeight: 1.4,
                    wordBreak: 'break-all',
                    borderRadius: '6px',
                    background: 'var(--bg-subtle, rgba(128,128,128,0.1))'
                  }}
                >
                  {effectiveLaunchCommand}
                </code>
              </SettingsRow>
            ) : null}
          </>
        ) : null}
      </SettingsGroup>
      {visibleError ? (
        <InlineNotice
          role="alert"
          className="settings-view__error"
          onDismiss={() => {
            if (saveError) setSaveError('')
            else storeError.dismiss()
          }}
        >
          {visibleError}
        </InlineNotice>
      ) : null}
      <div className="settings-view__actions">
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => browserAction(() => openBrowser())}
        >
          {t('browser.settings.openBrowser')}
        </button>
      </div>
    </div>
  )
}
