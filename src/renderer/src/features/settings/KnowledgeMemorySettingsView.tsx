import { useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import type { SessionController } from '../sessions/session-presentation'
import { KnowledgeSettingsView } from './KnowledgeSettingsView'
import { MemorySettingsView } from './MemorySettingsView'
import { CodeGraphSettingsView } from './CodeGraphSettingsView'
import './settings-pages.css'

export type KnowledgeMemoryTab = 'knowledge' | 'memory' | 'codegraph'

const TAB_KEYS = [
  { id: 'knowledge', labelKey: 'settings.knowledgeMemory.tab.knowledge' },
  { id: 'memory', labelKey: 'settings.knowledgeMemory.tab.memory' },
  { id: 'codegraph', labelKey: 'settings.knowledgeMemory.tab.codegraph' }
] as const

/**
 * 知识与记忆合并分区
 *
 * 收敛原「知识库」「记忆」「代码图」三个分区，通过分段标签切换，
 * 并完整兼容 openAppSettings('knowledge' | 'memory' | 'codegraph') 的直达聚焦。
 */
export function KnowledgeMemorySettingsView({
  controller,
  initialTab = 'knowledge',
  tabNonce = 0
}: {
  controller: SessionController
  initialTab?: KnowledgeMemoryTab
  tabNonce?: number
}): JSX.Element {
  const t = useT()
  const [activeTab, setActiveTab] = useState<KnowledgeMemoryTab>(initialTab)
  const [consumedNonce, setConsumedNonce] = useState(tabNonce)

  if (tabNonce !== consumedNonce) {
    setConsumedNonce(tabNonce)
    setActiveTab(initialTab)
  }

  return (
    <div className="settings-subtabs-page">
      <div className="settings-subtabs" role="tablist" aria-label={t('settings.knowledgeMemory.tablistAria')}>
        {TAB_KEYS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            className={`settings-subtabs__item${activeTab === tab.id ? ' is-active' : ''}`}
            onClick={() => setActiveTab(tab.id)}
          >
            {t(tab.labelKey)}
          </button>
        ))}
      </div>
      <div className="settings-subtabs__panel" role="tabpanel">
        {activeTab === 'knowledge' ? (
          <KnowledgeSettingsView />
        ) : activeTab === 'memory' ? (
          <MemorySettingsView />
        ) : (
          <CodeGraphSettingsView controller={controller} />
        )}
      </div>
    </div>
  )
}
