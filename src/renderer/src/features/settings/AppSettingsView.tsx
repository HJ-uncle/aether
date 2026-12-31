import { createContext, memo, useContext, useEffect, useMemo, useState, useSyncExternalStore, type JSX } from 'react'
import {
  DEFAULT_SETTINGS_SECTION,
  getSectionRequest,
  resolveSettingsSection,
  subscribeSectionRequest
} from './app-settings-navigation'
import { EngineSettingsView } from './EngineSettingsView'
import { connectionEditor } from './engine-connection-editor'
import { AccountSettingsView } from '../account/AccountSettingsView'
import { ConversationSettingsView } from './ConversationSettingsView'
import { UpdateSettingsView } from './UpdateSettingsView'
import { useUpdateSnapshot } from './use-update-snapshot'
import { hasAvailableAppUpdate } from '@shared/updates'
import { AppearanceSettingsView } from './AppearanceSettingsView'
import { FilesAndSearchSettingsView, type FilesSearchFocusTab } from './FilesAndSearchSettingsView'
import { KnowledgeMemorySettingsView, type KnowledgeMemoryTab } from './KnowledgeMemorySettingsView'
import { ExtensionsServicesSettingsView, type ExtensionsServiceTab } from './ExtensionsServicesSettingsView'
import { ModelsSettingsView } from '../models/ModelsSettingsView'
import type { SessionController } from '../sessions/session-presentation'
import { SecurityView } from '../security/SecurityView'
import { KeybindingsSettingsView } from './KeybindingsSettingsView'
import { RuntimeEnvironmentSettingsView } from './RuntimeEnvironmentSettingsView'
import { EditorSettingsView } from './EditorSettingsView'
import { TerminalSettingsView } from './TerminalSettingsView'
import { GitSettingsView } from './GitSettingsView'
import { BrowserSettingsView } from '../browser/BrowserSettingsView'
import { useBrowserState } from '../browser/browser-store'
import { DEFAULT_BROWSER_SETTINGS } from '@shared/browser'
import { getEditorDisplayOptions, onEditorDisplayOptionsChanged } from '@renderer/core/editor/editor-display-options'
import { DEFAULT_EDITOR_DISPLAY_OPTIONS } from '@renderer/core/editor/editor-display-options'
import { DEFAULT_TERMINAL_PREFERENCES, getTerminalPreferences, onTerminalPreferencesChanged } from '@renderer/features/terminal/terminal-preferences'
import { DEFAULT_GIT_AUTO_FETCH, DEFAULT_GIT_AUTO_FETCH_INTERVAL_MS, getGitPreferences, onGitPreferencesChanged } from '@renderer/core/git/git-pref'
import { getUserKeybindingRules, onUserKeybindingsChanged } from '@renderer/core/platform/user-keybindings'
import { DEFAULT_SETTINGS, type AppSettings } from '@shared/ipc'
import { defaultGraphicsMode } from '@shared/graphics'
import { useApp } from '@renderer/core/app-context'
import { useI18n, type CoreMessageKey } from '@renderer/core/i18n'
import { getSettingsDefinitions, onSettingsRegistryChanged, searchSettings, type SettingDefinition } from './settings-registry'
import type { IconName } from '@renderer/ui/icons'
import { Icon } from '@renderer/ui/icons'
import { ExtensionPage, extensionRegistry, extensionVisible, extensionId, useExtensionContext } from '../extensions'
import { PluginSettingsForm } from '../plugins/PluginSettingsForm'
import './settings-pages.css'

/**
 * 统一设置（主区固定标签，可关闭）
 *
 * 聚合各配置域的入口，避免功能散落在多个视图里：
 *   - 引擎管理：引擎运行方式 / 端口 / 启停（复用侧栏的引擎设置组件）
 *   - 外观：明暗模式与强调色
 *   - 文件：文件排除规则（files.exclude）
 *   - 搜索：搜索排除规则（search.exclude）
 *   - 模型：API Key 与模型管理
 *   - 安全：安全策略模式
 *   - 代码图：索引状态与重建
 * 各域组件保持独立注册的视图不变，这里只做壳 —— 后续新增配置域时
 * 在 SECTIONS 里加一行即可。
 */

type SettingsGroupId = 'general' | 'editor' | 'workspace' | 'features' | 'advanced'

interface SectionDefinition {
  id: string
  labelKey: CoreMessageKey
  icon: IconName
  group: SettingsGroupId
  descriptionKey: CoreMessageKey
  component: () => JSX.Element
}

interface Section {
  id: string
  label: string
  icon: IconName
  group: SettingsGroupId
  description: string
  component: () => JSX.Element
}

// 会话流式更新会重建 controller。只有依赖会话的分区订阅它，避免连带刷新导航和其他页面。
const ControllerContext = createContext<SessionController | null>(null)
const SubTabContext = createContext<{ tab?: string; nonce: number }>({ nonce: 0 })

function withController(View: (props: { controller: SessionController }) => JSX.Element): Section['component'] {
  return function SessionSection() {
    const controller = useContext(ControllerContext)
    if (!controller) throw new Error('Missing settings session controller')
    return <View controller={controller} />
  }
}

function FilesAndSearchSection(): JSX.Element {
  const { tab, nonce } = useContext(SubTabContext)
  const focusTab: FilesSearchFocusTab | undefined = tab === 'files' || tab === 'search' ? tab : undefined
  return <FilesAndSearchSettingsView focusTab={focusTab} focusNonce={nonce} />
}

function KnowledgeMemorySection(): JSX.Element {
  const controller = useContext(ControllerContext)
  const { tab, nonce } = useContext(SubTabContext)
  if (!controller) throw new Error('Missing settings session controller')
  const initialTab: KnowledgeMemoryTab = tab === 'memory' || tab === 'codegraph' ? tab : 'knowledge'
  return <KnowledgeMemorySettingsView controller={controller} initialTab={initialTab} tabNonce={nonce} />
}

function ExtensionsServicesSection(): JSX.Element {
  const { tab, nonce } = useContext(SubTabContext)
  const initialTab: ExtensionsServiceTab = tab === 'skills' ? 'skills' : 'mcp'
  return <ExtensionsServicesSettingsView initialTab={initialTab} tabNonce={nonce} />
}

const SECTION_DEFS: SectionDefinition[] = [
  {
    id: 'account',
    labelKey: 'settings.nav.account.label',
    icon: 'account-outline',
    group: 'general',
    descriptionKey: 'settings.nav.account.description',
    component: AccountSettingsView
  },
  {
    id: 'general',
    labelKey: 'settings.nav.general.label',
    icon: 'engine',
    group: 'general',
    descriptionKey: 'settings.nav.general.description',
    component: EngineSettingsView
  },
  {
    id: 'conversation',
    labelKey: 'settings.nav.conversation.label',
    icon: 'settings',
    group: 'general',
    descriptionKey: 'settings.nav.conversation.description',
    component: ConversationSettingsView
  },
  {
    id: 'appearance',
    labelKey: 'settings.nav.appearance.label',
    icon: 'palette',
    group: 'general',
    descriptionKey: 'settings.nav.appearance.description',
    component: AppearanceSettingsView
  },
  {
    id: 'updates',
    labelKey: 'settings.nav.updates.label',
    icon: 'cloud-download-outline',
    group: 'general',
    descriptionKey: 'settings.nav.updates.description',
    component: UpdateSettingsView
  },
  {
    id: 'editor',
    labelKey: 'settings.nav.editor.label',
    icon: 'file-edit-outline',
    group: 'editor',
    descriptionKey: 'settings.nav.editor.description',
    component: EditorSettingsView
  },
  {
    id: 'terminal',
    labelKey: 'settings.nav.terminal.label',
    icon: 'terminal',
    group: 'editor',
    descriptionKey: 'settings.nav.terminal.description',
    component: TerminalSettingsView
  },
  {
    id: 'models',
    labelKey: 'settings.nav.models.label',
    icon: 'model',
    group: 'workspace',
    descriptionKey: 'settings.nav.models.description',
    component: withController(ModelsSettingsView)
  },
  {
    id: 'files-search',
    labelKey: 'settings.nav.filesSearch.label',
    icon: 'search',
    group: 'workspace',
    descriptionKey: 'settings.nav.filesSearch.description',
    component: FilesAndSearchSection
  },
  {
    id: 'keybindings',
    labelKey: 'settings.nav.keybindings.label',
    icon: 'keyboard',
    group: 'workspace',
    descriptionKey: 'settings.nav.keybindings.description',
    component: KeybindingsSettingsView
  },
  {
    id: 'git',
    labelKey: 'settings.nav.git.label',
    icon: 'git',
    group: 'features',
    descriptionKey: 'settings.nav.git.description',
    component: GitSettingsView
  },
  {
    id: 'browser',
    labelKey: 'settings.nav.browser.label',
    icon: 'eye-outline',
    group: 'features',
    descriptionKey: 'settings.nav.browser.description',
    component: BrowserSettingsView
  },
  {
    id: 'security',
    labelKey: 'settings.nav.security.label',
    icon: 'shield',
    group: 'advanced',
    descriptionKey: 'settings.nav.security.description',
    component: SecurityView
  },
  {
    id: 'knowledge-memory',
    labelKey: 'settings.nav.knowledgeMemory.label',
    icon: 'brain',
    group: 'advanced',
    descriptionKey: 'settings.nav.knowledgeMemory.description',
    component: KnowledgeMemorySection
  },
  {
    id: 'extensions',
    labelKey: 'settings.nav.extensions.label',
    icon: 'package-variant-closed',
    group: 'advanced',
    descriptionKey: 'settings.nav.extensions.description',
    component: ExtensionsServicesSection
  },
  {
    id: 'environment',
    labelKey: 'settings.nav.environment.label',
    icon: 'code',
    group: 'advanced',
    descriptionKey: 'settings.nav.environment.description',
    component: RuntimeEnvironmentSettingsView
  }
]

const SECTION_GROUP_DEFS: { id: SettingsGroupId; labelKey: CoreMessageKey }[] = [
  { id: 'general', labelKey: 'settings.navGroup.general' },
  { id: 'editor', labelKey: 'settings.navGroup.editor' },
  { id: 'workspace', labelKey: 'settings.navGroup.workspace' },
  { id: 'features', labelKey: 'settings.navGroup.features' },
  { id: 'advanced', labelKey: 'settings.navGroup.advanced' }
]

export function AppSettingsView({ controller }: { controller: SessionController }): JSX.Element {
  return <ControllerContext.Provider value={controller}><SettingsPanel /></ControllerContext.Provider>
}

const SettingsPanel = memo(function SettingsPanel(): JSX.Element {
  const { locale, t } = useI18n()
  // Keep the address when switching tabs; closing Preferences discards the draft.
  useEffect(() => () => connectionEditor.clearDraft(), [])
  const updateAvailable = hasAvailableAppUpdate(useUpdateSnapshot())
  const extensionContext = useExtensionContext()
  const extensions = useSyncExternalStore(extensionRegistry.subscribe, extensionRegistry.getSnapshot)
  const sections: Section[] = useMemo(() => {
    void locale
    const baseSections: Section[] = SECTION_DEFS.map((item) => ({
      id: item.id,
      label: t(item.labelKey),
      icon: item.icon,
      group: item.group,
      description: t(item.descriptionKey),
      component: item.component
    }))
    const customSettings = extensions.settings.filter(item => extensionVisible(item.scope ?? 'global', item.when, extensionContext) &&
      extensions.pages.some(page => page.id === extensionId(item.identity.pluginId, item.page) && extensionVisible(page.scope, page.when, extensionContext)))
    const customPluginIds = new Set(customSettings.map(item => item.identity.pluginId))
    const autoSchemaSections: Section[] = extensionRegistry.getRegistrations()
      .filter(reg => Boolean(reg.application?.manifest.settingsSchema) && !customPluginIds.has(reg.identity.pluginId))
      .map(reg => ({
        id: extensionId(reg.identity.pluginId, 'settings-schema'),
        label: reg.application?.name ?? reg.identity.pluginId,
        icon: 'puzzle' as const,
        group: 'advanced' as const,
        description: t('settings.app.pluginConfigDesc', { pluginId: reg.identity.pluginId }),
        component: () => <PluginSettingsForm pluginId={reg.identity.pluginId} pluginName={reg.application?.name} />,
      }))
    return [
      ...baseSections,
      ...customSettings.map(item => ({
        id: item.id,
        label: item.title,
        icon: 'puzzle' as const,
        group: 'advanced' as const,
        description: t('settings.app.pluginSettingsDesc', { pluginId: item.identity.pluginId }),
        component: () => <ExtensionPage contributionId={extensionId(item.identity.pluginId, item.page)} context={extensionContext} />,
      })),
      ...autoSchemaSections,
    ]
  }, [extensions, extensionContext, locale, t])
  const { settings } = useApp()
  const request = useSyncExternalStore(subscribeSectionRequest, getSectionRequest)
  const editorOptions = useSyncExternalStore(onEditorDisplayOptionsChanged, getEditorDisplayOptions)
  const terminalPreferences = useSyncExternalStore(onTerminalPreferencesChanged, getTerminalPreferences)
  const gitPreferences = useSyncExternalStore(onGitPreferencesChanged, getGitPreferences)
  const userKeybindings = useSyncExternalStore(onUserKeybindingsChanged, getUserKeybindingRules)
  const settingDefinitions = useSyncExternalStore(onSettingsRegistryChanged, getSettingsDefinitions)
  const { settings: browserSettings } = useBrowserState()
  const initialTarget = resolveSettingsSection(request?.section ?? DEFAULT_SETTINGS_SECTION, request?.tab)
  const [active, setActive] = useState(initialTarget.section)
  const [subTabState, setSubTabState] = useState<{ tab?: string; nonce: number }>({
    tab: initialTarget.tab,
    nonce: request?.nonce ?? 0
  })
  const [consumedNonce, setConsumedNonce] = useState(request?.nonce ?? 0)
  const [query, setQuery] = useState('')
  const [modifiedOnly, setModifiedOnly] = useState(false)
  // 渲染期消费新请求（React 官方「渲染时调整 state」模式）：覆盖「已挂载时再次跳转」的场景
  if (request && request.nonce !== consumedNonce) {
    const resolved = resolveSettingsSection(request.section, request.tab)
    setConsumedNonce(request.nonce)
    setActive(resolved.section)
    setSubTabState({ tab: resolved.tab, nonce: request.nonce })
  }
  const selectSection = (sectionId: string, tab?: string): void => {
    const resolved = resolveSettingsSection(sectionId, tab)
    setActive(resolved.section)
    if (resolved.tab !== undefined) {
      setSubTabState((previous) => ({ tab: resolved.tab, nonce: previous.nonce + 1 }))
    }
  }
  const modifiedKeys = useMemo(() => {
    const keys = getModifiedKeys(settings, editorOptions, terminalPreferences, gitPreferences, userKeybindings)
    for (const key of ['homeUrl', 'zoomFactor', 'defaultViewport', 'persistSession', 'aiEnabled'] as const) {
      if (JSON.stringify(browserSettings[key]) !== JSON.stringify(DEFAULT_BROWSER_SETTINGS[key])) keys.add(`browser.${key}`)
    }
    return keys
  }, [browserSettings, editorOptions, gitPreferences, settings, terminalPreferences, userKeybindings])
  const results = useMemo(() => {
    const candidates = query.trim()
      ? searchSettings(query, undefined, modifiedKeys)
      : settingDefinitions
    return modifiedOnly ? candidates.filter((item) => modifiedKeys.has(item.key)) : candidates
  }, [modifiedKeys, modifiedOnly, query, settingDefinitions])
  const visibleSections = useMemo(() => {
    if (!query.trim() && !modifiedOnly) return sections
    const ids = new Set(results.map((result) => resolveSettingsSection(result.section, result.subTab).section))
    return sections.filter((item) => ids.has(item.id) || (!modifiedOnly && item.id.startsWith('plugin:') && item.label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())))
  }, [modifiedOnly, query, results, sections])
  const visibleGroups = useMemo(
    () => SECTION_GROUP_DEFS
      .map((group) => ({ ...group, label: t(group.labelKey), items: visibleSections.filter((item) => item.group === group.id) }))
      .filter((group) => group.items.length > 0),
    [t, visibleSections]
  )
  const section = sections.find((item) => item.id === active) ?? sections[0]
  const visibleSection = visibleSections.find((item) => item.id === section.id) ?? visibleSections[0] ?? section
  const SectionBody = visibleSection.component
  const selectedSectionId = visibleSection.id
  const resultLabel = (result: SettingDefinition): string => {
    const resolved = resolveSettingsSection(result.section, result.subTab).section
    return sections.find((item) => item.id === resolved)?.label ?? result.section
  }

  return (
    <div className="app-settings">
      <aside className="app-settings__nav" aria-label={t('settings.app.navAria')}>
        <div className="app-settings__toolbar" role="search">
          <div className="app-settings__search-wrap ui-input-shell ui-input-shell--compact">
            <Icon name="magnify" size={14} />
            <input
              className="app-settings__search ui-input-field"
              aria-label={t('settings.app.searchAria')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('settings.app.searchPlaceholder')}
            />
            {query ? (
              <button type="button" className="app-settings__search-clear" aria-label={t('settings.app.searchClearAria')} onClick={() => setQuery('')}>
                <Icon name="close" size={13} />
              </button>
            ) : null}
            <button
              type="button"
              className={`app-settings__filter${modifiedOnly ? ' is-active' : ''}`}
              aria-pressed={modifiedOnly}
              title={t('settings.app.filterModifiedTitle')}
              onClick={() => setModifiedOnly((value) => !value)}
            >
              <Icon name="filter-remove" size={14} />
            </button>
          </div>
          {query.trim() ? (
            <div className="app-settings__search-results" role="listbox" aria-label={t('settings.app.searchResultsAria')}>
              {results.length > 0 ? results.map((result) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={result.section === selectedSectionId}
                  className="app-settings__search-result"
                  key={result.key}
                  onClick={() => {
                    selectSection(result.section, result.subTab)
                    setQuery('')
                  }}
                >
                  <span className="app-settings__search-result-copy">
                    <strong>{result.label}</strong>
                    <small>{result.description}</small>
                  </span>
                  <span className="app-settings__search-result-meta">{resultLabel(result)}</span>
                </button>
              )) : <div className="app-settings__search-empty">{t('settings.app.searchEmpty')}</div>}
            </div>
          ) : null}
        </div>
        <div className="app-settings__nav-list" role="tablist" aria-label={t('settings.app.navAria')}>
          {visibleGroups.map((group, groupIndex) => (
            <div className="app-settings__nav-group" key={group.id} role="presentation">
              {groupIndex > 0 ? <div className="app-settings__nav-sep" role="separator" /> : null}
              {group.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={item.id === active}
                  aria-label={item.label}
                  title={item.id === 'updates' && updateAvailable ? t('settings.app.updatesAvailableTitle', { label: item.label }) : item.label}
                  className={`app-settings__nav-item${item.id === active ? ' is-active' : ''}`}
                  onClick={() => setActive(item.id)}
                >
                  <Icon name={item.icon} size={15} />
                  <span>{item.label}</span>
                  {item.id === 'updates' && updateAvailable ? <i className="app-settings__nav-dot" aria-hidden="true" /> : null}
                </button>
              ))}
            </div>
          ))}
        </div>
        {query.trim() && visibleSections.length === 0 ? <p className="app-settings__nav-empty">{t('settings.app.navEmpty')}</p> : null}
      </aside>
      <main className="app-settings__body">
        <header className="app-settings__header" aria-label={t('settings.app.sectionHeaderAria', { label: visibleSection.label })}>
          <h1 className="app-settings__title">{visibleSection.label}</h1>
          <p className="app-settings__subtitle">{visibleSection.description}</p>
        </header>
        <SubTabContext.Provider value={subTabState}>
          <SectionBody />
        </SubTabContext.Provider>
      </main>
    </div>
  )
})

function getModifiedKeys(
  settings: AppSettings,
  editorOptions: ReturnType<typeof getEditorDisplayOptions>,
  terminalPreferences: ReturnType<typeof getTerminalPreferences>,
  gitPreferences: ReturnType<typeof getGitPreferences>,
  userKeybindings: ReturnType<typeof getUserKeybindingRules>
): Set<string> {
  const modified = new Set<string>()
  if (editorOptions.fontFamily !== DEFAULT_EDITOR_DISPLAY_OPTIONS.fontFamily) modified.add('editor.fontFamily')
  if (editorOptions.fontSize !== DEFAULT_EDITOR_DISPLAY_OPTIONS.fontSize) modified.add('editor.fontSize')
  if (editorOptions.lineHeight !== DEFAULT_EDITOR_DISPLAY_OPTIONS.lineHeight) modified.add('editor.lineHeight')
  if (editorOptions.fontLigatures !== DEFAULT_EDITOR_DISPLAY_OPTIONS.fontLigatures) modified.add('editor.fontLigatures')
  if (editorOptions.tabSize !== DEFAULT_EDITOR_DISPLAY_OPTIONS.tabSize) modified.add('editor.tabSize')
  if (editorOptions.wordWrap !== DEFAULT_EDITOR_DISPLAY_OPTIONS.wordWrap) modified.add('editor.wordWrap')
  if (editorOptions.minimapEnabled !== DEFAULT_EDITOR_DISPLAY_OPTIONS.minimapEnabled) modified.add('editor.minimap.enabled')
  if (terminalPreferences.fontFamily !== DEFAULT_TERMINAL_PREFERENCES.fontFamily) modified.add('terminal.integrated.fontFamily')
  if (terminalPreferences.fontSize !== DEFAULT_TERMINAL_PREFERENCES.fontSize) modified.add('terminal.integrated.fontSize')
  if (terminalPreferences.lineHeight !== DEFAULT_TERMINAL_PREFERENCES.lineHeight) modified.add('terminal.integrated.lineHeight')
  if (terminalPreferences.cursorBlink !== DEFAULT_TERMINAL_PREFERENCES.cursorBlink) modified.add('terminal.integrated.cursorBlinking')
  if (terminalPreferences.scrollback !== DEFAULT_TERMINAL_PREFERENCES.scrollback) modified.add('terminal.integrated.scrollback')
  if (gitPreferences.autoFetch !== DEFAULT_GIT_AUTO_FETCH) modified.add('git.autofetch')
  if (gitPreferences.autoFetchIntervalMs !== DEFAULT_GIT_AUTO_FETCH_INTERVAL_MS) modified.add('git.autofetchInterval')
  if (userKeybindings.length > 0) modified.add('aether.keybindings')
  if (JSON.stringify(settings.filesExclude) !== JSON.stringify(DEFAULT_SETTINGS.filesExclude)) modified.add('files.exclude')
  if (JSON.stringify(settings.searchExclude) !== JSON.stringify(DEFAULT_SETTINGS.searchExclude)) modified.add('search.exclude')
  if (settings.engineMode !== DEFAULT_SETTINGS.engineMode) modified.add('aether.engine.mode')
  if (settings.autoStartEngine !== DEFAULT_SETTINGS.autoStartEngine) modified.add('aether.engine.autoStart')
  const graphicsDefault = defaultGraphicsMode(typeof navigator !== 'undefined' && /Win/i.test(navigator.platform) ? 'win32' : 'other')
  if (settings.graphicsMode !== graphicsDefault) modified.add('aether.graphicsMode')
  if (settings.visualEffects !== DEFAULT_SETTINGS.visualEffects) modified.add('aether.visualEffects')
  if (settings.appearance !== DEFAULT_SETTINGS.appearance) modified.add('aether.appearance.theme')
  if (settings.language !== DEFAULT_SETTINGS.language) modified.add('aether.language')
  if (settings.accent !== DEFAULT_SETTINGS.accent || settings.customAccentColor !== DEFAULT_SETTINGS.customAccentColor) modified.add('aether.appearance.accent')
  if (settings.showConversationUsage !== DEFAULT_SETTINGS.showConversationUsage) modified.add('aether.conversationUsage')
  if (settings.showNextStepRecommendations !== DEFAULT_SETTINGS.showNextStepRecommendations) modified.add('aether.nextStepRecommendations')
  if (settings.sendKeyMode !== DEFAULT_SETTINGS.sendKeyMode) modified.add('aether.sendKeyMode')
  if (settings.autoArchiveInactiveDays !== DEFAULT_SETTINGS.autoArchiveInactiveDays) modified.add('aether.autoArchiveInactiveDays')
  if (settings.lastModelId !== DEFAULT_SETTINGS.lastModelId) modified.add('aether.models.default')
  return modified
}
