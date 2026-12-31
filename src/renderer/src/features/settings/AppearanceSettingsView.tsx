import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import type { AccentColor, AppLanguage, Appearance, ClientCacheStats } from '@shared/ipc'
import { useApp } from '@renderer/core/app-context'
import { formatInteger, isMonacoReloadRequired, LANGUAGE_ENDONYMS, useI18n } from '@renderer/core/i18n'
import { formatSize } from '@renderer/core/editor/preview'
import { beginAccentPreview, type AccentPreviewSession } from '@renderer/core/useTheme'
import { useGraphicsSnapshot } from '@renderer/core/useVisualEffects'
import { clearFinalResultMemoryCache, getFinalResultMemoryCacheStats } from '@renderer/features/artifacts/useFinalResultAsset'
import type { GraphicsMode, VisualEffects } from '@shared/graphics'
import { Icon } from '@renderer/ui/icons'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { Popover } from '@renderer/ui/Popover'
import { Select } from '@renderer/ui/Select'
import { wasDismissedByOverlay } from '@renderer/ui/overlay'
import { AccentColorPicker } from './AccentColorPicker'
import {
  SettingsGroup,
  SettingsRow,
  SettingsContent,
  SettingsNotice,
  SettingsDisclosure,
  Segmented,
  Toggle
} from './SettingsGroup'
import './settings-pages.css'
import './appearance-settings.css'

/**
 * 外观设置
 *
 * 对齐 macOS「系统设置 → 外观」：明暗模式分段选择 + 强调色色板。
 * 预设直接应用，自定义颜色先预览、完成后保存；关闭面板取消本次草稿。
 */

const APPEARANCES: { value: Appearance; labelKey: string }[] = [
  { value: 'system', labelKey: 'settings.appearance.theme.system' },
  { value: 'light', labelKey: 'settings.appearance.theme.light' },
  { value: 'dark', labelKey: 'settings.appearance.theme.dark' }
]

const GRAPHICS: { value: GraphicsMode; labelKey: string }[] = [
  { value: 'auto', labelKey: 'settings.appearance.graphics.auto' },
  { value: 'enabled', labelKey: 'settings.appearance.graphics.enabled' },
  { value: 'software', labelKey: 'settings.appearance.graphics.software' }
]
const EFFECTS: { value: VisualEffects; labelKey: string }[] = [
  { value: 'auto', labelKey: 'settings.appearance.effects.auto' },
  { value: 'full', labelKey: 'settings.appearance.effects.full' },
  { value: 'reduced', labelKey: 'settings.appearance.effects.reduced' },
  { value: 'solid', labelKey: 'settings.appearance.effects.solid' }
]

const ACCENTS: { value: AccentColor; labelKey: string }[] = [
  { value: 'blue', labelKey: 'settings.appearance.accent.blue' },
  { value: 'purple', labelKey: 'settings.appearance.accent.purple' },
  { value: 'pink', labelKey: 'settings.appearance.accent.pink' },
  { value: 'orange', labelKey: 'settings.appearance.accent.orange' },
  { value: 'green', labelKey: 'settings.appearance.accent.green' },
  { value: 'graphite', labelKey: 'settings.appearance.accent.graphite' }
]

type PreviewStatusKey = 'idle' | 'selected' | 'unselected' | 'reset' | 'switchOn' | 'switchOff'
type CacheClearTarget = 'thumbnails' | 'render'
type CacheClearNotice =
  | {
      kind: 'thumbnails'
      removedThumbnailFiles: number
      freedBytes: number
    }
  | {
      kind: 'render'
      freedHttpCacheBytes: number
      clearedMemory: number
    }

export function AppearanceSettingsView(): JSX.Element {
  const { locale, t } = useI18n()
  const graphics = useGraphicsSnapshot()
  const [graphicsError, setGraphicsError] = useState('')
  const [appearanceError, setAppearanceError] = useState('')
  const [resettingRecovery, setResettingRecovery] = useState(false)
  const [recoveryNotice, setRecoveryNotice] = useState(false)
  const [cacheStats, setCacheStats] = useState<ClientCacheStats | null>(null)
  const [memStats, setMemStats] = useState(() => getFinalResultMemoryCacheStats())
  const [cacheLoading, setCacheLoading] = useState(true)
  const [clearingCacheTarget, setClearingCacheTarget] = useState<CacheClearTarget | null>(null)
  const [cacheNotice, setCacheNotice] = useState<CacheClearNotice | null>(null)
  const [cacheError, setCacheError] = useState('')
  const [previewSelected, setPreviewSelected] = useState(false)
  const [previewEnabled, setPreviewEnabled] = useState(true)
  const [previewStatus, setPreviewStatus] = useState<PreviewStatusKey>('idle')
  const { settings, updateSettings } = useApp()
  const [pickerOpen, setPickerOpen] = useState(false)
  const openerRef = useRef<HTMLButtonElement | null>(null)
  const previewRef = useRef<AccentPreviewSession | null>(null)
  const confirmingRef = useRef(false)
  const selectedAccent = pickerOpen ? 'custom' : settings.accent

  useEffect(() => {
    let active = true
    setCacheLoading(true)
    setMemStats(getFinalResultMemoryCacheStats())
    void window.aether.cache.getStats().then(stats => {
      if (active) { setCacheStats(stats); setCacheError('') }
    }).catch(error => {
      if (active) setCacheError(error instanceof Error ? error.message : String(error))
    }).finally(() => {
      if (active) setCacheLoading(false)
    })
    return () => { active = false }
  }, [])

  const clearThumbnailCache = async (): Promise<void> => {
    if (clearingCacheTarget) return
    setClearingCacheTarget('thumbnails')
    setCacheError('')
    setCacheNotice(null)
    try {
      const result = await window.aether.cache.clear('thumbnails')
      setCacheStats(result.after)
      setCacheNotice({
        kind: 'thumbnails',
        removedThumbnailFiles: result.removedThumbnailFiles,
        freedBytes: result.freedThumbnailBytes
      })
    } catch (error) {
      setCacheError(error instanceof Error ? error.message : String(error))
    } finally {
      setClearingCacheTarget(null)
    }
  }

  const clearRenderCache = async (): Promise<void> => {
    if (clearingCacheTarget) return
    setClearingCacheTarget('render')
    setCacheError('')
    setCacheNotice(null)
    try {
      const result = await window.aether.cache.clear('http')
      const mem = clearFinalResultMemoryCache()
      setCacheStats(result.after)
      setMemStats(getFinalResultMemoryCacheStats())
      setCacheNotice({
        kind: 'render',
        freedHttpCacheBytes: result.freedHttpCacheBytes,
        clearedMemory: mem.clearedThumbnails + mem.clearedOriginals
      })
    } catch (error) {
      setCacheError(error instanceof Error ? error.message : String(error))
    } finally {
      setClearingCacheTarget(null)
    }
  }

  const resetRecovery = async (): Promise<void> => {
    if (resettingRecovery) return
    setResettingRecovery(true)
    setGraphicsError('')
    setRecoveryNotice(false)
    try {
      await window.aether.graphics.resetRecovery()
      setRecoveryNotice(true)
    } catch (error) {
      setGraphicsError(String(error))
    } finally {
      setResettingRecovery(false)
    }
  }

  const cancelPicker = (restoreFocus = true): void => {
    if (confirmingRef.current) return
    previewRef.current?.cancel()
    previewRef.current = null
    setPickerOpen(false)
    if (restoreFocus) openerRef.current?.focus({ preventScroll: true })
  }
  const openPicker = (): void => {
    if (previewRef.current) return
    previewRef.current = beginAccentPreview()
    previewRef.current.preview(settings.customAccentColor)
    setPickerOpen(true)
  }
  const confirmPicker = async (color: string): Promise<void> => {
    const preview = previewRef.current
    confirmingRef.current = true
    try {
      await updateSettings({ accent: 'custom', customAccentColor: color })
      preview?.commit()
      if (previewRef.current === preview) {
        previewRef.current = null
        setPickerOpen(false)
        openerRef.current?.focus({ preventScroll: true })
      }
    } finally {
      confirmingRef.current = false
    }
  }
  // 关闭设置页或切换分类同样取消预览，不能把临时颜色留在整个工作台。
  useLayoutEffect(
    () => () => {
      previewRef.current?.cancel()
      previewRef.current = null
    },
    []
  )

  const languageOptions: { value: AppLanguage; label: string }[] = [
    { value: 'system', label: t('language.system') },
    { value: 'zh-CN', label: LANGUAGE_ENDONYMS['zh-CN'] },
    { value: 'en-US', label: LANGUAGE_ENDONYMS['en-US'] }
  ]
  const languageDescription = settings.language === 'system'
    ? `${t('language.systemResolved', { locale: LANGUAGE_ENDONYMS[locale] })} · ${t('settings.language.description')}`
    : t('settings.language.description')
  const monacoNeedsReload = isMonacoReloadRequired(locale)

  const appearanceOptions = APPEARANCES.map((item) => ({ value: item.value, label: t(item.labelKey) }))
  const graphicsOptions = GRAPHICS.map((item) => ({ value: item.value, label: t(item.labelKey) }))
  const effectsOptions = EFFECTS.map((item) => ({ value: item.value, label: t(item.labelKey) }))
  const accentOptions = ACCENTS.map((item) => ({ value: item.value, label: t(item.labelKey) }))

  const formatCacheNotice = (notice: CacheClearNotice): string => {
    if (notice.kind === 'thumbnails') {
      const detail = notice.removedThumbnailFiles > 0
        ? t('settings.appearance.cache.clearedDetailWrap', {
            detail: t('settings.appearance.cache.clearedThumbnails', {
              count: formatInteger(notice.removedThumbnailFiles)
            })
          })
        : ''
      return t('settings.appearance.cache.clearedThumbnailsNotice', {
        detail,
        size: formatSize(notice.freedBytes)
      })
    }
    const parts: string[] = []
    if (notice.freedHttpCacheBytes > 0) {
      parts.push(t('settings.appearance.cache.clearedHttp', { size: formatSize(notice.freedHttpCacheBytes) }))
    }
    if (notice.clearedMemory > 0) {
      parts.push(t('settings.appearance.cache.clearedMemory', { count: formatInteger(notice.clearedMemory) }))
    }
    const detail = parts.length
      ? t('settings.appearance.cache.clearedDetailWrap', { detail: parts.join(t('settings.appearance.cache.listSeparator')) })
      : ''
    return t('settings.appearance.cache.clearedRenderNotice', { detail })
  }

  const previewStatusLabel = t(`settings.appearance.preview.status.${previewStatus}`)

  return (
    <div className="settings-view settings-view--appearance">
      <SettingsGroup title={t('settings.appearance.group.title')} ariaLabel={t('settings.appearance.group.title')}>
        <SettingsRow label={t('settings.language.label')} description={languageDescription} ariaLabel={t('settings.language.label')}>
          <Select
            className="settings-menu-field appearance-language-select"
            ariaLabel={t('settings.language.label')}
            align="end"
            width={180}
            options={languageOptions}
            value={settings.language}
            onChange={(value) => {
              const next = languageOptions.find((option) => option.value === value)
              if (!next || next.value === settings.language) return
              setAppearanceError('')
              void updateSettings({ language: next.value }).catch((error) =>
                setAppearanceError(String(error))
              )
            }}
          />
        </SettingsRow>
        {monacoNeedsReload ? (
          <SettingsNotice
            actions={
              <button type="button" className="btn btn--sm" onClick={() => window.location.reload()}>
                {t('action.reloadWindow')}
              </button>
            }
          >
            {t('settings.language.editorReloadHint')}
          </SettingsNotice>
        ) : null}
        <SettingsRow label={t('settings.appearance.theme.label')} ariaLabel={t('settings.appearance.theme.label')}>
          <Segmented
            options={appearanceOptions}
            value={settings.appearance}
            onChange={(value) => {
              setAppearanceError('')
              void updateSettings({ appearance: value }).catch((error) =>
                setAppearanceError(String(error))
              )
            }}
          />
        </SettingsRow>
        <SettingsRow label={t('settings.appearance.accent.label')} description={t('settings.appearance.accent.description')}>
          <div className="appearance-accent-control">
            <div className="accent-grid" role="radiogroup" aria-label={t('settings.appearance.accent.label')}>
              {accentOptions.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  role="radio"
                  aria-checked={selectedAccent === item.value}
                  aria-label={item.label}
                  title={item.label}
                  className={`accent-swatch${selectedAccent === item.value ? ' is-active' : ''}`}
                  onClick={() => {
                    if (confirmingRef.current) return
                    cancelPicker(false)
                    setAppearanceError('')
                    void updateSettings({ accent: item.value }).catch((error) =>
                      setAppearanceError(String(error))
                    )
                  }}
                >
                  <span className="accent-swatch__dot" data-accent={item.value} style={{ background: 'var(--accent)' }} />
                </button>
              ))}
              <Popover
                width={320}
                align="end"
                flush
                label={t('settings.appearance.accent.customPopoverLabel')}
                className="accent-color-popover"
                open={pickerOpen}
                onOpenChange={(open) => {
                  if (open) openPicker()
                  else cancelPicker()
                }}
                trigger={({ open }) => (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={selectedAccent === 'custom'}
                    aria-label={t('settings.appearance.accent.customColor')}
                    aria-haspopup="dialog"
                    aria-expanded={open}
                    title={t('settings.appearance.accent.customColor')}
                    className={`accent-swatch accent-swatch--custom${selectedAccent === 'custom' ? ' is-active' : ''}`}
                    onClick={(event) => {
                      openerRef.current = event.currentTarget
                    }}
                  >
                    <span
                      className="accent-swatch__dot"
                      style={{ background: settings.customAccentColor }}
                    />
                    <span className="accent-swatch__label">{t('settings.appearance.accent.customShort')}</span>
                  </button>
                )}
              >
                {pickerOpen && (
                  <AccentColorPicker
                    value={settings.customAccentColor}
                    onPreview={(color) => previewRef.current?.preview(color)}
                    onConfirm={confirmPicker}
                    onCancel={cancelPicker}
                  />
                )}
              </Popover>
            </div>
            {settings.accent === 'custom' && (
              <div className="custom-accent-summary">
                <span>{pickerOpen ? t('settings.appearance.accent.savedColor') : t('settings.appearance.accent.currentColor')}</span>
                <button
                  type="button"
                  className="custom-accent-summary__edit"
                  aria-label={t('settings.appearance.accent.editCustomAria')}
                  aria-haspopup="dialog"
                  aria-expanded={pickerOpen}
                  onClick={(event) => {
                    if (wasDismissedByOverlay(event.nativeEvent)) return
                    openerRef.current = event.currentTarget
                    if (pickerOpen) cancelPicker()
                    else openPicker()
                  }}
                >
                  <span
                    className="custom-accent-summary__dot"
                    style={{ background: settings.customAccentColor }}
                  />
                  <code>{settings.customAccentColor.toUpperCase()}</code>
                  <Icon name="pencil" size={12} />
                </button>
              </div>
            )}
          </div>
        </SettingsRow>
        {appearanceError ? (
          <InlineNotice
            className="settings-view__error"
            tone="error"
            onDismiss={() => setAppearanceError('')}
          >
            {appearanceError}
          </InlineNotice>
        ) : null}
      </SettingsGroup>

      <SettingsGroup
        ariaLabel={t('settings.appearance.graphics.groupTitle')}
        title={
          <span className="appearance-group-heading">
            <span>{t('settings.appearance.graphics.groupTitle')}</span>
            <span className="appearance-render-status" role="status">
              <span>{t('settings.appearance.graphics.currentRender')}</span>
              <strong>
                {graphics
                  ? graphics.hardwareAcceleration
                    ? graphics.nativeMaterial === 'mica' && !graphics.opaqueSurface
                      ? t('settings.appearance.graphics.renderHwMica')
                      : t('settings.appearance.graphics.renderHwSolid')
                    : t('settings.appearance.graphics.renderSoftware')
                  : t('settings.appearance.graphics.renderDetecting')}
              </strong>
            </span>
          </span>
        }
        footer={graphics?.environmentOverride ? t('settings.appearance.graphics.envOverrideFooter') : undefined}
      >
        <SettingsRow
          label={t('settings.appearance.graphics.label')}
          description={graphics?.restartRequired ? t('settings.appearance.graphics.restartRequired') : t('settings.appearance.graphics.nextLaunch')}
          ariaLabel={t('settings.appearance.graphics.label')}
        >
          <Segmented
            options={graphicsOptions}
            value={settings.graphicsMode}
            onChange={(value) => {
              setGraphicsError('')
              void updateSettings({ graphicsMode: value }).catch((error) =>
                setGraphicsError(String(error))
              )
            }}
          />
        </SettingsRow>
        {graphics?.recovery && (
          <SettingsNotice
            role="group"
            aria-label={t('settings.appearance.recovery.groupAria')}
            heading={t('settings.appearance.recovery.title')}
            actions={
              <button
                type="button"
                className="btn btn--sm"
                aria-label={t('settings.appearance.recovery.clearButton')}
                disabled={resettingRecovery}
                onClick={() => void resetRecovery()}
              >
                {resettingRecovery ? t('settings.appearance.recovery.clearing') : t('settings.appearance.recovery.clearButton')}
              </button>
            }
          >
            {graphics.recovery.reason === 'gpu-process-failed'
              ? t('settings.appearance.recovery.gpuFailed')
              : t('settings.appearance.recovery.incompleteStart')}
          </SettingsNotice>
        )}
        {recoveryNotice ? (
          <SettingsNotice tone="success" onDismiss={() => setRecoveryNotice(false)}>
            {t('settings.appearance.recovery.clearedNotice')}
          </SettingsNotice>
        ) : null}
        <SettingsRow label={t('settings.appearance.effects.label')} description={t('settings.appearance.effects.immediate')} ariaLabel={t('settings.appearance.effects.label')}>
          <Segmented
            options={effectsOptions}
            value={settings.visualEffects}
            onChange={(value) => {
              setGraphicsError('')
              void updateSettings({ visualEffects: value }).catch((error) =>
                setGraphicsError(String(error))
              )
            }}
          />
        </SettingsRow>
        {graphicsError ? (
          <InlineNotice
            className="settings-view__error"
            tone="error"
            onDismiss={() => setGraphicsError('')}
          >
            {graphicsError}
          </InlineNotice>
        ) : null}
        <SettingsDisclosure title={t('settings.appearance.explanation.title')} className="appearance-explanation">
          <dl>
            <div>
              <dt>{t('settings.appearance.graphics.label')}</dt>
              <dd>{t('settings.appearance.explanation.graphicsDesc')}</dd>
            </div>
            <div>
              <dt>{t('settings.appearance.effects.label')}</dt>
              <dd>{t('settings.appearance.explanation.effectsDesc')}</dd>
            </div>
            <div>
              <dt>{t('settings.appearance.explanation.systemTitle')}</dt>
              <dd>{t('settings.appearance.explanation.systemDesc')}</dd>
            </div>
          </dl>
        </SettingsDisclosure>
      </SettingsGroup>

      <SettingsGroup
        title={t('settings.appearance.cache.groupTitle')}
        ariaLabel={t('settings.appearance.cache.groupTitle')}
        footer={t('settings.appearance.cache.footer')}
      >
        <SettingsRow
          label={t('settings.appearance.cache.thumbnailsLabel')}
          description={
            cacheLoading
              ? t('settings.appearance.cache.thumbnailsLoading')
              : cacheStats
                ? cacheStats.thumbnailFiles > 0
                  ? t('settings.appearance.cache.thumbnailsSummary', {
                      count: formatInteger(cacheStats.thumbnailFiles),
                      size: formatSize(cacheStats.thumbnailBytes)
                    })
                  : t('settings.appearance.cache.thumbnailsEmpty')
                : t('settings.appearance.cache.thumbnailsUnavailable')
          }
          ariaLabel={t('settings.appearance.cache.thumbnailsLabel')}
        >
          <button
            type="button"
            className="btn btn--sm"
            aria-label={t('settings.appearance.cache.clearThumbnailsAria')}
            disabled={clearingCacheTarget !== null || cacheLoading}
            onClick={() => void clearThumbnailCache()}
          >
            {clearingCacheTarget === 'thumbnails' ? t('settings.appearance.cache.clearing') : t('settings.appearance.cache.clearButton')}
          </button>
        </SettingsRow>
        <SettingsRow
          label={t('settings.appearance.cache.renderLabel')}
          description={
            cacheLoading
              ? t('settings.appearance.cache.renderLoading')
              : t('settings.appearance.cache.renderSummary', {
                  httpSize: formatSize(cacheStats?.httpCacheBytes ?? 0),
                  memCount: formatInteger(memStats.thumbnailCount + memStats.originalCount)
                })
          }
          ariaLabel={t('settings.appearance.cache.renderLabel')}
        >
          <button
            type="button"
            className="btn btn--sm"
            aria-label={t('settings.appearance.cache.clearRenderAria')}
            disabled={clearingCacheTarget !== null || cacheLoading}
            onClick={() => void clearRenderCache()}
          >
            {clearingCacheTarget === 'render' ? t('settings.appearance.cache.clearing') : t('settings.appearance.cache.clearButton')}
          </button>
        </SettingsRow>
        {cacheNotice ? (
          <SettingsNotice tone="success" onDismiss={() => setCacheNotice(null)}>
            {formatCacheNotice(cacheNotice)}
          </SettingsNotice>
        ) : null}
        {cacheError ? (
          <InlineNotice
            className="settings-view__error"
            tone="error"
            onDismiss={() => setCacheError('')}
          >
            {cacheError}
          </InlineNotice>
        ) : null}
      </SettingsGroup>

      <SettingsGroup title={t('settings.appearance.preview.groupTitle')} ariaLabel={t('settings.appearance.preview.groupTitle')} footer={t('settings.appearance.preview.footer')}>
        <SettingsContent className="appearance-preview__content">
          <div className="appearance-preview__controls">
            <button
              type="button"
              className="btn btn--primary"
              aria-label={t('settings.appearance.preview.primaryAria')}
              aria-pressed={previewSelected}
              onClick={() => {
                setPreviewSelected((value) => !value)
                setPreviewStatus(previewSelected ? 'unselected' : 'selected')
              }}
            >
              {previewSelected ? <Icon name="check" size={14} /> : null}{t('settings.appearance.preview.primaryLabel')}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setPreviewSelected(false)
                setPreviewEnabled(true)
                setPreviewStatus('reset')
              }}
            >
              {t('settings.appearance.preview.resetLabel')}
            </button>
            <div className="appearance-preview__switch">
              <span>{t('settings.appearance.preview.switchLabel')}</span>
              <Toggle
                checked={previewEnabled}
                label={t('settings.appearance.preview.switchAria')}
                onChange={(value) => {
                  setPreviewEnabled(value)
                  setPreviewStatus(value ? 'switchOn' : 'switchOff')
                }}
              />
            </div>
          </div>
          <span className="appearance-preview__status" role="status">
            {previewStatusLabel}
          </span>
        </SettingsContent>
      </SettingsGroup>
    </div>
  )
}
