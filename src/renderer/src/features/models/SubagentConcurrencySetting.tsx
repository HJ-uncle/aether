import type { JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { Select } from '@renderer/ui/Select'
import { SettingsContent, SettingsGroup, SettingsRow } from '../settings/SettingsGroup'
import type { ExecutionField } from './useAgentExecutionSettings'

const SETTING = 'SUBAGENT_CONCURRENCY_LIMIT'

export function SubagentConcurrencySetting({ field, remote, embedded = false }: { field: ExecutionField; remote: boolean; embedded?: boolean }): JSX.Element {
  const t = useT()
  const { settings, ready, loading, error, canManage, refresh } = field
  const capability = settings?.subagentConcurrency
  const supported = capability?.hotReload && capability.scope === 'parent-session'
    && Number.isSafeInteger(capability.min) && Number.isSafeInteger(capability.max) && capability.min >= 1
    && capability.max <= Number.MAX_SAFE_INTEGER && capability.min <= capability.max
    && Number.isSafeInteger(capability.effectiveLimit)
    && capability.effectiveLimit >= capability.min && capability.effectiveLimit <= capability.max
  const managed = settings?.managedKeys?.includes(SETTING)
  const description = !ready ? t('models.subagent.desc.notReady')
    : loading && !settings ? t('models.subagent.desc.loading')
      : error && !settings ? t('models.subagent.desc.error')
        : settings && !supported ? t('models.subagent.desc.unsupported')
          : managed || (settings && !canManage) ? t('models.subagent.desc.managed')
            : t('models.subagent.desc.default')
  const disabled = !ready || loading || !supported || managed || !canManage
  const presetMax = supported ? Math.min(capability.max, 16) : 0
  const presets = supported ? Array.from({ length: Math.max(0, presetMax - capability.min + 1) }, (_, index) => {
    const count = capability.min + index
    return {
      value: String(count),
      label: t(count === capability.defaultLimit ? 'models.subagent.optionCountDefault' : 'models.subagent.optionCount', { count })
    }
  }) : []
  if (supported && capability.effectiveLimit > presetMax)
    presets.push({ value: String(capability.effectiveLimit), label: t('models.subagent.optionCountCurrent', { count: capability.effectiveLimit }) })
  const effective = supported ? String(capability.effectiveLimit) : ''
  const change = async (value: string): Promise<void> => {
    const limit = Number(value)
    if (disabled || !capability || !Number.isSafeInteger(limit) || limit < capability.min || limit > capability.max) return
    if (value === effective && !error) return
    await refresh({ [SETTING]: limit })
  }
  const editable = canManage && !managed
  const footerKey = remote
    ? (editable ? 'models.subagent.footer.remoteEditable' : 'models.subagent.footer.remoteReadOnly')
    : (editable ? 'models.subagent.footer.localEditable' : 'models.subagent.footer.localReadOnly')
  const rows = (
    <>
      <SettingsRow label={t('models.subagent.label')} description={description}>
        <Select title={t('models.subagent.label')} className="sg__select-field" width={160}
          disabled={disabled} value={effective} onChange={value => void change(value)}
          options={supported ? presets : [{ value: '', label: loading ? t('models.subagent.loadingOption') : t('models.subagent.unavailableOption') }]} />
      </SettingsRow>
      {error && <SettingsContent>
        <InlineNotice tone="error" onDismiss={settings ? field.dismiss : undefined} actions={
          <button type="button" className="btn btn--sm" disabled={!ready || loading} onClick={() => void refresh()}>{t('models.subagent.retry')}</button>
        }>{error}</InlineNotice>
      </SettingsContent>}
    </>
  )
  if (embedded) return rows
  return (
    <SettingsGroup title={t('models.subagent.groupTitle')} footer={supported ? t(footerKey) : undefined}>
      {rows}
    </SettingsGroup>
  )
}
