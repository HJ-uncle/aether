import { afterEach, describe, expect, it } from 'vitest'
import { applyLocaleSnapshot, getI18nState, t } from '@renderer/core/i18n/store'
import { agentToolChoices, defaultAgentTools, savedAgentTools } from '../agent-tool-options'
import { groupAgentTools, selectAgentToolGroup } from '../agent-tool-groups'

const mediaNames = ['generate_image', 'generate_video', 'generate_audio', 'transcribe_audio', 'generate_music']
const permissions = mediaNames.map(name => ({ name, source: 'builtin', permissionOnly: true, defaultEnabled: true }))
const initialLocale = getI18nState()
afterEach(() => applyLocaleSnapshot({ ...initialLocale, systemLocales: [...initialLocale.systemLocales] }))

describe('Agent Manager media permissions', () => {
  it('recommends selectable permissions only for a new Agent, and preserves empty and legacy selections', () => {
    const choices = agentToolChoices([
      { name: 'read_file' }, { name: 'plan_update' }, { name: 'load_tools' },
      { name: 'agent_create', defaultEnabled: false }, ...permissions,
    ])
    expect(defaultAgentTools(choices)).toEqual(['read_file', ...mediaNames])
    expect(savedAgentTools([])).toEqual([])
    const original = savedAgentTools(['read_file', 'missing_tool', 'agent_do_create', 'agent_create'])
    expect(original).toEqual(['read_file', 'missing_tool', 'agent_create'])
    const plusMedia = selectAgentToolGroup(original, mediaNames, true)
    expect(savedAgentTools(plusMedia)).toEqual([...original, ...mediaNames])
    expect(selectAgentToolGroup(plusMedia, mediaNames, false)).toEqual(original)
    expect(savedAgentTools(['generate_music', 'generate_music', 'transcribe_audio'])).toEqual(['generate_music', 'transcribe_audio'])
  })

  it('prevents impersonation and requires explicit defaultEnabled for reserved permissions', () => {
    const aliases = ['mcp', 'skill', 'plugin', undefined].map(source => ({ ...permissions[0], source }))
    const forged = [...aliases, { ...permissions[0], permissionOnly: false }, { ...permissions[0], name: ' generate_image ' }]
    expect(agentToolChoices(forged)).toEqual([])
    const choices = agentToolChoices([
      ...forged, permissions[0], permissions[0], { ...permissions[1], defaultEnabled: undefined },
      { ...permissions[2], defaultEnabled: false },
    ])
    expect(choices.map(choice => choice.id)).toEqual(mediaNames.slice(0, 3))
    expect(defaultAgentTools(choices)).toEqual(['generate_image'])
    expect(defaultAgentTools(agentToolChoices([{ name: 'read_file' }]))).toEqual(['read_file'])
  })

  it.each([
    { locale: 'zh-CN', category: '媒体工具', image: '生成图片', hint: '主 Agent' },
    { locale: 'en-US', category: 'Media Tools', image: 'Generate Image', hint: 'main Agent' },
  ] as const)('groups localized permission rows and explains availability in $locale', ({ locale, category, image, hint }) => {
    applyLocaleSnapshot({ preference: locale, resolved: locale, systemLocales: [locale] })
    const choices = agentToolChoices(permissions.map(item => ({ ...item, displayName: 'Server label' })))
    expect(groupAgentTools(choices)).toEqual([{ id: 'media', label: category, options: choices }])
    expect(choices[0].label).toBe(image)
    expect(t('settings.agentMedia.hint')).toContain(hint)
    for (const choice of choices) {
      expect(choice.label).not.toBe(choice.id)
      expect(choice.description).toBeTruthy()
      expect(choice.description).not.toContain('settings.agentMedia')
    }
  })
})
