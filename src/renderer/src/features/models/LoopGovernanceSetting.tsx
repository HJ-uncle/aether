import type { JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { Select } from '@renderer/ui/Select'
import { SettingsContent, SettingsGroup, SettingsRow } from '../settings/SettingsGroup'
import type { ExecutionField } from './useAgentExecutionSettings'

const defaultMode = 'advisory'
const MODE_VALUES = ['observe', 'advisory', 'enforce'] as const

export function LoopGovernanceSetting({ field, remote, embedded = false }: { field: ExecutionField; remote: boolean; embedded?: boolean }): JSX.Element {
  const t = useT()
  const modes = MODE_VALUES.map(value => ({
    value,
    label: t(`models.loop.mode.${value}.label`),
    description: t(`models.loop.mode.${value}.desc`)
  }))
  const { settings, ready, loading, error, canManage, refresh } = field
  const mode = modes.find(option => option.value === settings?.GOVERNANCE_MODE)
  const managed = remote || settings?.managedKeys?.includes('GOVERNANCE_MODE') || !canManage
  const disabled = !ready || loading || !mode || managed || !!error
  const save = (value: string): void => {
    if (disabled || mode?.value === value || !modes.some(option => option.value === value)) return
    void refresh({ GOVERNANCE_MODE: value })
  }
  const description = !ready ? t('models.loop.desc.notReady') : !settings ? (error ? t('models.loop.desc.error') : t('models.loop.desc.loading'))
    : !mode ? t('models.loop.desc.unsupported')
      : remote ? t('models.loop.desc.remoteReadOnly', { desc: mode.description })
        : managed ? t('models.loop.desc.managed', { desc: mode.description })
          : mode.description
  const rows = (
    <>
      <SettingsRow label={t('models.loop.label')} description={description}>
        <Select title={t('models.loop.label')} className="sg__select-field" width={210}
          disabled={disabled} value={mode?.value ?? ''} onChange={save}
          options={mode ? modes : [{ value: '', label: loading ? t('models.loop.loadingOption') : t('models.loop.unavailableOption') }]} />
        <button type="button" className="btn btn--sm" disabled={disabled || mode?.value === defaultMode}
          onClick={() => save(defaultMode)}>{t('models.loop.resetDefault')}</button>
      </SettingsRow>
      {error && <SettingsContent>
        <InlineNotice tone="error" onDismiss={settings ? field.dismiss : undefined} actions={
          <button type="button" className="btn btn--sm" disabled={!ready || loading} onClick={() => void refresh()}>{t('models.loop.retry')}</button>
        }>{error}</InlineNotice>
      </SettingsContent>}
    </>
  )
  if (embedded) return rows
  return (
    <SettingsGroup title={t('models.loop.groupTitle')} footer={mode ? t('models.loop.groupFooter') : undefined}>
      {rows}
    </SettingsGroup>
  )
}
