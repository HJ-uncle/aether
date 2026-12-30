import type { JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import { useT } from '@renderer/core/i18n'
import { AgentExecutionSettings } from '../models/AgentExecutionSettings'
import { SettingsGroup, SettingsRow, Toggle } from './SettingsGroup'
import './settings-pages.css'

/**
 * 对话与执行设置
 *
 * 聚合原寄居在「引擎管理」中的会话显示/交互偏好与原寄居在「模型」中的
 * Agent 执行策略，让「引擎管理」回归连接管理、「模型」回归模型与密钥管理。
 */
export function ConversationSettingsView(): JSX.Element {
  const t = useT()
  const { userSettings: settings, updateSettings } = useApp()

  return (
    <div className="settings-view settings-view--conversation">
      <SettingsGroup title={t('settings.conversation.groupTitle')} ariaLabel={t('settings.conversation.groupAria')}>
        <SettingsRow
          label={t('settings.conversation.usage.label')}
          description={t('settings.conversation.usage.description')}
          ariaLabel={t('settings.conversation.usage.label')}
        >
          <Toggle
            checked={settings.showConversationUsage}
            label={t('settings.conversation.usage.label')}
            onChange={(checked) => void updateSettings({ showConversationUsage: checked })}
          />
        </SettingsRow>
        <SettingsRow
          label={t('settings.conversation.nextSteps.label')}
          description={t('settings.conversation.nextSteps.description')}
          ariaLabel={t('settings.conversation.nextSteps.label')}
        >
          <Toggle
            checked={settings.showNextStepRecommendations}
            label={t('settings.conversation.nextSteps.label')}
            onChange={(checked) => void updateSettings({ showNextStepRecommendations: checked })}
          />
        </SettingsRow>
        <SettingsRow
          label={t('settings.conversation.taskMode.label')}
          description={t('settings.conversation.taskMode.description')}
          ariaLabel={t('settings.conversation.taskMode.label')}
        >
          <Toggle
            checked={settings.taskModeWork}
            label={t('settings.conversation.taskMode.label')}
            onChange={(checked) => void updateSettings({ taskModeWork: checked })}
          />
        </SettingsRow>
        <SettingsRow
          label={t('settings.conversation.sendKey.label')}
          description={t('settings.conversation.sendKey.description')}
          ariaLabel={t('settings.conversation.sendKey.label')}
        >
          <div className="segmented" role="radiogroup" aria-label={t('settings.conversation.sendKey.label')}>
            <button
              type="button"
              role="radio"
              aria-checked={settings.sendKeyMode !== 'mod-enter'}
              className={`segmented__item${settings.sendKeyMode !== 'mod-enter' ? ' is-active' : ''}`}
              onClick={() => void updateSettings({ sendKeyMode: 'enter' })}
            >
              {t('settings.conversation.sendKey.enter')}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={settings.sendKeyMode === 'mod-enter'}
              className={`segmented__item${settings.sendKeyMode === 'mod-enter' ? ' is-active' : ''}`}
              onClick={() => void updateSettings({ sendKeyMode: 'mod-enter' })}
            >
              {t('settings.conversation.sendKey.modEnter')}
            </button>
          </div>
        </SettingsRow>
        <SettingsRow
          label={t('settings.conversation.autoArchive.label')}
          description={t('settings.conversation.autoArchive.description')}
          ariaLabel={t('settings.conversation.autoArchive.label')}
        >
          <div className="segmented" role="radiogroup" aria-label={t('settings.conversation.autoArchive.label')}>
            {([
              [0, t('settings.conversation.autoArchive.off')],
              [7, t('settings.conversation.autoArchive.days7')],
              [14, t('settings.conversation.autoArchive.days14')],
              [30, t('settings.conversation.autoArchive.days30')],
              [90, t('settings.conversation.autoArchive.days90')]
            ] as const).map(([days, label]) => (
              <button
                key={days}
                type="button"
                role="radio"
                aria-checked={(settings.autoArchiveInactiveDays ?? 0) === days}
                className={`segmented__item${(settings.autoArchiveInactiveDays ?? 0) === days ? ' is-active' : ''}`}
                onClick={() => void updateSettings({ autoArchiveInactiveDays: days })}
              >
                {label}
              </button>
            ))}
          </div>
        </SettingsRow>
      </SettingsGroup>

      <AgentExecutionSettings />
    </div>
  )
}
