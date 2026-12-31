/**
 * Settings metadata is deliberately separate from page components.
 *
 * Every registered setting is searchable because the setting id, label,
 * description, aliases, and scope are data. Keeping the same small registry
 * here lets new settings pages be added without turning AppSettingsView into
 * another hand-maintained search switch statement.
 */

import { onLocaleDidChange, t } from '@renderer/core/i18n'

export type SettingsScope = 'user' | 'workspace' | 'both'

export interface SettingDefinition {
  key: string
  label: string
  labelKey?: string
  description: string
  descriptionKey?: string
  section: string
  subTab?: string
  category: string
  categoryKey?: string
  scope: SettingsScope
  keywords?: string[]
  tags?: string[]
}

export const SETTINGS_DEFINITIONS: readonly SettingDefinition[] = [
  {
    key: 'aether.language',
    get label() { return t('settings.language.label') },
    labelKey: 'settings.language.label',
    get description() { return t('settings.language.registryDescription') },
    descriptionKey: 'settings.language.registryDescription',
    section: 'appearance',
    get category() { return t('settings.language.category') },
    categoryKey: 'settings.language.category',
    scope: 'user',
    keywords: ['language', 'locale', 'i18n', 'english', 'chinese', 'display language', '语言', '界面语言', '显示语言', '国际化', '多语言', '简体中文', '繁體中文']
  },
  {
    key: 'aether.updates',
    get label() { return t('settings.registry.updates.label') },
    labelKey: 'settings.registry.updates.label',
    get description() { return t('settings.registry.updates.description') },
    descriptionKey: 'settings.registry.updates.description',
    section: 'updates',
    get category() { return t('settings.registry.updates.category') },
    categoryKey: 'settings.registry.updates.category',
    scope: 'user',
    keywords: ['检查更新', '升级', '稳定版', '测试版', 'beta', 'version', 'update']
  },
  {
    key: 'aether.graphicsMode',
    get label() { return t('settings.registry.graphicsMode.label') },
    labelKey: 'settings.registry.graphicsMode.label',
    get description() { return t('settings.registry.graphicsMode.description') },
    descriptionKey: 'settings.registry.graphicsMode.description',
    section: 'appearance',
    get category() { return t('settings.registry.category.appearanceGraphics') },
    categoryKey: 'settings.registry.category.appearanceGraphics',
    scope: 'user',
    keywords: ['GPU', 'graphics', '性能', '卡顿', '显卡', '硬件加速']
  },
  {
    key: 'aether.visualEffects',
    get label() { return t('settings.registry.visualEffects.label') },
    labelKey: 'settings.registry.visualEffects.label',
    get description() { return t('settings.registry.visualEffects.description') },
    descriptionKey: 'settings.registry.visualEffects.description',
    section: 'appearance',
    get category() { return t('settings.registry.category.appearanceGraphics') },
    categoryKey: 'settings.registry.category.appearanceGraphics',
    scope: 'user',
    keywords: ['blur', '玻璃', '毛玻璃', '磨砂', '透明度', '卡顿', '性能']
  },
  {
    key: 'aether.storage.cache',
    get label() { return t('settings.registry.storageCache.label') },
    labelKey: 'settings.registry.storageCache.label',
    get description() { return t('settings.registry.storageCache.description') },
    descriptionKey: 'settings.registry.storageCache.description',
    section: 'appearance',
    get category() { return t('settings.registry.category.appearanceCache') },
    categoryKey: 'settings.registry.category.appearanceCache',
    scope: 'user',
    keywords: ['cache', 'storage', '清理', '缓存', '缩略图', '释放空间', '磁盘', '内存']
  },
  {
    key: 'aether.conversationUsage',
    get label() { return t('settings.registry.conversationUsage.label') },
    labelKey: 'settings.registry.conversationUsage.label',
    get description() { return t('settings.registry.conversationUsage.description') },
    descriptionKey: 'settings.registry.conversationUsage.description',
    section: 'conversation',
    get category() { return t('settings.registry.category.conversation') },
    categoryKey: 'settings.registry.category.conversation',
    scope: 'user',
    keywords: ['usage', 'tokens', 'model', '显示会话用量', '会话用量', '词元', 'Token', '用量', '耗时', '对话']
  },
  {
    key: 'aether.nextStepRecommendations',
    get label() { return t('settings.registry.nextStepRecommendations.label') },
    labelKey: 'settings.registry.nextStepRecommendations.label',
    get description() { return t('settings.registry.nextStepRecommendations.description') },
    descriptionKey: 'settings.registry.nextStepRecommendations.description',
    section: 'conversation',
    get category() { return t('settings.registry.category.conversation') },
    categoryKey: 'settings.registry.category.conversation',
    scope: 'user',
    keywords: ['recommendation', 'suggestion', 'follow-up', '下一步建议', '追问', '推荐', '后续建议', '对话']
  },
  {
    key: 'aether.sendKeyMode',
    get label() { return t('settings.registry.sendKeyMode.label') },
    labelKey: 'settings.registry.sendKeyMode.label',
    get description() { return t('settings.registry.sendKeyMode.description') },
    descriptionKey: 'settings.registry.sendKeyMode.description',
    section: 'conversation',
    get category() { return t('settings.registry.category.conversation') },
    categoryKey: 'settings.registry.category.conversation',
    scope: 'user',
    keywords: ['send', 'enter', 'shortcut', '发送快捷键', '回车', '快捷键', '对话']
  },
  {
    key: 'aether.autoArchiveInactiveDays',
    get label() { return t('settings.registry.autoArchiveInactiveDays.label') },
    labelKey: 'settings.registry.autoArchiveInactiveDays.label',
    get description() { return t('settings.registry.autoArchiveInactiveDays.description') },
    descriptionKey: 'settings.registry.autoArchiveInactiveDays.description',
    section: 'conversation',
    get category() { return t('settings.registry.category.conversation') },
    categoryKey: 'settings.registry.category.conversation',
    scope: 'user',
    keywords: ['archive', 'inactive', '自动归档', '不活跃', '归档', '会话']
  },
  {
    key: 'aether.loopGovernance',
    get label() { return t('settings.registry.loopGovernance.label') },
    labelKey: 'settings.registry.loopGovernance.label',
    get description() { return t('settings.registry.loopGovernance.description') },
    descriptionKey: 'settings.registry.loopGovernance.description',
    section: 'conversation',
    get category() { return t('settings.registry.category.conversation') },
    categoryKey: 'settings.registry.category.conversation',
    scope: 'user',
    keywords: ['governance', 'loop', '循环', '死循环', '智能循环保护', '防死循环', '执行策略']
  },
  {
    key: 'aether.account.profile',
    get label() { return t('settings.registry.accountProfile.label') },
    labelKey: 'settings.registry.accountProfile.label',
    get description() { return t('settings.registry.accountProfile.description') },
    descriptionKey: 'settings.registry.accountProfile.description',
    section: 'account',
    get category() { return t('settings.registry.category.account') },
    categoryKey: 'settings.registry.category.account',
    scope: 'user',
    keywords: ['account', 'profile', 'login', 'oauth', '个人资料', '登录', '账号', '姓名', '邮箱', '凭证', '备份', '高级认证', 'API Key', 'JWT', 'Bearer']
  },
  {
    key: 'editor.fontFamily',
    get label() { return t('settings.registry.editorFontFamily.label') },
    labelKey: 'settings.registry.editorFontFamily.label',
    get description() { return t('settings.registry.editorFontFamily.description') },
    descriptionKey: 'settings.registry.editorFontFamily.description',
    section: 'editor',
    get category() { return t('settings.registry.category.editorFont') },
    categoryKey: 'settings.registry.category.editorFont',
    scope: 'user',
    keywords: ['font', '字体', 'family']
  },
  {
    key: 'editor.fontSize',
    get label() { return t('settings.registry.editorFontSize.label') },
    labelKey: 'settings.registry.editorFontSize.label',
    get description() { return t('settings.registry.editorFontSize.description') },
    descriptionKey: 'settings.registry.editorFontSize.description',
    section: 'editor',
    get category() { return t('settings.registry.category.editorFont') },
    categoryKey: 'settings.registry.category.editorFont',
    scope: 'user',
    keywords: ['font', '字体', 'size']
  },
  {
    key: 'editor.lineHeight',
    get label() { return t('settings.registry.editorLineHeight.label') },
    labelKey: 'settings.registry.editorLineHeight.label',
    get description() { return t('settings.registry.editorLineHeight.description') },
    descriptionKey: 'settings.registry.editorLineHeight.description',
    section: 'editor',
    get category() { return t('settings.registry.category.editorFont') },
    categoryKey: 'settings.registry.category.editorFont',
    scope: 'user',
    keywords: ['line', 'height', '行距']
  },
  {
    key: 'editor.tabSize',
    get label() { return t('settings.registry.editorTabSize.label') },
    labelKey: 'settings.registry.editorTabSize.label',
    get description() { return t('settings.registry.editorTabSize.description') },
    descriptionKey: 'settings.registry.editorTabSize.description',
    section: 'editor',
    get category() { return t('settings.registry.category.editorFormat') },
    categoryKey: 'settings.registry.category.editorFormat',
    scope: 'user',
    keywords: ['indent', 'tab', '缩进']
  },
  {
    key: 'editor.fontLigatures',
    get label() { return t('settings.registry.editorFontLigatures.label') },
    labelKey: 'settings.registry.editorFontLigatures.label',
    get description() { return t('settings.registry.editorFontLigatures.description') },
    descriptionKey: 'settings.registry.editorFontLigatures.description',
    section: 'editor',
    get category() { return t('settings.registry.category.editorFont') },
    categoryKey: 'settings.registry.category.editorFont',
    scope: 'user',
    keywords: ['ligatures', '连字']
  },
  {
    key: 'terminal.integrated.fontFamily',
    get label() { return t('settings.registry.terminalFontFamily.label') },
    labelKey: 'settings.registry.terminalFontFamily.label',
    get description() { return t('settings.registry.terminalFontFamily.description') },
    descriptionKey: 'settings.registry.terminalFontFamily.description',
    section: 'terminal',
    get category() { return t('settings.registry.category.terminal') },
    categoryKey: 'settings.registry.category.terminal',
    scope: 'user',
    keywords: ['terminal', 'font', '字体', '终端']
  },
  {
    key: 'terminal.integrated.fontSize',
    get label() { return t('settings.registry.terminalFontSize.label') },
    labelKey: 'settings.registry.terminalFontSize.label',
    get description() { return t('settings.registry.terminalFontSize.description') },
    descriptionKey: 'settings.registry.terminalFontSize.description',
    section: 'terminal',
    get category() { return t('settings.registry.category.terminal') },
    categoryKey: 'settings.registry.category.terminal',
    scope: 'user',
    keywords: ['terminal', 'font', 'size', '字号', '终端']
  },
  {
    key: 'terminal.integrated.lineHeight',
    get label() { return t('settings.registry.terminalLineHeight.label') },
    labelKey: 'settings.registry.terminalLineHeight.label',
    get description() { return t('settings.registry.terminalLineHeight.description') },
    descriptionKey: 'settings.registry.terminalLineHeight.description',
    section: 'terminal',
    get category() { return t('settings.registry.category.terminal') },
    categoryKey: 'settings.registry.category.terminal',
    scope: 'user',
    keywords: ['terminal', 'line', 'height', '行高', '终端']
  },
  {
    key: 'terminal.integrated.cursorBlinking',
    get label() { return t('settings.registry.terminalCursorBlinking.label') },
    labelKey: 'settings.registry.terminalCursorBlinking.label',
    get description() { return t('settings.registry.terminalCursorBlinking.description') },
    descriptionKey: 'settings.registry.terminalCursorBlinking.description',
    section: 'terminal',
    get category() { return t('settings.registry.category.terminal') },
    categoryKey: 'settings.registry.category.terminal',
    scope: 'user',
    keywords: ['terminal', 'cursor', 'blink', '光标', '闪烁']
  },
  {
    key: 'terminal.integrated.scrollback',
    get label() { return t('settings.registry.terminalScrollback.label') },
    labelKey: 'settings.registry.terminalScrollback.label',
    get description() { return t('settings.registry.terminalScrollback.description') },
    descriptionKey: 'settings.registry.terminalScrollback.description',
    section: 'terminal',
    get category() { return t('settings.registry.category.terminal') },
    categoryKey: 'settings.registry.category.terminal',
    scope: 'user',
    keywords: ['terminal', 'scrollback', 'history', '滚动', '终端']
  },
  {
    key: 'editor.wordWrap',
    get label() { return t('settings.registry.editorWordWrap.label') },
    labelKey: 'settings.registry.editorWordWrap.label',
    get description() { return t('settings.registry.editorWordWrap.description') },
    descriptionKey: 'settings.registry.editorWordWrap.description',
    section: 'editor',
    get category() { return t('settings.registry.category.editorFormat') },
    categoryKey: 'settings.registry.category.editorFormat',
    scope: 'user',
    keywords: ['wrap', 'word', '换行']
  },
  {
    key: 'editor.minimap.enabled',
    get label() { return t('settings.registry.editorMinimap.label') },
    labelKey: 'settings.registry.editorMinimap.label',
    get description() { return t('settings.registry.editorMinimap.description') },
    descriptionKey: 'settings.registry.editorMinimap.description',
    section: 'editor',
    get category() { return t('settings.registry.category.editorMinimap') },
    categoryKey: 'settings.registry.category.editorMinimap',
    scope: 'user',
    keywords: ['minimap', '小地图', 'overview']
  },
  {
    key: 'files.exclude',
    get label() { return t('settings.registry.filesExclude.label') },
    labelKey: 'settings.registry.filesExclude.label',
    get description() { return t('settings.registry.filesExclude.description') },
    descriptionKey: 'settings.registry.filesExclude.description',
    section: 'files-search',
    subTab: 'files',
    get category() { return t('settings.registry.category.filesSearch') },
    categoryKey: 'settings.registry.category.filesSearch',
    scope: 'workspace',
    keywords: ['explorer', 'exclude', '文件', '排除', '文件排除']
  },
  {
    key: 'search.exclude',
    get label() { return t('settings.registry.searchExclude.label') },
    labelKey: 'settings.registry.searchExclude.label',
    get description() { return t('settings.registry.searchExclude.description') },
    descriptionKey: 'settings.registry.searchExclude.description',
    section: 'files-search',
    subTab: 'search',
    get category() { return t('settings.registry.category.filesSearch') },
    categoryKey: 'settings.registry.category.filesSearch',
    scope: 'workspace',
    keywords: ['search', 'exclude', '搜索', '排除', '搜索排除']
  },
  {
    key: 'aether.engine.mode',
    get label() { return t('settings.registry.engineMode.label') },
    labelKey: 'settings.registry.engineMode.label',
    get description() { return t('settings.registry.engineMode.description') },
    descriptionKey: 'settings.registry.engineMode.description',
    section: 'general',
    get category() { return t('settings.registry.category.engine') },
    categoryKey: 'settings.registry.category.engine',
    scope: 'user',
    keywords: ['engine', 'remote', 'embedded', '引擎', '远程', '服务地址', '实例令牌', '管理后台']
  },
  {
    key: 'aether.engine.autoStart',
    get label() { return t('settings.registry.engineAutoStart.label') },
    labelKey: 'settings.registry.engineAutoStart.label',
    get description() { return t('settings.registry.engineAutoStart.description') },
    descriptionKey: 'settings.registry.engineAutoStart.description',
    section: 'general',
    get category() { return t('settings.registry.category.engine') },
    categoryKey: 'settings.registry.category.engine',
    scope: 'user',
    keywords: ['engine', 'startup', '自动启动']
  },
  {
    key: 'aether.appearance.theme',
    get label() { return t('settings.registry.appearanceTheme.label') },
    labelKey: 'settings.registry.appearanceTheme.label',
    get description() { return t('settings.registry.appearanceTheme.description') },
    descriptionKey: 'settings.registry.appearanceTheme.description',
    section: 'appearance',
    get category() { return t('settings.registry.category.appearance') },
    categoryKey: 'settings.registry.category.appearance',
    scope: 'user',
    keywords: ['theme', 'dark', 'light', '主题', '深色', '浅色']
  },
  {
    key: 'aether.appearance.accent',
    get label() { return t('settings.registry.appearanceAccent.label') },
    labelKey: 'settings.registry.appearanceAccent.label',
    get description() { return t('settings.registry.appearanceAccent.description') },
    descriptionKey: 'settings.registry.appearanceAccent.description',
    section: 'appearance',
    get category() { return t('settings.registry.category.appearance') },
    categoryKey: 'settings.registry.category.appearance',
    scope: 'user',
    keywords: ['accent', 'color', 'custom', 'hex', '强调色', '自定义颜色', '色值']
  },
  {
    key: 'aether.subagents.concurrency',
    get label() { return t('settings.registry.subagentsConcurrency.label') },
    labelKey: 'settings.registry.subagentsConcurrency.label',
    get description() { return t('settings.registry.subagentsConcurrency.description') },
    descriptionKey: 'settings.registry.subagentsConcurrency.description',
    section: 'conversation',
    get category() { return t('settings.registry.category.conversation') },
    categoryKey: 'settings.registry.category.conversation',
    scope: 'user',
    keywords: ['subagent', 'concurrency', 'parallel', '子代理', '并发', '并行', '排队', '上限', '执行策略']
  },
  {
    key: 'aether.models.default',
    get label() { return t('settings.registry.modelsDefault.label') },
    labelKey: 'settings.registry.modelsDefault.label',
    get description() { return t('settings.registry.modelsDefault.description') },
    descriptionKey: 'settings.registry.modelsDefault.description',
    section: 'models',
    get category() { return t('settings.registry.category.models') },
    categoryKey: 'settings.registry.category.models',
    scope: 'user',
    keywords: ['model', '模型', 'default', '默认']
  },
  {
    key: 'aether.security.mode',
    get label() { return t('settings.registry.securityMode.label') },
    labelKey: 'settings.registry.securityMode.label',
    get description() { return t('settings.registry.securityMode.description') },
    descriptionKey: 'settings.registry.securityMode.description',
    section: 'security',
    get category() { return t('settings.registry.category.security') },
    categoryKey: 'settings.registry.category.security',
    scope: 'user',
    keywords: ['security', 'permission', '安全', '权限', 'Guardian', '语义自动审批', '低风险命令自动审查', '源码变更保护', '多会话防覆盖保护', '沙箱域名出网代理', '联网白名单', 'proxy-only', '策略规则']
  },
  {
    key: 'aether.codegraph.index',
    get label() { return t('settings.registry.codegraphIndex.label') },
    labelKey: 'settings.registry.codegraphIndex.label',
    get description() { return t('settings.registry.codegraphIndex.description') },
    descriptionKey: 'settings.registry.codegraphIndex.description',
    section: 'knowledge-memory',
    subTab: 'codegraph',
    get category() { return t('settings.registry.category.knowledgeMemory') },
    categoryKey: 'settings.registry.category.knowledgeMemory',
    scope: 'workspace',
    keywords: ['codegraph', 'graph', 'index', 'symbol', '代码图', '代码图索引', '代码索引', '符号', '调用链']
  },
  {
    key: 'aether.mcp.servers',
    get label() { return t('settings.registry.mcpServers.label') },
    labelKey: 'settings.registry.mcpServers.label',
    get description() { return t('settings.registry.mcpServers.description') },
    descriptionKey: 'settings.registry.mcpServers.description',
    section: 'extensions',
    subTab: 'mcp',
    get category() { return t('settings.registry.category.extensions') },
    categoryKey: 'settings.registry.category.extensions',
    scope: 'user',
    keywords: ['mcp', 'Model Context Protocol', 'server', 'extension', '外部服务', '服务', '扩展']
  },
  {
    key: 'aether.skills.registry',
    get label() { return t('settings.registry.skillsRegistry.label') },
    labelKey: 'settings.registry.skillsRegistry.label',
    get description() { return t('settings.registry.skillsRegistry.description') },
    descriptionKey: 'settings.registry.skillsRegistry.description',
    section: 'extensions',
    subTab: 'skills',
    get category() { return t('settings.registry.category.extensions') },
    categoryKey: 'settings.registry.category.extensions',
    scope: 'user',
    keywords: ['skill', 'extension', '技能', '扩展']
  },
  {
    key: 'aether.knowledge.bases',
    get label() { return t('settings.registry.knowledgeBases.label') },
    labelKey: 'settings.registry.knowledgeBases.label',
    get description() { return t('settings.registry.knowledgeBases.description') },
    descriptionKey: 'settings.registry.knowledgeBases.description',
    section: 'knowledge-memory',
    subTab: 'knowledge',
    get category() { return t('settings.registry.category.knowledgeMemory') },
    categoryKey: 'settings.registry.category.knowledgeMemory',
    scope: 'user',
    keywords: ['knowledge', 'search', '知识库', '检索']
  },
  {
    key: 'aether.memory.scope',
    get label() { return t('settings.registry.memoryScope.label') },
    labelKey: 'settings.registry.memoryScope.label',
    get description() { return t('settings.registry.memoryScope.description') },
    descriptionKey: 'settings.registry.memoryScope.description',
    section: 'knowledge-memory',
    subTab: 'memory',
    get category() { return t('settings.registry.category.knowledgeMemory') },
    categoryKey: 'settings.registry.category.knowledgeMemory',
    scope: 'user',
    keywords: ['memory', '记忆体', '记忆', '长期记忆', 'session', '会话']
  },
  {
    key: 'aether.keybindings',
    get label() { return t('settings.registry.keybindings.label') },
    labelKey: 'settings.registry.keybindings.label',
    get description() { return t('settings.registry.keybindings.description') },
    descriptionKey: 'settings.registry.keybindings.description',
    section: 'keybindings',
    get category() { return t('settings.registry.category.workspace') },
    categoryKey: 'settings.registry.category.workspace',
    scope: 'user',
    keywords: ['keyboard', 'shortcut', 'keybinding', '键盘', '快捷键']
  },
  {
    key: 'git.autofetch',
    get label() { return t('settings.registry.gitAutofetch.label') },
    labelKey: 'settings.registry.gitAutofetch.label',
    get description() { return t('settings.registry.gitAutofetch.description') },
    descriptionKey: 'settings.registry.gitAutofetch.description',
    section: 'git',
    get category() { return t('settings.registry.category.git') },
    categoryKey: 'settings.registry.category.git',
    scope: 'user',
    keywords: ['git', 'scm', 'fetch', '源代码管理', '同步']
  },
  {
    key: 'git.autofetchInterval',
    get label() { return t('settings.registry.gitAutofetchInterval.label') },
    labelKey: 'settings.registry.gitAutofetchInterval.label',
    get description() { return t('settings.registry.gitAutofetchInterval.description') },
    descriptionKey: 'settings.registry.gitAutofetchInterval.description',
    section: 'git',
    get category() { return t('settings.registry.category.git') },
    categoryKey: 'settings.registry.category.git',
    scope: 'user',
    keywords: ['git', 'scm', 'interval', '间隔', '同步']
  },
  {
    key: 'aether.environment.toolchains',
    get label() { return t('settings.registry.environmentToolchains.label') },
    labelKey: 'settings.registry.environmentToolchains.label',
    get description() { return t('settings.registry.environmentToolchains.description') },
    descriptionKey: 'settings.registry.environmentToolchains.description',
    section: 'environment',
    get category() { return t('settings.registry.category.environment') },
    categoryKey: 'settings.registry.category.environment',
    scope: 'user',
    keywords: ['environment', 'toolchain', 'node', 'python', 'git', 'ripgrep', 'rg', 'path', '运行环境', '开发环境', '工具链']
  },
  {
    key: 'aether.environment.ffmpeg',
    get label() { return t('settings.registry.environmentFfmpeg.label') },
    labelKey: 'settings.registry.environmentFfmpeg.label',
    get description() { return t('settings.registry.environmentFfmpeg.description') },
    descriptionKey: 'settings.registry.environmentFfmpeg.description',
    section: 'environment',
    get category() { return t('settings.registry.category.environment') },
    categoryKey: 'settings.registry.category.environment',
    scope: 'user',
    keywords: ['ffmpeg', 'ffprobe', 'video', 'audio', 'mp4', 'media', '运行环境', '开发环境', '音视频', '转码']
  }

]

let registeredDefinitions: readonly SettingDefinition[] = SETTINGS_DEFINITIONS
let localizedSnapshot: readonly SettingDefinition[] | null = null
const registryListeners = new Set<() => void>()

function localizeDefinition(setting: SettingDefinition): SettingDefinition {
  if (!setting.labelKey && !setting.descriptionKey && !setting.categoryKey) return setting
  return {
    ...setting,
    ...(setting.labelKey ? { label: t(setting.labelKey) } : {}),
    ...(setting.descriptionKey ? { description: t(setting.descriptionKey) } : {}),
    ...(setting.categoryKey ? { category: t(setting.categoryKey) } : {})
  }
}

function invalidateRegistrySnapshot(): void {
  localizedSnapshot = null
  for (const listener of registryListeners) listener()
}

onLocaleDidChange(invalidateRegistrySnapshot)

/** 扩展可以注册自己的设置元数据；读写行为仍由扩展页面或适配器负责。 */
export function registerSettings(definitions: SettingDefinition | readonly SettingDefinition[]): () => void {
  const additions = Array.isArray(definitions) ? definitions : [definitions]
  const keys = new Set(registeredDefinitions.map((setting) => setting.key))
  const accepted = additions.filter((setting) => !keys.has(setting.key))
  if (accepted.length === 0) return () => {}
  registeredDefinitions = [...registeredDefinitions, ...accepted]
  invalidateRegistrySnapshot()
  return () => {
    const acceptedKeys = new Set(accepted.map((setting) => setting.key))
    registeredDefinitions = registeredDefinitions.filter((setting) => !acceptedKeys.has(setting.key))
    invalidateRegistrySnapshot()
  }
}

export function getSettingsDefinitions(): readonly SettingDefinition[] {
  if (!localizedSnapshot) {
    localizedSnapshot = registeredDefinitions.map(localizeDefinition)
  }
  return localizedSnapshot
}

export function onSettingsRegistryChanged(listener: () => void): () => void {
  registryListeners.add(listener)
  return () => registryListeners.delete(listener)
}

export function searchSettings(query: string, scope?: 'user' | 'workspace', modifiedKeys?: ReadonlySet<string>): SettingDefinition[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return []
  let effectiveScope = scope
  let modifiedOnly = false
  const textTerms: string[] = []
  let idTerm: string | undefined
  let tagTerm: string | undefined
  for (const term of terms) {
    if (term === '@modified') { modifiedOnly = true; continue }
    if (term === '@user') { effectiveScope = 'user'; continue }
    if (term === '@workspace') { effectiveScope = 'workspace'; continue }
    if (term.startsWith('@id:')) { idTerm = term.slice(4); continue }
    if (term.startsWith('@tag:')) { tagTerm = term.slice(5); continue }
    textTerms.push(term)
  }
  return getSettingsDefinitions().filter((setting, index) => {
    if (effectiveScope && setting.scope !== 'both' && setting.scope !== effectiveScope) return false
    if (modifiedOnly && !modifiedKeys?.has(setting.key)) return false
    if (idTerm && !setting.key.toLocaleLowerCase().includes(idTerm)) return false
    if (tagTerm && !(setting.tags ?? setting.keywords ?? []).some((tag) => tag.toLocaleLowerCase().includes(tagTerm!))) return false
    const raw = registeredDefinitions[index]
    const haystack = [
      setting.key,
      setting.label,
      setting.description,
      setting.category,
      raw?.label ?? '',
      raw?.description ?? '',
      raw?.category ?? '',
      ...(setting.keywords ?? [])
    ]
      .join(' ')
      .toLocaleLowerCase()
    return textTerms.every((term) => haystack.includes(term))
  })
}
