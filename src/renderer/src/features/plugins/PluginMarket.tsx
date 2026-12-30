import { useCallback, useEffect, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import {
  listPluginMarketCatalogue,
  previewMarketPlugin,
  savePluginMarketSources,
  type PluginImport,
  type PluginMarketCatalogue,
  type PluginMarketItem,
  type PluginMarketSource,
} from '@renderer/core/engine/plugins'
import { Icon } from '@renderer/ui/icons'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { permissionLabelOf } from './plugin-permission-groups'

const HOST_APP_VERSION = typeof __AETHER_APP_VERSION__ === 'string' && __AETHER_APP_VERSION__ ? __AETHER_APP_VERSION__ : '1.2.6'

export function PluginMarket({
  ready,
  busy,
  onBusyChange,
  onPreviewReady,
}: {
  ready: boolean
  busy: boolean
  onBusyChange: (busy: boolean) => void
  onPreviewReady: (job: PluginImport) => void
}): JSX.Element {
  const t = useT()
  const [catalogue, setCatalogue] = useState<PluginMarketCatalogue | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [managingSources, setManagingSources] = useState(false)
  const [sourceDrafts, setSourceDrafts] = useState<PluginMarketSource[]>([])
  const [newSourceId, setNewSourceId] = useState('')
  const [newSourceName, setNewSourceName] = useState('')
  const [newSourceUrl, setNewSourceUrl] = useState('')

  const load = useCallback(async (refresh = false): Promise<void> => {
    if (!ready) return
    setLoading(true)
    setError('')
    try {
      const next = await listPluginMarketCatalogue({ hostVersion: HOST_APP_VERSION, refresh })
      setCatalogue(next)
      setSourceDrafts(next.sources)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }, [ready])

  useEffect(() => { void load(false) }, [load])

  const handleInstallOrUpdate = async (item: PluginMarketItem): Promise<void> => {
    onBusyChange(true)
    setError('')
    try {
      const job = await previewMarketPlugin({
        sourceId: item.sourceId,
        pluginId: item.id,
        hostVersion: HOST_APP_VERSION,
      })
      onPreviewReady(job)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      onBusyChange(false)
    }
  }

  const handleAddSource = (): void => {
    const id = newSourceId.trim().toLowerCase()
    const name = newSourceName.trim()
    const url = newSourceUrl.trim()
    if (!id || !name || !url) {
      setError(t('plugins.market.error.sourceFieldsRequired'))
      return
    }
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(id)) {
      setError(t('plugins.market.error.invalidSourceId'))
      return
    }
    if (sourceDrafts.some(s => s.id === id)) {
      setError(t('plugins.market.error.duplicateSourceId'))
      return
    }
    setError('')
    setSourceDrafts(prev => [...prev, { id, name, url, enabled: true }])
    setNewSourceId('')
    setNewSourceName('')
    setNewSourceUrl('')
  }

  const handleSaveSources = async (): Promise<void> => {
    onBusyChange(true)
    setError('')
    try {
      await savePluginMarketSources(sourceDrafts)
      setManagingSources(false)
      await load(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      onBusyChange(false)
    }
  }

  const items = (catalogue?.items ?? []).filter(item => {
    const q = query.trim().toLocaleLowerCase()
    if (!q) return true
    return `${item.name} ${item.description} ${item.id} ${(item.tags ?? []).join(' ')}`.toLocaleLowerCase().includes(q)
  })

  return (
    <div className="work-plugins__market">
      <div className="work-plugins__toolbar">
        <input
          className="ui-input work-plugins__search"
          placeholder={t('plugins.market.searchPlaceholder')}
          value={query}
          onChange={e => setQuery(e.target.value)}
        />
        <button type="button" className="btn btn--ghost" disabled={busy || loading} onClick={() => { void load(true) }}>
          <Icon name="refresh" size={15} />{t('plugins.market.refreshIndex')}
        </button>
        <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => setManagingSources(v => !v)}>
          {t(managingSources ? 'plugins.market.hideSources' : 'plugins.market.manageSources')}
        </button>
      </div>

      {error ? <InlineNotice className="work-plugins__feedback is-error" tone="error" onDismiss={() => setError('')}>{error}</InlineNotice> : null}
      {(catalogue?.errors ?? []).map(err => (
        <InlineNotice key={err.sourceId} className="work-plugins__feedback is-error" tone="error">
          {t('plugins.market.sourceFetchFailed', { name: err.sourceName, message: err.message })}
        </InlineNotice>
      ))}

      {managingSources ? (
        <div className="work-plugins__surface work-plugins__market-sources">
          <h3>{t('plugins.market.sourcesTitle')}</h3>
          <p className="work-plugins__note">{t('plugins.market.sourcesNoteBefore')}<code>index.json</code>{t('plugins.market.sourcesNoteAfter')}</p>
          {sourceDrafts.length ? (
            <ul className="work-plugins__source-list">
              {sourceDrafts.map(src => (
                <li key={src.id} className="work-plugins__source-row">
                  <label className="work-plugins__source-check">
                    <input
                      type="checkbox"
                      checked={src.enabled}
                      onChange={e => setSourceDrafts(prev => prev.map(item => item.id === src.id ? { ...item, enabled: e.target.checked } : item))}
                    />
                    <strong>{src.name}</strong>
                    <code>{src.id}</code>
                  </label>
                  <span className="work-plugins__source-url" title={src.url}>{src.url}</span>
                  <button type="button" className="btn btn--ghost" onClick={() => setSourceDrafts(prev => prev.filter(item => item.id !== src.id))}>{t('plugins.market.removeSource')}</button>
                </li>
              ))}
            </ul>
          ) : <p className="work-plugins__note">{t('plugins.market.noSources')}</p>}

          <div className="work-plugins__source-add">
            <input className="ui-input" placeholder={t('plugins.market.sourceIdPlaceholder')} value={newSourceId} onChange={e => setNewSourceId(e.target.value)} />
            <input className="ui-input" placeholder={t('plugins.market.sourceNamePlaceholder')} value={newSourceName} onChange={e => setNewSourceName(e.target.value)} />
            <input className="ui-input" placeholder="https://example.com/plugins/index.json" value={newSourceUrl} onChange={e => setNewSourceUrl(e.target.value)} />
            <button type="button" className="btn" onClick={handleAddSource}>{t('plugins.market.addSource')}</button>
          </div>
          <div className="work-plugins__actions">
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => { void handleSaveSources() }}>{t('plugins.market.saveAndRefresh')}</button>
          </div>
        </div>
      ) : null}

      {loading && !catalogue ? (
        <p className="work-plugins__empty" role="status">{t('plugins.market.loading')}</p>
      ) : !catalogue?.sources.length ? (
        <div className="work-plugins__surface work-plugins__market-empty">
          <p>{t('plugins.market.emptySourcesBefore')}<code>index.json</code>{t('plugins.market.emptySourcesAfter')}</p>
        </div>
      ) : !items.length ? (
        <p className="work-plugins__empty">{t('plugins.market.emptyResults')}</p>
      ) : (
        <div className="work-plugins__grid">
          {items.map(item => (
            <article key={`${item.sourceId}:${item.id}`} className="work-plugins__card">
              <div className="work-plugins__card-head">
                <div>
                  <h3>{item.name}</h3>
                  <span className="work-plugins__meta">v{item.version} · {item.sourceName}{item.uiKind === 'native' ? t('plugins.market.nativeUiSuffix') : ''}</span>
                </div>
                {item.status === 'update_available' ? <span className="work-plugins__badge is-warn">{t('plugins.market.badge.updateAvailable', { version: String(item.installedVersion ?? '') })}</span> : null}
                {item.status === 'installed' ? <span className="work-plugins__badge">{t('plugins.market.badge.installed')}</span> : null}
                {item.status === 'incompatible' ? <span className="work-plugins__badge is-error">{t('plugins.market.badge.incompatible')}</span> : null}
              </div>
              <p className="work-plugins__desc">{item.description}</p>
              {item.incompatibilityReason ? <p className="work-plugins__note is-error">{item.incompatibilityReason}</p> : null}
              {(item.requestedPermissions?.length ?? 0) > 0 ? (
                <div className="work-plugins__tags">
                  {item.requestedPermissions!.map(cap => (
                    <span key={cap} className="work-plugins__tag">{permissionLabelOf(cap).title}</span>
                  ))}
                </div>
              ) : null}
              <div className="work-plugins__card-actions">
                {item.status === 'incompatible' ? (
                  <button type="button" className="btn" disabled>{t('plugins.market.action.upgradeRequired')}</button>
                ) : item.status === 'update_available' ? (
                  <button type="button" className="btn btn--primary" disabled={busy} onClick={() => { void handleInstallOrUpdate(item) }}>{t('plugins.market.action.update')}</button>
                ) : item.status === 'installed' ? (
                  <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => { void handleInstallOrUpdate(item) }}>{t('plugins.market.action.reinstall')}</button>
                ) : (
                  <button type="button" className="btn btn--primary" disabled={busy} onClick={() => { void handleInstallOrUpdate(item) }}>{t('plugins.market.action.install')}</button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  )
}
