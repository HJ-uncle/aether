import { useCallback, useEffect, useState, useSyncExternalStore, type JSX } from 'react'
import type {
  FfmpegInstallProgress,
  LocalToolchainSource,
  LocalToolchainStatus,
  LocalToolchainsSnapshot
} from '@shared/ipc'
import { isRemoteEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import { t as tr, useT } from '@renderer/core/i18n'
import { toast } from '@renderer/core/toast'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { ErrorText } from '@renderer/ui/ErrorText'
import { DismissButton } from '@renderer/ui/InlineNotice'
import { Spinner } from '@renderer/ui/ui-primitives'
import { SettingsContent, SettingsDisclosure, SettingsGroup, SettingsRow } from './SettingsGroup'
import './settings-pages.css'
import './runtime-environment-settings.css'

const SOURCE_LABEL_KEYS: Record<LocalToolchainSource, string> = {
  env: 'settings.env.source.env',
  system: 'settings.env.source.system',
  configured: 'settings.env.source.configured',
  managed: 'settings.env.source.managed',
  bundled: 'settings.env.source.bundled',
  missing: 'settings.env.source.missing'
}

interface SystemInstallGuide {
  platformLabel: string
  command?: string
  steps: string
}

function getFfmpegSystemGuide(platform: string, t: typeof tr): SystemInstallGuide {
  const name = platform.toLowerCase()
  if (name.startsWith('win')) {
    return {
      platformLabel: 'Windows',
      command: 'winget install Gyan.FFmpeg',
      steps: t('settings.env.ffmpeg.guide.windows')
    }
  }
  if (name.startsWith('darwin') || name.startsWith('mac')) {
    return {
      platformLabel: 'macOS',
      command: 'brew install ffmpeg',
      steps: t('settings.env.ffmpeg.guide.macos')
    }
  }
  if (name.startsWith('linux')) {
    return {
      platformLabel: 'Linux',
      command: 'sudo apt install ffmpeg',
      steps: t('settings.env.ffmpeg.guide.linux')
    }
  }
  return {
    platformLabel: t('settings.env.ffmpeg.guide.otherPlatform'),
    steps: t('settings.env.ffmpeg.guide.other')
  }
}

function toolchainDescription(tool: LocalToolchainStatus, t: typeof tr): JSX.Element {
  if (!tool.available) {
    return <span>{tool.detail || t('settings.env.toolchain.notDetected')}</span>
  }
  const summary = [tool.version, tool.detail].filter(Boolean).join(' · ')
  return (
    <span className="rt-env__meta">
      {summary ? <span className="rt-env__version">{summary}</span> : null}
      {tool.path ? (
        <span className="rt-env__path" title={tool.path}>
          {tool.path}
        </span>
      ) : null}
    </span>
  )
}

export function RuntimeEnvironmentSettingsView(): JSX.Element {
  const t = useT()
  const remote = useSyncExternalStore(subscribeEngineSource, () => isRemoteEngine())
  const [snapshot, setSnapshot] = useState<LocalToolchainsSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [checking, setChecking] = useState(false)
  const [loadError, setLoadError] = useState('')

  const [installing, setInstalling] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [progress, setProgress] = useState<FfmpegInstallProgress | null>(null)
  const [picking, setPicking] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [actionError, setActionError] = useState('')
  const [restartHint, setRestartHint] = useState(false)

  const inspect = useCallback(async (showFeedback = false): Promise<void> => {
    setChecking(true)
    setLoadError('')
    try {
      const inspectFn = window.aether?.engine?.inspectLocalToolchains
      if (typeof inspectFn !== 'function') {
        setLoadError(tr('settings.env.error.inspectUnavailable'))
        return
      }
      const next = await inspectFn()
      setSnapshot(next)
      if (showFeedback) {
        const readyCount = next.tools.filter(tool => tool.available).length
        toast.info(tr('settings.env.toast.rechecked', { ready: readyCount, total: next.tools.length }))
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : ''
      if (/No handler registered|not a function/i.test(raw)) {
        setLoadError(tr('settings.env.error.inspectUnavailable'))
      } else {
        setLoadError(raw || tr('settings.env.error.inspectFailed'))
      }
    } finally {
      setLoading(false)
      setChecking(false)
    }
  }, [])

  useEffect(() => {
    void inspect(false)
  }, [inspect])

  useEffect(() => {
    return window.aether.engine.onFfmpegInstallProgress((event) => {
      setProgress(event)
      if (event.stage === 'done' || event.stage === 'cancelled' || event.stage === 'error') {
        setCancelling(false)
      }
    })
  }, [])

  const ffmpeg = snapshot?.tools.find(t => t.id === 'ffmpeg')
  const busy = checking || installing || picking || clearing
  const canCancel = installing && !cancelling && (
    progress?.stage === 'starting' ||
    progress?.stage === 'downloading' ||
    progress?.stage === 'extracting' ||
    progress?.stage === 'verifying'
  )

  const handleInstallFfmpeg = useCallback(async (): Promise<void> => {
    setActionError('')
    setInstalling(true)
    setCancelling(false)
    setProgress({ stage: 'starting', message: tr('settings.env.ffmpeg.progressPreparing'), percent: 0 })
    try {
      const res = await window.aether.engine.installFfmpeg()
      if (res.ok) {
        toast.success(res.message || tr('settings.env.ffmpeg.toastInstalled'))
        setRestartHint(true)
        await inspect(false)
      } else if (res.cancelled) {
        toast.info(res.message || tr('settings.env.ffmpeg.toastCancelled'))
      } else {
        setActionError(res.message || tr('settings.env.ffmpeg.errorInstall'))
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : tr('settings.env.ffmpeg.errorInstall'))
    } finally {
      setInstalling(false)
      setCancelling(false)
    }
  }, [inspect])

  const handleCancelInstall = useCallback(async (): Promise<void> => {
    setCancelling(true)
    try {
      await window.aether.engine.cancelFfmpegInstall()
    } catch (err) {
      setCancelling(false)
      setActionError(err instanceof Error ? err.message : tr('settings.env.ffmpeg.errorCancel'))
    }
  }, [])

  const handlePickDirectory = useCallback(async (): Promise<void> => {
    setActionError('')
    setPicking(true)
    try {
      const res = await window.aether.engine.pickFfmpegDirectory()
      if (res.cancelled) return
      if (res.configured) {
        toast.success(res.message || tr('settings.env.ffmpeg.toastConfigured'))
        setRestartHint(true)
        await inspect(false)
      } else {
        setActionError(res.message || tr('settings.env.ffmpeg.errorPickConfig'))
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : tr('settings.env.ffmpeg.errorPick'))
    } finally {
      setPicking(false)
    }
  }, [inspect])

  const handleClearManaged = useCallback(async (): Promise<void> => {
    const confirmed = await confirmDialog({
      title: tr('settings.env.ffmpeg.confirmClearTitle'),
      body: tr('settings.env.ffmpeg.confirmClearBody'),
      confirmText: tr('settings.env.ffmpeg.confirmClearButton'),
      danger: true
    })
    if (!confirmed) return
    setActionError('')
    setClearing(true)
    try {
      const res = await window.aether.engine.clearFfmpeg()
      if (res.cleared) {
        toast.success(res.message)
        setRestartHint(true)
        await inspect(false)
      } else {
        toast.info(res.message)
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : tr('settings.env.ffmpeg.errorClear'))
    } finally {
      setClearing(false)
    }
  }, [inspect])

  const guide = getFfmpegSystemGuide(snapshot?.platform || navigator.platform, t)
  const oneClickSupported = snapshot ? snapshot.ffmpegOneClickSupported : true

  const ffmpegVersionLabel = ffmpeg?.version ?? t('settings.env.ffmpeg.available')
  const ffmpegSummary = loading && !snapshot
    ? t('settings.env.ffmpeg.summary.loading')
    : loadError && !snapshot
      ? t('settings.env.ffmpeg.summary.loadError')
      : !ffmpeg
        ? t('settings.env.ffmpeg.summary.missingResult')
        : ffmpeg.available
          ? ffmpeg.source === 'system'
            ? t('settings.env.ffmpeg.summary.system', { version: ffmpegVersionLabel })
            : ffmpeg.source === 'env'
              ? t('settings.env.ffmpeg.summary.env', { version: ffmpegVersionLabel })
              : ffmpeg.source === 'configured'
                ? t('settings.env.ffmpeg.summary.configured', { version: ffmpegVersionLabel })
                : t('settings.env.ffmpeg.summary.managed', { version: ffmpegVersionLabel })
          : oneClickSupported
            ? t('settings.env.ffmpeg.summary.missingOneClick')
            : guide.platformLabel === 'macOS'
              ? t('settings.env.ffmpeg.summary.missingMacos')
              : t('settings.env.ffmpeg.summary.missingOther')

  return (
    <div className="settings-view settings-view--environment" data-testid="runtime-env-view">
      {remote && (
        <SettingsGroup title={t('settings.env.remote.groupTitle')}>
          <SettingsContent>
            <div className="rt-env__notice rt-env__notice--info" role="status">
              <span>{t('settings.env.remote.notice')}</span>
            </div>
          </SettingsContent>
        </SettingsGroup>
      )}

      <SettingsGroup
        title={t('settings.env.toolchains.groupTitle')}
        footer={t('settings.env.toolchains.footer')}
      >
        {loading && !snapshot ? (
          <SettingsContent>
            <span className="rt-env__progress-label" role="status">
              <Spinner size={14} /> {t('settings.env.toolchains.loading')}
            </span>
          </SettingsContent>
        ) : loadError && !snapshot ? (
          <SettingsRow label={t('settings.env.toolchains.errorLabel')} description={<ErrorText message={loadError} />}>
            <button type="button" className="btn" disabled={busy} onClick={() => void inspect(false)}>
              {t('settings.env.toolchains.retry')}
            </button>
          </SettingsRow>
        ) : (
          <>
            {(snapshot?.tools ?? []).map((tool) => (
              <SettingsRow
                key={tool.id}
                label={(
                  <span className="rt-env__label" data-testid={`toolchain-row-${tool.id}`}>
                    <span>{tool.name}</span>
                    <span className={`rt-env__badge rt-env__badge--${tool.source}`}>
                      {t(SOURCE_LABEL_KEYS[tool.source])}
                    </span>
                  </span>
                )}
                description={toolchainDescription(tool, t)}
              >
                <span className={`rt-env__status ${tool.available ? 'rt-env__status--ok' : 'rt-env__status--missing'}`}>
                  <span className="rt-env__dot" aria-hidden="true" />
                  {tool.available ? t('settings.env.toolchain.ready') : t('settings.env.source.missing')}
                </span>
              </SettingsRow>
            ))}
            <SettingsRow
              label={t('settings.env.toolchains.recheckLabel')}
              description={snapshot ? t('settings.env.toolchains.platformDesc', { platform: snapshot.platform, arch: snapshot.arch }) : undefined}
            >
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void inspect(true)}
                data-testid="env-recheck-all"
              >
                {checking ? <Spinner size={12} /> : null}
                {checking ? t('settings.env.toolchains.rechecking') : t('settings.env.toolchains.recheckButton')}
              </button>
            </SettingsRow>
          </>
        )}
      </SettingsGroup>

      <SettingsGroup
        title={t('settings.env.ffmpeg.groupTitle')}
        footer={snapshot
          ? t('settings.env.ffmpeg.footerWithRoot', { root: snapshot.managedFfmpegRoot })
          : t('settings.env.ffmpeg.footer')}
      >
        {installing ? (
          <SettingsContent>
            <div className="rt-env__progress" data-testid="env-ffmpeg-progress">
              <div className="rt-env__progress-head">
                <span className="rt-env__progress-label" role="status">
                  <Spinner size={13} />
                  <span>{progress?.message || t('settings.env.ffmpeg.installing')}</span>
                </span>
                <div className="rt-env__actions">
                  {typeof progress?.percent === 'number' && <span>{progress.percent}%</span>}
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={!canCancel}
                    onClick={() => void handleCancelInstall()}
                    data-testid="env-ffmpeg-cancel"
                  >
                    {cancelling ? t('settings.env.ffmpeg.cancelling') : t('settings.env.ffmpeg.cancelButton')}
                  </button>
                </div>
              </div>
              <div
                className="rt-env__progress-track"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progress?.percent ?? undefined}
              >
                <div
                  className={`rt-env__progress-fill${typeof progress?.percent !== 'number' ? ' is-indeterminate' : ''}`}
                  style={typeof progress?.percent === 'number' ? { width: `${Math.max(4, Math.min(100, progress.percent))}%` } : undefined}
                />
              </div>
            </div>
          </SettingsContent>
        ) : (
          <SettingsRow
            label="FFmpeg & FFprobe"
            description={ffmpegSummary}
          >
            <div className="rt-env__actions">
              {oneClickSupported && (
                <button
                  type="button"
                  className={`btn${ffmpeg && !ffmpeg.available ? ' btn--primary' : ''}`}
                  disabled={busy}
                  onClick={() => void handleInstallFfmpeg()}
                  data-testid="env-ffmpeg-install"
                >
                  {ffmpeg?.available ? t('settings.env.ffmpeg.installManaged') : t('settings.env.ffmpeg.installOneClick')}
                </button>
              )}
              <button
                type="button"
                className={`btn${!oneClickSupported && ffmpeg && !ffmpeg.available ? ' btn--primary' : ''}`}
                disabled={busy}
                onClick={() => void handlePickDirectory()}
                data-testid="env-ffmpeg-pick"
              >
                {picking ? t('settings.env.ffmpeg.verifyingDir') : t('settings.env.ffmpeg.pickDir')}
              </button>
              {ffmpeg?.hasManagedConfig && (
                <button
                  type="button"
                  className="btn"
                  disabled={busy}
                  onClick={() => void handleClearManaged()}
                  data-testid="env-ffmpeg-clear"
                >
                  {clearing ? t('settings.env.ffmpeg.clearingManaged') : t('settings.env.ffmpeg.clearManaged')}
                </button>
              )}
            </div>
          </SettingsRow>
        )}

        {restartHint && (
          <SettingsContent>
            <div className="rt-env__notice rt-env__notice--info" role="status">
              <span>{t('settings.env.ffmpeg.restartHintPart1')}<code>ffmpeg</code>{t('settings.env.ffmpeg.restartHintPart2')}</span>
              <DismissButton onDismiss={() => setRestartHint(false)} />
            </div>
          </SettingsContent>
        )}

        {actionError && (
          <SettingsContent>
            <div className="rt-env__notice rt-env__notice--error" role="alert" data-testid="env-ffmpeg-error">
              <span><ErrorText message={actionError} fallback={t('settings.env.ffmpeg.errorFallback')} /></span>
              <DismissButton onDismiss={() => setActionError('')} />
            </div>
          </SettingsContent>
        )}

        <SettingsDisclosure
          key={`${snapshot ? 'loaded' : 'loading'}:${!oneClickSupported && Boolean(ffmpeg && !ffmpeg.available)}`}
          defaultOpen={!oneClickSupported && Boolean(ffmpeg && !ffmpeg.available)}
          title={t('settings.env.ffmpeg.guide.title', { platform: guide.platformLabel })}
          description={t('settings.env.ffmpeg.guide.description')}
        >
          <div className="rt-env__guide" data-testid="env-ffmpeg-system-guide">
            {guide.command && (
              <p>
                {t('settings.env.ffmpeg.guide.recommendedCommand')}<code>{guide.command}</code>
              </p>
            )}
            <p>{guide.steps}</p>
            <p>{t('settings.env.ffmpeg.guide.afterInstall')}</p>
          </div>
        </SettingsDisclosure>
      </SettingsGroup>
    </div>
  )
}
