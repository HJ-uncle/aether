import { type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { SkillsSettingsView } from './SkillsSettingsView'
import { McpSettingsView } from './McpSettingsView'
import './capability-page.css'

export type CapabilityPageKind = 'skills' | 'mcp'

interface CapabilityPageProps {
  kind: CapabilityPageKind
  returnToTask?: boolean
  onClose?: () => void
}

const PAGE_META_KEYS = {
  skills: {
    title: 'settings.capability.skills.title',
    subtitle: 'settings.capability.skills.subtitle'
  },
  mcp: {
    title: 'settings.capability.mcp.title',
    subtitle: 'settings.capability.mcp.subtitle'
  }
} as const

/** 独立能力管理主页面（遵循 macOS HIG：克制留白、清晰层级）。 */
export function CapabilityPage({
  kind,
  returnToTask = false,
  onClose
}: CapabilityPageProps): JSX.Element {
  const t = useT()
  const metaKeys = PAGE_META_KEYS[kind]
  const title = t(metaKeys.title)
  const subtitle = t(metaKeys.subtitle)

  return (
    <div className="capability-page" data-capability-page={kind}>
      <header className="capability-page__header">
        <div className="capability-page__heading">
          <h1>{title}</h1>
          <p>{subtitle}</p>
        </div>

        {returnToTask && onClose ? (
          <div className="capability-page__actions">
            <button type="button" className="btn capability-page__return" onClick={onClose}>
              {t('settings.capability.returnToTask')}
            </button>
          </div>
        ) : null}
      </header>

      <section className="capability-page__surface" aria-label={t('settings.capability.surfaceAria', { title })}>
        {kind === 'skills' ? <SkillsSettingsView /> : <McpSettingsView />}
      </section>
    </div>
  )
}

export function SkillsPage(props: Omit<CapabilityPageProps, 'kind'>): JSX.Element {
  return <CapabilityPage kind="skills" {...props} />
}

export function McpPage(props: Omit<CapabilityPageProps, 'kind'>): JSX.Element {
  return <CapabilityPage kind="mcp" {...props} />
}
