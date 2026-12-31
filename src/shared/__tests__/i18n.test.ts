import { afterEach, describe, expect, test } from 'vitest'
import {
  interpolateMessage,
  localeFallbackChain,
  matchSupportedLocale,
  monacoNlsLocale,
  normalizeAppLanguage,
  resolveLocale,
  toPseudoLocale,
  translateFromCatalogs,
  tsLspLocale
} from '../i18n'
import { parseWorkbenchPreloadArgs, WORKBENCH_ENTRY_ARG_PREFIX, WORKBENCH_LOCALE_ARG_PREFIX } from '../workbench-url'
import { buildMacNativeMenuSnapshot, nativeMenuActionId, type NativeApplicationMenuSource } from '../native-application-menu'
import { resolveNativeMenuAction } from '../../renderer/src/app/native-application-menu-actions'
import type { Menu } from '../../renderer/src/app/application-menu-model'
import { overallCacheHitRate } from '../../renderer/src/features/conversation/shared/usage-percentage'
import type { UsageDetailRow } from '../../renderer/src/features/conversation/shared/usage'
import { applyLocaleSnapshot, getLocale, t } from '../../renderer/src/core/i18n/store'
import { compareLocaleText, formatNumber } from '../../renderer/src/core/i18n/formatters'
import { getSettingsDefinitions, searchSettings } from '../../renderer/src/features/settings/settings-registry'
import { describeUnifiedTrayTrigger } from '../../renderer/src/features/services/unified-tray-model'
import { NAVIGATION, navigationLabel } from '../../renderer/src/app/navigation'
import { SESSION_TASK_COLORS, projectSidebarStatus, sessionSidebarStatus } from '../../renderer/src/features/sessions/sidebar-task'
import { forkedSessionTitle } from '../../renderer/src/features/sessions/conversation-fork'
import { sessionTaskTitle } from '../../renderer/src/features/sessions/task-title'
import { uploadFailure } from '../../renderer/src/features/sessions/attachment-upload-queue'
import { sessionWaitingStatus } from '../../renderer/src/features/conversation/waiting-status'
import { usagePercentage } from '../../renderer/src/features/conversation/shared/usage-percentage'
import { observeGuardianPendingReview, resetGuardianStreak } from '../../renderer/src/features/interactions/guardian-streak'
import { WORKSPACE_MENU_TITLES } from '../../renderer/src/features/workspace/workspace-menu-contract'
import { ARTIFACT_PROJECTION_NOTICES } from '../../renderer/src/features/artifacts/session-artifacts'
import { PROJECT_SORT_OPTIONS, projectSortLabel } from '../../renderer/src/features/projects/project-preferences'
import type { SessionTask } from '../../renderer/src/features/sessions/state'

afterEach(() => {
  applyLocaleSnapshot({ preference: 'zh-CN', resolved: 'zh-CN', systemLocales: ['zh-CN'] })
})

describe('shared i18n locale resolution', () => {
  test('matches BCP-47 and POSIX variants to supported locales', () => {
    expect(matchSupportedLocale('zh-CN')).toBe('zh-CN')
    expect(matchSupportedLocale('zh_Hans_SG')).toBe('zh-CN')
    expect(matchSupportedLocale('zh')).toBe('zh-CN')
    expect(matchSupportedLocale('zh-TW')).toBe('zh-TW')
    expect(matchSupportedLocale('zh-Hant-HK')).toBe('zh-TW')
    expect(matchSupportedLocale('zh-MO')).toBe('zh-TW')
    expect(matchSupportedLocale('en')).toBe('en-US')
    expect(matchSupportedLocale('en-GB')).toBe('en-US')
    expect(matchSupportedLocale('fr-FR')).toBeNull()
    expect(matchSupportedLocale('')).toBeNull()
  })

  test('normalizes persisted and legacy language preferences safely', () => {
    expect(normalizeAppLanguage('system')).toBe('system')
    expect(normalizeAppLanguage('auto')).toBe('system')
    expect(normalizeAppLanguage('en-GB')).toBe('en-US')
    expect(normalizeAppLanguage('zh-TW')).toBe('zh-CN')
    expect(normalizeAppLanguage('zh-HK')).toBe('zh-CN')
    expect(normalizeAppLanguage('unknown-value')).toBe('system')
    expect(normalizeAppLanguage(undefined)).toBe('system')
    expect(normalizeAppLanguage(123)).toBe('system')
  })

  test('resolves explicit preference, system preference list, and international fallback', () => {
    expect(resolveLocale('en-US', ['zh-CN'])).toBe('en-US')
    expect(resolveLocale('zh-TW', ['en-US'])).toBe('zh-CN')
    expect(resolveLocale('system', ['fr-FR', 'zh-HK', 'en-US'])).toBe('zh-CN')
    expect(resolveLocale('system', ['ja-JP', 'en-GB'])).toBe('en-US')
    expect(resolveLocale('system', ['fr-FR', 'de-DE'])).toBe('en-US')
    expect(resolveLocale('system', [])).toBe('zh-CN')
  })

  test('maps Monaco NLS packs, TS LSP locales, and fallback chains', () => {
    expect(monacoNlsLocale('zh-CN')).toBe('zh-cn')
    expect(monacoNlsLocale('zh-TW')).toBe('zh-tw')
    expect(monacoNlsLocale('en-US')).toBeNull()
    expect(tsLspLocale('zh-CN')).toBe('zh-CN')
    expect(tsLspLocale('zh-TW')).toBe('zh-TW')
    expect(tsLspLocale('en-US')).toBe('en')
    expect(localeFallbackChain('zh-TW')).toEqual(['zh-TW', 'en-US', 'zh-CN'])
    expect(localeFallbackChain('en-US')).toEqual(['en-US', 'zh-CN'])
  })
})

describe('shared i18n formatting, plural rules, fallback and pseudo-locale', () => {
  test('interpolates placeholders without throwing on missing or extra params', () => {
    expect(interpolateMessage('Hello {name}, {count} items', { name: 'Aether', count: 3, ignored: true }))
      .toBe('Hello Aether, 3 items')
    expect(interpolateMessage('Keep {missing} intact', {})).toBe('Keep {missing} intact')
  })

  test('supports fallback chain and Intl.PluralRules selection', () => {
    const catalogs = {
      'zh-CN': { greeting: '你好 {name}', onlyZh: '仅中文', files: '{count} 个文件' },
      'en-US': { greeting: 'Hello {name}', files_one: '{count} file', files_other: '{count} files' },
      'zh-TW': {}
    } as const

    expect(translateFromCatalogs(catalogs, 'zh-TW', 'greeting', { name: 'Aether' })).toBe('Hello Aether')
    expect(translateFromCatalogs(catalogs, 'zh-TW', 'onlyZh')).toBe('仅中文')
    expect(translateFromCatalogs(catalogs, 'en-US', 'files', { count: 1 })).toBe('1 file')
    expect(translateFromCatalogs(catalogs, 'en-US', 'files', { count: 5 })).toBe('5 files')
    expect(translateFromCatalogs(catalogs, 'zh-CN', 'files', { count: 5 })).toBe('5 个文件')
  })

  test('pseudo-localization expands text while preserving placeholder tokens', () => {
    const pseudo = toPseudoLocale('Reload {count} file(s)')
    expect(pseudo.startsWith('[')).toBe(true)
    expect(pseudo.endsWith(']')).toBe(true)
    expect(pseudo).toContain('{count}')
    expect(pseudo.length).toBeGreaterThan('Reload {count} file(s)'.length)
  })
})

describe('preload locale argument parsing', () => {
  test('extracts valid --aether-locale argument and ignores invalid values', () => {
    const valid = parseWorkbenchPreloadArgs([
      `${WORKBENCH_ENTRY_ARG_PREFIX}file:///index.html`,
      `${WORKBENCH_LOCALE_ARG_PREFIX}en-US`
    ])
    expect(valid.initialLocale).toBe('en-US')

    const invalid = parseWorkbenchPreloadArgs([
      `${WORKBENCH_ENTRY_ARG_PREFIX}file:///index.html`,
      `${WORKBENCH_LOCALE_ARG_PREFIX}fr-FR`
    ])
    expect(invalid.initialLocale).toBeNull()
  })
})

describe('Phase 0 decoupling contracts under non-Chinese labels', () => {
  test('macOS native menu detects edit and help menus by stable id regardless of display label', () => {
    const menus: Menu[] = [
      { id: 'file', label: 'File', items: [] },
      { id: 'edit', label: 'Edit', items: [{ id: 'find', label: 'Find', onSelect: () => {} }] },
      { id: 'help', label: 'Help', items: [{ id: 'aether.help.about', label: 'About Aether', command: 'aether.help.about', onSelect: () => {} }] }
    ]
    const snapshot = buildMacNativeMenuSnapshot(menus as NativeApplicationMenuSource[], 1)
    const editMenu = snapshot.menus.find((m) => m.label === 'Edit')
    expect(editMenu?.items.slice(0, 6).map((item) => item.id)).toEqual([
      'native:edit:undo', 'native:edit:redo', 'native:edit:cut', 'native:edit:copy', 'native:edit:paste', 'native:edit:selectAll'
    ])
    // Must not inject a duplicate fallback Chinese Edit menu when id === 'edit' already exists.
    expect(snapshot.menus.some((m) => m.label === '编辑')).toBe(false)
    expect(resolveNativeMenuAction(menus, snapshot, { revision: 1, itemId: nativeMenuActionId([-1, 0]) }))
      .toEqual({ command: 'aether.help.about' })
  })

  test('overallCacheHitRate aggregates by semantic kind even when labels are translated', () => {
    const rows: UsageDetailRow[] = [
      { kind: 'prompt_input', label: 'Total Prompt Input', group: 'input', tokens: 1_000 },
      { kind: 'cache_hit', label: 'Cache Hit', group: 'cache', child: true, tokens: 600 },
      {
        kind: 'subagent_summary',
        label: 'Subagents (known)',
        group: 'subagent',
        tokens: 500,
        breakdown: [
          { label: 'Input', group: 'input', tokens: 400 },
          { label: 'Cache Hit', group: 'cache', tokens: 100, child: true }
        ]
      }
    ]
    expect(overallCacheHitRate(rows)).toMatchObject({
      value: '50%',
      hitTokens: 700,
      inputTokens: 1_400,
      hasSubagent: true
    })
  })
})

describe('renderer i18n store, settings registry and formatters', () => {
  test('switches active locale, localizes aether.language, and supports bilingual search', () => {
    applyLocaleSnapshot({ preference: 'en-US', resolved: 'en-US', systemLocales: ['en-US'] })
    expect(getLocale()).toBe('en-US')
    expect(t('settings.language.label')).toBe('Display Language')

    const enDef = getSettingsDefinitions().find((item) => item.key === 'aether.language')
    expect(enDef?.label).toBe('Display Language')
    expect(searchSettings('display language').some((item) => item.key === 'aether.language')).toBe(true)
    expect(searchSettings('界面语言').some((item) => item.key === 'aether.language')).toBe(true)

    applyLocaleSnapshot({ preference: 'zh-TW', resolved: 'zh-TW', systemLocales: ['zh-TW'] })
    expect(getSettingsDefinitions().find((item) => item.key === 'aether.language')?.label).toBe('介面語言')

    expect(formatNumber(12345.6, undefined, 'en-US')).toBe('12,345.6')
    expect(compareLocaleText('a2', 'a10', { numeric: true }, 'en-US')).toBeLessThan(0)
  })

  test('Phase 2 Batch 1 localizes app shell, navigation, services tray, and macOS native menu in en-US', () => {
    applyLocaleSnapshot({ preference: 'en-US', resolved: 'en-US', systemLocales: ['en-US'] })

    expect(t('menu.file')).toBe('File')
    expect(t('help.about.title')).toBe('About Aether')
    expect(t('ui.commandPalette.title')).toBe('Command Palette')
    const projectsNav = NAVIGATION.find((item) => item.id === 'projects')
    expect(projectsNav).toBeDefined()
    expect(navigationLabel(projectsNav!)).toBe('Projects / Search')

    const trigger = describeUnifiedTrayTrigger({ runningCount: 2, unreadCount: 1, hasError: true })
    expect(trigger.ariaLabel).toBe('Activity & Notifications, 2 in progress, 1 unread, has error')

    const snapshot = buildMacNativeMenuSnapshot(
      [{ id: 'file', label: 'File', items: [] }],
      2,
      () => undefined,
      {
        about: t('macMenu.about'),
        settings: t('macMenu.settings'),
        services: t('macMenu.services'),
        hide: t('macMenu.hide'),
        hideOthers: t('macMenu.hideOthers'),
        unhide: t('macMenu.unhide'),
        quit: t('macMenu.quit'),
        edit: t('macMenu.edit'),
        undo: t('macMenu.undo'),
        redo: t('macMenu.redo'),
        cut: t('macMenu.cut'),
        copy: t('macMenu.copy'),
        paste: t('macMenu.paste'),
        selectAll: t('macMenu.selectAll')
      }
    )
    expect(snapshot.menus[0]?.items[0]?.label).toBe('About Aether')
    expect(snapshot.menus[0]?.items[1]?.label).toBe('Settings…')
    expect(snapshot.menus[2]?.label).toBe('Edit')
    expect(snapshot.menus[2]?.items[0]?.label).toBe('Undo')
  })

  test('Phase 2 Batch 2 localizes sessions and composer namespaces in en-US', () => {
    applyLocaleSnapshot({ preference: 'en-US', resolved: 'en-US', systemLocales: ['en-US'] })

    expect(t('sessions.home.title')).toBe('Workbench')
    expect(t('composer.action.send')).toBe('Send')
    expect(t('composer.workspace.named', { name: 'aether' })).toBe('Workspace · aether')
    expect(SESSION_TASK_COLORS[0]?.label).toBe('Red')
    expect(forkedSessionTitle('My Task')).toBe('My Task (Branch)')
    expect(forkedSessionTitle('My Task (Branch)')).toBe('My Task (Branch)')
    expect(sessionTaskTitle('   ')).toBe('New Task')
    expect(sessionSidebarStatus({ status: 'done' } as SessionTask, true).label).toBe('Completed')
    expect(uploadFailure(new Error('ENOSPC: no space left'))).toBe('Insufficient disk space; free up space and retry.')
  })

  test('Phase 2 Batch 3 localizes interactions and conversation namespaces in en-US', () => {
    applyLocaleSnapshot({ preference: 'en-US', resolved: 'en-US', systemLocales: ['en-US'] })

    const askStatus = sessionWaitingStatus(1, 0, 0)
    expect(askStatus.kind).toBe('question')
    expect(askStatus.label).not.toMatch(/[\u4e00-\u9fff]/)

    const bothStatus = sessionWaitingStatus(1, 1, 0)
    expect(bothStatus.kind).toBe('permission')
    expect(bothStatus.label).not.toMatch(/[\u4e00-\u9fff]/)

    const projectStatus = projectSidebarStatus([
      {
        status: 'waiting',
        activity: { status: 'waiting', pendingAsk: 1, pendingPermission: 1 }
      } as SessionTask
    ], true)
    expect(projectStatus?.kind).toBe('permission')
    expect(projectStatus?.label).toBe('Awaiting approval & reply')

    const pct = usagePercentage(
      { kind: 'prompt_input', label: 'Prompt Input', tokens: 250, group: 'input' },
      1000,
      [{ kind: 'prompt_input', label: 'Prompt Input', tokens: 250, group: 'input' }]
    )
    expect(pct.value).toBe('25%')
    expect(pct.basisLabel).not.toMatch(/[\u4e00-\u9fff]/)

    resetGuardianStreak('i18n-test-session')
    observeGuardianPendingReview('i18n-test-session', 'p1', { verdict: 'escalate', fallback: true, reason: 'timeout' })
    observeGuardianPendingReview('i18n-test-session', 'p2', { verdict: 'escalate', fallback: true, reason: 'timeout' })
    const streak = observeGuardianPendingReview('i18n-test-session', 'p3', { verdict: 'escalate', fallback: true, reason: 'timeout' })
    expect(streak).toBeTruthy()
    expect(streak!.headline).not.toMatch(/[\u4e00-\u9fff]/)
    expect(streak!.detail).not.toMatch(/[\u4e00-\u9fff]/)
    resetGuardianStreak('i18n-test-session')
  })

  test('Phase 2 Batch 4 localizes workspace, artifacts, and projects namespaces in en-US', () => {
    applyLocaleSnapshot({ preference: 'en-US', resolved: 'en-US', systemLocales: ['en-US'] })

    expect(WORKSPACE_MENU_TITLES['aether.workspace.preview.refresh']).toBeTruthy()
    expect(WORKSPACE_MENU_TITLES['aether.workspace.preview.refresh']).not.toMatch(/[\u4e00-\u9fff]/)
    expect(WORKSPACE_MENU_TITLES['aether.workspace.preview.toggleMarkdown']).toBeTruthy()
    expect(WORKSPACE_MENU_TITLES['aether.workspace.preview.toggleMarkdown']).not.toMatch(/[\u4e00-\u9fff]/)
    expect(ARTIFACT_PROJECTION_NOTICES['discontinuous-history']).not.toMatch(/[\u4e00-\u9fff]/)
    expect(ARTIFACT_PROJECTION_NOTICES.unreadable).not.toMatch(/[\u4e00-\u9fff]/)
    expect(PROJECT_SORT_OPTIONS.length).toBeGreaterThan(0)
    for (const option of PROJECT_SORT_OPTIONS) {
      expect(option.label).not.toMatch(/[\u4e00-\u9fff]/)
    }
    expect(projectSortLabel('recent')).not.toMatch(/[\u4e00-\u9fff]/)
  })
})
