import { Suspense, type JSX } from 'react'
import { Icon, type IconName } from '@renderer/ui/icons'
import type { Page } from '@renderer/app/navigation'
import { useT } from '@renderer/core/i18n'
import './extensions-hub.css'

export type ExtensionsHubTab = 'plugins' | 'connectors' | 'skills' | 'agents' | 'automations'

export function pageToExtensionsHubTab(page: Page): ExtensionsHubTab {
  if (page === 'mcp') return 'connectors'
  if (page === 'skills') return 'skills'
  if (page === 'agents') return 'agents'
  if (page === 'automations') return 'automations'
  return 'plugins'
}

export function extensionsHubTabToPage(tab: ExtensionsHubTab): Page {
  if (tab === 'connectors') return 'mcp'
  if (tab === 'skills') return 'skills'
  if (tab === 'agents') return 'agents'
  if (tab === 'automations') return 'automations'
  return 'plugins'
}

function getHubTabs(t: ReturnType<typeof useT>): Array<{ id: ExtensionsHubTab; label: string; icon: IconName; hint: string }> {
  return [
    { id: 'plugins', label: t('extensions.hub.plugins.label'), icon: 'puzzle', hint: t('extensions.hub.plugins.hint') },
    { id: 'connectors', label: t('extensions.hub.connectors.label'), icon: 'plug', hint: t('extensions.hub.connectors.hint') },
    { id: 'skills', label: t('extensions.hub.skills.label'), icon: 'book-open', hint: t('extensions.hub.skills.hint') },
    { id: 'agents', label: t('extensions.hub.agents.label'), icon: 'account-outline', hint: t('extensions.hub.agents.hint') },
    { id: 'automations', label: t('extensions.hub.automations.label'), icon: 'clock-outline', hint: t('extensions.hub.automations.hint') },
  ]
}

export function ExtensionsHub({
  activeTab,
  onSelectTab,
  badges,
  children,
}: {
  activeTab: ExtensionsHubTab
  onSelectTab: (tab: ExtensionsHubTab) => void
  badges?: Partial<Record<ExtensionsHubTab, number>>
  children: JSX.Element
}): JSX.Element {
  const t = useT()
  const hubTabs = getHubTabs(t)
  return (
    <div className="extensions-hub" data-extensions-tab={activeTab}>
      <nav className="extensions-hub__nav" aria-label={t('extensions.hub.navAria')}>
        <div className="extensions-hub__nav-inner">
          <div className="extensions-hub__tabs" role="tablist">
            {hubTabs.map(tab => {
              const badge = badges?.[tab.id] ?? 0
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === tab.id}
                  className={`extensions-hub__tab${activeTab === tab.id ? ' is-active' : ''}`}
                  onClick={() => onSelectTab(tab.id)}
                >
                  <Icon name={tab.icon} size={15} />
                  <span>{tab.label}</span>
                  {badge > 0 ? <span className="extensions-hub__badge">{badge > 99 ? '99+' : badge}</span> : null}
                </button>
              )
            })}
          </div>
        </div>
      </nav>
      <div className="extensions-hub__content">
        <Suspense fallback={<div className="extensions-hub__loading" role="status">{t('extensions.hub.loading')}</div>}>
          {children}
        </Suspense>
      </div>
    </div>
  )
}
