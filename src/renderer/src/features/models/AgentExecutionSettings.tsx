import { useSyncExternalStore, type JSX } from 'react'
import { useApp } from '@renderer/core/app-context'
import { getEngineSource, subscribeEngineSource } from '@renderer/core/engine/source'
import { useT } from '@renderer/core/i18n'
import { SettingsDisclosure, SettingsGroup } from '../settings/SettingsGroup'
import { LoopGovernanceSetting } from './LoopGovernanceSetting'
import { SubagentConcurrencySetting } from './SubagentConcurrencySetting'
import { useAgentExecutionSettings } from './useAgentExecutionSettings'

export function AgentExecutionSettings(): JSX.Element {
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const { ready, engine } = useApp()
  return <ExecutionSettingControls key={`${source}:${ready}`} source={source} ready={ready} remote={engine.snapshot.mode === 'remote'} />
}

function ExecutionSettingControls({ source, ready, remote }: { source: number; ready: boolean; remote: boolean }): JSX.Element {
  const t = useT()
  const { governance, concurrency } = useAgentExecutionSettings(source, ready)
  const governanceNonDefault = Boolean(governance.settings?.GOVERNANCE_MODE && governance.settings.GOVERNANCE_MODE !== 'advisory')
  const concurrencyCap = concurrency.settings?.subagentConcurrency
  const concurrencyNonDefault = Boolean(concurrencyCap && concurrencyCap.effectiveLimit !== concurrencyCap.defaultLimit)
  const hasNonDefault = governanceNonDefault || concurrencyNonDefault
  const defaultOpen = hasNonDefault || Boolean(governance.error || concurrency.error)
  const footer = [
    governance.settings?.GOVERNANCE_MODE ? t('models.execution.footer.governance') : '',
    concurrencyCap ? t(remote ? 'models.execution.footer.concurrencyRemote' : 'models.execution.footer.concurrencyLocal') : ''
  ].filter(Boolean).join(' ')

  return (
    <SettingsGroup title={t('models.execution.groupTitle')} ariaLabel={t('models.execution.groupAriaLabel')} footer={footer || undefined}>
      <SettingsDisclosure
        title={t('models.execution.disclosureTitle')}
        description={t('models.execution.disclosureDesc')}
        badge={hasNonDefault ? t('models.execution.badgeAdjusted') : undefined}
        defaultOpen={defaultOpen}
        layout="row"
        className="sg__disclosure--flush"
      >
        <LoopGovernanceSetting field={governance} remote={remote} embedded />
        <SubagentConcurrencySetting field={concurrency} remote={remote} embedded />
      </SettingsDisclosure>
    </SettingsGroup>
  )
}
