import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { getEngineSource } from '@renderer/core/engine/source'
import { canSetAllPluginPermissions, grantedPluginPermissions, hasPreviousPluginPermissions, listPluginCapabilities, requestedPluginPermissions, revokePluginPermissions, setAllPluginPermissions, setPluginPermission, type PluginCapability, type PluginPermissionRecord } from '@renderer/core/engine/plugin-permissions'
import { setPluginAllowAiAutoInvoke, type PluginRecord } from '@renderer/core/engine/plugins'
import { toast } from '@renderer/core/toast'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { Toggle } from '../settings/SettingsGroup'
import { PluginAgentTools } from './PluginAgentTools'
import './plugin-permissions.css'

export function PluginPermissions({ plugins, disabled = false, onUpdated, onBusyChange }: {
  plugins: PluginRecord[]
  disabled?: boolean
  onUpdated: (plugin: PluginRecord) => void
  onBusyChange?: (busy: boolean) => void
}): JSX.Element {
  const t = useT()
  const source = getEngineSource(), mounted = useRef(true), running = useRef(false)
  const [capabilities, setCapabilities] = useState<PluginCapability[]>([])
  const [loading, setLoading] = useState(true), [loaded, setLoaded] = useState(false), [busy, setBusy] = useState(false)
  const [agentToolsBusy, setAgentToolsBusy] = useState(false)
  const [error, setError] = useState('')
  const current = useCallback(() => mounted.current && source === getEngineSource(), [source])
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const load = useCallback(async (): Promise<void> => {
    setLoading(true); setLoaded(false); setError('')
    try { const result = await listPluginCapabilities(); if (current()) { setCapabilities(result); setLoaded(true) } }
    catch (cause) { if (current()) setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { if (current()) setLoading(false) }
  }, [current])
  useEffect(() => { void load() }, [load])
  const requested = new Set(plugins.flatMap(requestedPluginPermissions))
  const rows = capabilities.filter(capability => requested.has(capability.id))
  const previous = plugins.filter(hasPreviousPluginPermissions)
  const enableTargets = plugins.filter(plugin => canSetAllPluginPermissions(plugin, true, capabilities))
  const disableTargets = plugins.filter(plugin => canSetAllPluginPermissions(plugin, false, capabilities))
  const hasAgentCapability = requested.has('agents.manage') || requested.has('agents.read') || requested.has('engine.tools')
  const unavailable = loading || busy || agentToolsBusy || !loaded || disabled
  const update = (targets: PluginRecord[], action: (plugin: PluginRecord) => Promise<PluginRecord>, toastKeys?: { single: string; batch: string }): void => {
    if (running.current || unavailable || !current()) return
    if (!targets.length) return
    running.current = true; setBusy(true); setError('')
    void (async () => {
      const failures: string[] = []; let completed = 0
      for (const plugin of targets) {
        if (!current()) break
        try {
          const updated = await action(plugin)
          // The owner must invalidate global plugin state even if this panel closed.
          if (source === getEngineSource()) onUpdated(updated)
          if (!current()) break
          completed++
        } catch (cause) { failures.push(t('plugins.permissions.errorItem', { name: plugin.name, message: cause instanceof Error ? cause.message : String(cause) })) }
      }
      if (current()) {
        if (completed && toastKeys) {
          toast.success(completed === 1 && plugins.length === 1
            ? t(toastKeys.single)
            : t(toastKeys.batch, { count: completed }))
        }
        if (failures.length) setError(failures.join('\n'))
      }
    })().finally(() => { running.current = false; if (current()) setBusy(false) })
  }
  const toggleAutoInvoke = (plugin: PluginRecord, enabled: boolean): void => {
    if (running.current || unavailable || !current()) return
    running.current = true
    setError('')
    // Optimistically reflect switch change with zero layout shift or full-page busy flash.
    onUpdated({ ...plugin, allowAiAutoInvoke: enabled })
    void setPluginAllowAiAutoInvoke(plugin.id, enabled)
      .then(updated => { if (source === getEngineSource()) onUpdated(updated) })
      .catch(cause => {
        if (source === getEngineSource()) onUpdated(plugin)
        if (current()) setError(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => { running.current = false })
  }
  const change = (capability: Pick<PluginCapability, 'id' | 'title'>, enabled: boolean): void => update(
    plugins.filter(plugin => requestedPluginPermissions(plugin).includes(capability.id) && grantedPluginPermissions(plugin).includes(capability.id) !== enabled),
    plugin => setPluginPermission(plugin, capability.id, enabled))
  return <section className="plugin-permissions" aria-label={plugins.length > 1 ? t('plugins.permissions.ariaBatch') : t('plugins.permissions.ariaSingle')} aria-busy={loading || busy}>
    {error ? <InlineNotice className="plugin-permissions__feedback is-error" tone="error" onDismiss={() => setError('')}>{error}</InlineNotice> : null}
    {plugins.length === 1 ? <div className="plugin-permissions__auto-invoke">
      <div className="plugin-permissions__copy">
        <strong>{t('plugins.permissions.autoInvoke.title')}</strong>
        <span>{t('plugins.permissions.autoInvoke.desc')}</span>
      </div>
      <Toggle label={t('plugins.permissions.autoInvoke.toggleAria', { name: plugins[0].name })} checked={Boolean(plugins[0].allowAiAutoInvoke)} disabled={loading || !loaded || disabled} onChange={enabled => toggleAutoInvoke(plugins[0], enabled)} />
    </div> : null}
    {previous.length ? <div className="plugin-permissions__previous"><p>{plugins.length === 1 ? t('plugins.permissions.previous.single', { revision: String((previous[0] as PluginPermissionRecord).permissionRevision) }) : t('plugins.permissions.previous.batch', { count: previous.length })}</p><button type="button" className="btn btn--ghost" disabled={unavailable} onClick={() => update(previous, revokePluginPermissions, { single: 'plugins.permissions.toast.revokedSingle', batch: 'plugins.permissions.toast.revokedBatch' })}>{t('plugins.permissions.previous.revoke')}</button></div> : null}
    {requested.size > 0 ? <>
      <header className="plugin-permissions__heading">
        <div><h2>{plugins.length > 1 ? t('plugins.permissions.heading.batch') : t('plugins.permissions.heading.single')}</h2><p>{t('plugins.permissions.subtitle')}</p></div>
        <div className="plugin-permissions__toolbar" role="group" aria-label={t('plugins.permissions.toolbarAria')}>
          <button type="button" className="btn btn--ghost" aria-label={t('plugins.permissions.enableAllAria')} disabled={unavailable || !enableTargets.length} onClick={() => update(enableTargets, plugin => setAllPluginPermissions(plugin, true, capabilities), { single: 'plugins.permissions.toast.enabledAllSingle', batch: 'plugins.permissions.toast.enabledAllBatch' })}>{t('plugins.permissions.enableAll')}</button>
          <button type="button" className="btn btn--ghost" aria-label={t('plugins.permissions.disableAllAria')} disabled={unavailable || !disableTargets.length} onClick={() => update(disableTargets, plugin => setAllPluginPermissions(plugin, false, capabilities), { single: 'plugins.permissions.toast.disabledAllSingle', batch: 'plugins.permissions.toast.disabledAllBatch' })}>{t('plugins.permissions.disableAll')}</button>
        </div>
      </header>
      {loading ? <p className="plugin-permissions__empty" role="status">{t('plugins.common.loadingPermissions')}</p> : !loaded ? null : <ul className="plugin-permissions__list">
        {rows.map(capability => {
          const eligible = plugins.filter(plugin => requestedPluginPermissions(plugin).includes(capability.id))
          const granted = eligible.filter(plugin => grantedPluginPermissions(plugin).includes(capability.id)).length
          const unsupported = capability.available === false
          return <li key={capability.id}><div className="plugin-permissions__copy"><strong>{capability.title}</strong><span>{capability.description}</span>{plugins.length > 1 ? <small>{t('plugins.permissions.batchGrantedCount', { granted, eligible: eligible.length })}</small> : null}{unsupported ? <small>{t('plugins.common.capabilityUnavailable')}</small> : null}</div><Toggle label={t(plugins.length > 1 ? 'plugins.permissions.toggleAriaBatch' : 'plugins.permissions.toggleAria', { title: capability.title })} checked={unsupported ? granted > 0 : granted === eligible.length && eligible.length > 0} disabled={unavailable || unsupported && !granted} onChange={enabled => change(capability, unsupported ? false : enabled)} /></li>
        })}
        {[...requested].filter(id => !capabilities.some(item => item.id === id)).map(id => {
          const granted = plugins.some(plugin => grantedPluginPermissions(plugin).includes(id))
          return <li key={id}><div className="plugin-permissions__copy"><strong>{id}</strong><span>{t('plugins.common.capabilityUnsupported')}</span></div><Toggle label={t(plugins.length > 1 ? 'plugins.permissions.toggleAriaBatch' : 'plugins.permissions.toggleAria', { title: id })} checked={granted} disabled={unavailable || !granted} onChange={() => change({ id, title: id }, false)} /></li>
        })}
      </ul>}
    </> : !loading && loaded && plugins.length === 1 ? <p className="plugin-permissions__empty">{t('plugins.permissions.empty')}</p> : null}
    {plugins.length === 1 && hasAgentCapability ? <PluginAgentTools key={plugins[0].id} plugin={plugins[0]} disabled={loading || busy || !loaded || disabled} onUpdated={onUpdated} onBusyChange={value => { setAgentToolsBusy(value); onBusyChange?.(value) }} /> : null}
  </section>
}
