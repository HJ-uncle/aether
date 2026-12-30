import { useState, type JSX } from 'react'
import { draftModelCredentials, type ModelFormState } from '@renderer/core/engine/model-form'
import { refreshCatalogCapabilities, type CapabilityDiscovery, type CatalogCapabilities, type EngineModel } from '@renderer/core/engine/models'
import { refreshModels } from '@renderer/core/engine/model-store'
import { assertEngineSource } from '@renderer/core/engine/source'
import { formatInteger, useT } from '@renderer/core/i18n'
import { SettingsRow } from '../settings/SettingsGroup'

const CATALOG_CAPS = ['vision', 'thinking', 'toolCalling'] as const

function describeCatalog(t: ReturnType<typeof useT>, facts?: CatalogCapabilities): string {
  if (!facts) return t('models.catalog.none')
  const items: string[] = []
  for (const key of CATALOG_CAPS) {
    if (typeof facts[key] === 'boolean') {
      items.push(t(facts[key] ? 'models.catalog.capSupported' : 'models.catalog.capUnsupported', {
        name: t(`models.catalog.cap.${key}`)
      }))
    }
  }
  if (facts.contextWindow) items.push(t('models.catalog.contextWindow', { value: formatInteger(facts.contextWindow) }))
  if (facts.maxOutputTokens) items.push(t('models.catalog.maxOutputTokens', { value: formatInteger(facts.maxOutputTokens) }))
  return t('models.catalog.summary', { items: items.join(t('models.catalog.listSeparator')) })
}

function connectionChanged(form: ModelFormState, model: EngineModel): boolean {
  if (model.provider.startsWith('gateway:')) return false
  if (form.baseUrl.trim() !== model.baseUrl || form.apiFormat !== (model.apiFormat ?? 'auto')) return true
  try { return Object.keys(draftModelCredentials(form, model)).length > 0 }
  catch { return true }
}

export function ModelCatalogRow({ model, form, draftSource, saving }: {
  model?: EngineModel; form: ModelFormState; draftSource: number; saving: boolean
}): JSX.Element {
  const t = useT()
  const [result, setResult] = useState<CapabilityDiscovery>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (!model) return <SettingsRow label={t('models.catalog.label')} description={t('models.catalog.newModelDesc')} />

  const changed = connectionChanged(form, model)
  const refresh = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      assertEngineSource(draftSource)
      const next = await refreshCatalogCapabilities(model.id)
      assertEngineSource(draftSource)
      setResult(next)
      await refreshModels(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('models.catalog.refreshError'))
    } finally { setBusy(false) }
  }
  const message = result?.status === 'unavailable' ? t('models.catalog.status.unavailable')
    : result?.status === 'unsupported' ? t('models.catalog.status.unsupported')
      : result?.status === 'updated' ? t('models.catalog.status.updated') : ''
  return (
    <SettingsRow label={t('models.catalog.label')} description={
      <span role="status">{changed ? t('models.catalog.connectionChanged')
        : error || message + describeCatalog(t, result ? result.discoveredCapabilities : model.discoveredCapabilities)}</span>
    }>
      <button type="button" className="btn btn--sm" disabled={saving || busy || changed} onClick={() => void refresh()}
        title={t('models.catalog.refreshTitle')}>
        {busy ? t('models.catalog.refreshing') : t('models.catalog.refreshAction')}
      </button>
    </SettingsRow>
  )
}
